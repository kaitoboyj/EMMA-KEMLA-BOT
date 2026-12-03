import {
  Connection,
  Keypair,
  PublicKey,
  VersionedTransaction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';

// Native SOL uses the wrapped-SOL mint on Jupiter's route APIs.
export const SOL_MINT = 'So11111111111111111111111111111111111111112';

const RPC_URL = process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
const JUP_BASE = (process.env.JUPITER_API_BASE ?? 'https://lite-api.jup.ag').replace(/\/+$/, '');
const JUP_KEY = process.env.JUPITER_API_KEY ?? '';
const JUP_TIMEOUT = 20_000;

let _conn: Connection | null = null;
export function getConnection(): Connection {
  if (!_conn) {
    _conn = new Connection(RPC_URL, {
      commitment: 'confirmed',
      confirmTransactionInitialTimeout: 45_000,
    });
  }
  return _conn;
}

function jupHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return JUP_KEY ? { 'x-api-key': JUP_KEY, ...extra } : extra;
}

export type SwapResult = {
  signature: string;
  inAmount: bigint;
  outAmount: bigint;
};

async function jupQuote(inputMint: string, outputMint: string, amount: number, slippageBps: number) {
  const url =
    `${JUP_BASE}/swap/v1/quote` +
    `?inputMint=${encodeURIComponent(inputMint)}` +
    `&outputMint=${encodeURIComponent(outputMint)}` +
    `&amount=${amount}` +
    `&slippageBps=${slippageBps}` +
    `&restrictIntermediateTokens=true`;
  const res = await fetch(url, { headers: jupHeaders(), signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Jupiter quote failed (${res.status}): ${body.slice(0, 280)}`);
  }
  const json: any = await res.json();
  if (!json?.outAmount) throw new Error('No swap route found for this token');
  return json;
}

async function jupBuildSwap(quote: any, userPublicKey: string, priorityFeeLamports: number) {
  const res = await fetch(`${JUP_BASE}/swap/v1/swap`, {
    method: 'POST',
    headers: jupHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: priorityFeeLamports,
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Jupiter swap failed (${res.status}): ${body.slice(0, 280)}`);
  }
  const json: any = await res.json();
  if (!json?.swapTransaction) throw new Error('Jupiter did not return a transaction');
  return json.swapTransaction as string;
}

async function confirmSignature(conn: Connection, signature: string, timeoutMs = 60_000): Promise<void> {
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

// Builds a Jupiter swap, signs it with the wallet keypair, submits it to the RPC
// and waits for confirmation. Amounts are the raw on-chain integer amounts
// (lamports for SOL, base units for SPL tokens).
export async function executeSwap(opts: {
  keypair: Keypair;
  inputMint: string;
  outputMint: string;
  amount: number;
  slippageBps: number;
  priorityFeeLamports?: number;
}): Promise<SwapResult> {
  const conn = getConnection();
  const quote = await jupQuote(opts.inputMint, opts.outputMint, opts.amount, opts.slippageBps);
  const b64 = await jupBuildSwap(
    quote,
    opts.keypair.publicKey.toBase58(),
    opts.priorityFeeLamports ?? Number(process.env.TRADE_PRIORITY_FEE_LAMPORTS ?? 200_000),
  );
  const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
  tx.sign([opts.keypair]);
  const signature = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: true,
    maxRetries: 3,
    preflightCommitment: 'confirmed',
  });
  await confirmSignature(conn, signature);
  return {
    signature,
    inAmount: BigInt(quote.inAmount),
    outAmount: BigInt(quote.outAmount),
  };
}

export function solToLamports(sol: number): number {
  return Math.floor(sol * LAMPORTS_PER_SOL);
}

export function lamportsToSol(lamports: bigint | number): number {
  return Number(lamports) / LAMPORTS_PER_SOL;
}

export function toRawAmount(uiAmount: number, decimals: number): number {
  return Math.floor(uiAmount * 10 ** decimals);
}

export function fromRawAmount(raw: bigint | number, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}

export async function getMintDecimals(mint: string): Promise<number> {
  try {
    const info = await getConnection().getParsedAccountInfo(new PublicKey(mint));
    const data: any = info.value?.data;
    const dec = data?.parsed?.info?.decimals;
    return typeof dec === 'number' ? dec : 9;
  } catch {
    return 9;
  }
}

// Best-effort SOL/USD price used when recording trades (for the PnL card).
export async function getSolUsdPrice(): Promise<number | null> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${SOL_MINT}`, {
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return null;
    const json: any = await res.json();
    const pairs: any[] = json?.pairs ?? [];
    const sol = pairs.filter((p) => p.chainId === 'solana');
    const list = sol.length ? sol : pairs;
    list.sort((a, b) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
    const price = Number(list[0]?.priceUsd);
    return Number.isFinite(price) ? price : null;
  } catch {
    return null;
  }
}
