import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import BN from 'bn.js';
import {
  OnlinePumpSdk,
  PUMP_SDK,
  bondingCurveMarketCap,
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
  isBondingCurveMigrated,
} from '@pump-fun/pump-sdk';
import { getConnection, type SwapResult } from './solana-trading';

const TRADE_CU_LIMIT = Number(process.env.PUMP_TRADE_CU_LIMIT ?? 400_000);
const TRADE_PRIORITY_MICRO_LAMPORTS = Number(
  process.env.PUMP_TRADE_PRIORITY_MICRO_LAMPORTS ?? 100_000,
);
const LAMPORTS_PER_SOL = 1_000_000_000;

async function confirmSignature(signature: string, timeoutMs = 60_000): Promise<void> {
  const conn = getConnection();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { value } = await conn.getSignatureStatuses([signature], { searchTransactionHistory: false });
    const st = value?.[0];
    if (st) {
      if (st.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(st.err)}`);
      if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return;
    }
    await new Promise((r) => setTimeout(r, 1_500));
  }
  throw new Error('Transaction was not confirmed in time');
}

// Reads the mint account to learn which token program owns it (a freshly
// created pump coin is Token-2022, an older one is legacy SPL Token) and its
// decimals, in a single RPC round-trip.
async function loadMintMeta(mint: PublicKey): Promise<{ tokenProgram: PublicKey; decimals: number }> {
  const info = await getConnection().getParsedAccountInfo(mint, 'confirmed');
  const value: any = info.value;
  if (!value) throw new Error('Token mint not found on-chain');
  const owner = value.owner as PublicKey;
  const decimals =
    typeof value?.data?.parsed?.info?.decimals === 'number' ? value.data.parsed.info.decimals : 6;
  return { tokenProgram: owner, decimals };
}

async function sendBondingTx(kp: Keypair, instructions: Transaction['instructions']): Promise<string> {
  const conn = getConnection();
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: TRADE_CU_LIMIT }));
  tx.add(
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: TRADE_PRIORITY_MICRO_LAMPORTS }),
  );
  for (const ix of instructions) tx.add(ix);
  const { blockhash } = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = kp.publicKey;
  tx.sign(kp);
  const signature = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
    preflightCommitment: 'confirmed',
  });
  await confirmSignature(signature);
  return signature;
}

export type BondingCurveSnapshot = {
  mint: string;
  migrated: boolean;
  priceSol: number;
  marketCapSol: number;
  tokenTotalSupply: number;
  progressPct: number;
};

// On-chain view of a coin's bonding curve: live price, fully-diluted market cap
// in SOL and how far along the curve it is (0–100%). Works for brand-new coins
// that indexers such as DexScreener have not picked up yet. Returns null when
// the mint has no pump.fun curve (e.g. it is not a pump coin).
export async function getBondingCurveSnapshot(mint: string): Promise<BondingCurveSnapshot | null> {
  try {
    const online = new OnlinePumpSdk(getConnection());
    const mintKey = new PublicKey(mint);
    const { bondingCurve } = await online.fetchBuyState(mintKey, PublicKey.default);
    const migrated = isBondingCurveMigrated(bondingCurve);
    const virtualQuote = Number(bondingCurve.virtualQuoteReserves.toString());
    const virtualToken = Number(bondingCurve.virtualTokenReserves.toString());
    const priceSol = virtualToken > 0 ? virtualQuote / virtualToken / LAMPORTS_PER_SOL : 0;
    const marketCapSol =
      Number(
        bondingCurveMarketCap({
          mintSupply: bondingCurve.tokenTotalSupply,
          virtualQuoteReserves: bondingCurve.virtualQuoteReserves,
          virtualTokenReserves: bondingCurve.virtualTokenReserves,
        }).toString(),
      ) / LAMPORTS_PER_SOL;
    // pump.fun seeds each curve with ~793.1M of the 1B supply for sale; the
    // curve's `realTokenReserves` counts down as coins are bought, so the
    // percentage sold is (seed - remaining) / seed.
    const SALE_SUPPLY = 793_100_000;
    const remaining = Number(bondingCurve.realTokenReserves.toString());
    const progressPct = Math.min(100, Math.max(0, ((SALE_SUPPLY - remaining) / SALE_SUPPLY) * 100));
    return {
      mint,
      migrated,
      priceSol,
      marketCapSol,
      tokenTotalSupply: Number(bondingCurve.tokenTotalSupply.toString()),
      progressPct: migrated ? 100 : progressPct,
    };
  } catch {
    return null;
  }
}

// pump.fun stores each coin's name/symbol/uri in a standard Metaplex metadata
// account (owned by program `metaqbxx…`), so a brand-new coin's identity is
// readable on-chain even before any market-data indexer has seen it.
const MPL_TOKEN_METADATA_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');

function readBorshString(buf: Buffer, offset: number): { value: string; next: number } {
  if (offset + 4 > buf.length) return { value: '', next: buf.length };
  const len = buf.readUInt32LE(offset);
  const start = offset + 4;
  const end = Math.min(start + len, buf.length);
  const value = buf.toString('utf8', start, end).replace(/\0/g, '').trim();
  return { value, next: start + len };
}

export type PumpCoinInfo = {
  mint: string;
  name: string;
  symbol: string;
  logoUrl: string | null;
  description: string | null;
  uri: string | null;
  migrated: boolean;
  priceSol: number;
  marketCapSol: number;
  progressPct: number;
};

// Reads a coin's identity and live price for any pump.fun mint straight from
// chain (no external market-data API), which covers freshly created coins that
// DexScreener has not indexed yet. Returns null when the mint has no curve.
export async function fetchPumpCoinInfo(mint: string): Promise<PumpCoinInfo | null> {
  const mintKey = new PublicKey(mint);
  const snapshot = await getBondingCurveSnapshot(mint);
  if (!snapshot) return null;

  let name = '';
  let symbol = '';
  let uri: string | null = null;
  try {
    const [metadataPda] = PublicKey.findProgramAddressSync(
      [Buffer.from('metadata'), MPL_TOKEN_METADATA_PROGRAM_ID.toBuffer(), mintKey.toBuffer()],
      MPL_TOKEN_METADATA_PROGRAM_ID,
    );
    const acc = await getConnection().getAccountInfo(metadataPda, 'confirmed');
    if (acc?.data) {
      // Layout: key(1) + updateAuthority(32) + mint(32), then Borsh strings.
      let off = 65;
      const n = readBorshString(acc.data, off);
      name = n.value;
      off = n.next;
      const s = readBorshString(acc.data, off);
      symbol = s.value;
      off = s.next;
      const u = readBorshString(acc.data, off);
      uri = u.value || null;
    }
  } catch {
    // Metadata is best-effort; fall through with empty name/symbol.
  }

  let logoUrl: string | null = null;
  let description: string | null = null;
  if (uri) {
    try {
      const res = await fetch(uri, { signal: AbortSignal.timeout(6_000) });
      if (res.ok) {
        const meta: any = await res.json();
        if (typeof meta?.image === 'string') logoUrl = meta.image;
        if (typeof meta?.description === 'string') description = meta.description;
        if (!name && typeof meta?.name === 'string') name = meta.name;
        if (!symbol && typeof meta?.symbol === 'string') symbol = meta.symbol;
      }
    } catch {
      // Off-chain JSON is optional; the on-chain fields already suffice.
    }
  }

  return {
    mint,
    name: name || 'Unknown Token',
    symbol: symbol || '???',
    logoUrl,
    description,
    uri,
    migrated: snapshot.migrated,
    priceSol: snapshot.priceSol,
    marketCapSol: snapshot.marketCapSol,
    progressPct: snapshot.progressPct,
  };
}

// Buys a coin directly from the pump.fun bonding curve — the path used for
// brand-new coins that have no Jupiter route yet. Returns the same shape as the
// Jupiter `executeSwap` so the Telegram flows can treat both identically.
export async function buyOnBondingCurve(opts: {
  keypair: Keypair;
  mint: string;
  solLamports: number;
  slippageBps: number;
}): Promise<SwapResult> {
  const conn = getConnection();
  const online = new OnlinePumpSdk(conn);
  const mint = new PublicKey(opts.mint);
  const user = opts.keypair.publicKey;

  const { tokenProgram } = await loadMintMeta(mint);
  const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
  const state = await online.fetchBuyState(mint, user, tokenProgram);

  if (isBondingCurveMigrated(state.bondingCurve)) {
    throw new Error('Bonding curve already migrated to a pool');
  }

  const solAmount = new BN(opts.solLamports);
  const amount = getBuyTokenAmountFromSolAmount({
    global,
    feeConfig,
    mintSupply: state.bondingCurve.tokenTotalSupply,
    bondingCurve: state.bondingCurve,
    amount: solAmount,
    quoteMint: state.quoteMint,
    quoteTransferFee: state.quoteTransferFee,
  });
  if (amount.isZero()) throw new Error('Bonding curve has no tokens left to buy');

  // The SDK's `slippage` is expressed in whole percent (1 → 1%).
  const slippagePercent = Math.max(1, Math.round(opts.slippageBps / 100));

  const instructions = await PUMP_SDK.buyInstructions({
    global,
    bondingCurveAccountInfo: state.bondingCurveAccountInfo,
    bondingCurve: state.bondingCurve,
    associatedUserAccountInfo: state.associatedUserAccountInfo,
    mint,
    user,
    amount,
    solAmount,
    slippage: slippagePercent,
    tokenProgram,
  });

  const signature = await sendBondingTx(opts.keypair, instructions);
  return {
    signature,
    inAmount: BigInt(opts.solLamports),
    outAmount: BigInt(amount.toString()),
  };
}

// Sells a coin back into the bonding curve (before it migrates to a pool),
// mirroring `buyOnBondingCurve`'s result shape.
export async function sellOnBondingCurve(opts: {
  keypair: Keypair;
  mint: string;
  tokenAmountRaw: number;
  slippageBps: number;
}): Promise<SwapResult> {
  const conn = getConnection();
  const online = new OnlinePumpSdk(conn);
  const mint = new PublicKey(opts.mint);
  const user = opts.keypair.publicKey;

  const { tokenProgram } = await loadMintMeta(mint);
  const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
  const state = await online.fetchSellState(mint, user, tokenProgram);

  if (isBondingCurveMigrated(state.bondingCurve)) {
    throw new Error('Bonding curve already migrated to a pool');
  }

  const amount = new BN(opts.tokenAmountRaw);
  if (amount.lten(0)) throw new Error('Nothing to sell');

  const solAmount = getSellSolAmountFromTokenAmount({
    global,
    feeConfig,
    mintSupply: state.bondingCurve.tokenTotalSupply,
    bondingCurve: state.bondingCurve,
    amount,
    quoteTransferFee: state.quoteTransferFee,
  });

  const slippagePercent = Math.max(1, Math.round(opts.slippageBps / 100));

  const instructions = await PUMP_SDK.sellInstructions({
    global,
    bondingCurveAccountInfo: state.bondingCurveAccountInfo,
    bondingCurve: state.bondingCurve,
    mint,
    user,
    amount,
    solAmount,
    slippage: slippagePercent,
    tokenProgram,
    mayhemMode: state.bondingCurve.isMayhemMode,
  });

  const signature = await sendBondingTx(opts.keypair, instructions);
  return {
    signature,
    inAmount: BigInt(opts.tokenAmountRaw),
    outAmount: BigInt(solAmount.toString()),
  };
}

// True when an error means "the router had no path", which is the signal to
// fall back to the on-chain bonding curve for a freshly created coin.
export function isNoRouteError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? '';
  return /no swap route|no route|could not find any route/i.test(msg);
}

// Estimates how many tokens a given SOL amount buys on the bonding curve,
// without sending a transaction. Used for the Token List trade preview screen.
export async function previewBuy(
  mint: string,
  solAmount: number,
): Promise<{ estTokens: number } | null> {
  try {
    const conn = getConnection();
    const online = new OnlinePumpSdk(conn);
    const mintKey = new PublicKey(mint);
    const { tokenProgram, decimals } = await loadMintMeta(mintKey);
    const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
    const state = await online.fetchBuyState(mintKey, PublicKey.default, tokenProgram);
    const solLamports = Math.floor(solAmount * LAMPORTS_PER_SOL);
    if (solLamports <= 0) return null;
    const amount = getBuyTokenAmountFromSolAmount({
      global,
      feeConfig,
      mintSupply: state.bondingCurve.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: new BN(solLamports),
      quoteMint: state.quoteMint,
      quoteTransferFee: state.quoteTransferFee,
    });
    const estTokens = Number(amount.toString()) / 10 ** decimals;
    return { estTokens };
  } catch {
    return null;
  }
}

// Estimates how much SOL a given token amount returns when sold into the
// bonding curve, without sending a transaction.
export async function previewSell(
  mint: string,
  tokenAmount: number,
): Promise<{ estSol: number } | null> {
  try {
    const conn = getConnection();
    const online = new OnlinePumpSdk(conn);
    const mintKey = new PublicKey(mint);
    const { tokenProgram, decimals } = await loadMintMeta(mintKey);
    const raw = Math.floor(tokenAmount * 10 ** decimals);
    if (raw <= 0) return null;
    const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
    const state = await online.fetchSellState(mintKey, PublicKey.default, tokenProgram);
    const solAmount = getSellSolAmountFromTokenAmount({
      global,
      feeConfig,
      mintSupply: state.bondingCurve.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: new BN(raw),
      quoteTransferFee: state.quoteTransferFee,
    });
    return { estSol: Number(solAmount.toString()) / LAMPORTS_PER_SOL };
  } catch {
    return null;
  }
}

// Total SOL a wallet has accrued as a pump.fun coin creator. Creator fees sit
// in the on-chain creator vault until the creator claims them, so this is the
// claimable "creators rewards" balance for the wallet.
export async function getCreatorRewardsSol(creator: string): Promise<number> {
  try {
    const online = new OnlinePumpSdk(getConnection());
    const balance = await online.getCreatorVaultBalanceBothPrograms(new PublicKey(creator));
    return Number(balance.toString()) / LAMPORTS_PER_SOL;
  } catch {
    return 0;
  }
}
