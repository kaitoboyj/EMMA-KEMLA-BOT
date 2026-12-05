import * as bip39 from 'bip39';
import { derivePath } from 'ed25519-hd-key';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { getConnection, executeSwap, SOL_MINT } from './solana-trading';
import { buyOnBondingCurve, sellOnBondingCurve, isNoRouteError } from './pump-buy';

// pump.fun charges a flat 5% fee on every bundle that is executed.
export const BUNDLE_FEE_PCT = 5;

export type BundleTier = {
  id: string;
  wallets: number;
  minSol: number;
  label: string;
};

// The bundle sizes offered to users. Each tier states how many wallets the bot
// derives from a single recovery phrase and the minimum SOL the funding wallet
// must hold before the bundle can be executed.
export const BUNDLE_TIERS: BundleTier[] = [
  { id: 'w200', wallets: 200, minSol: 5.7, label: '200 Wallets · 5.7 SOL' },
  { id: 'w500', wallets: 500, minSol: 7.9, label: '500 Wallets · 7.9 SOL' },
  { id: 'w900', wallets: 900, minSol: 15, label: '900 Wallets · 15 SOL' },
  { id: 'w1500', wallets: 1500, minSol: 20, label: '1500 Wallets · 20 SOL' },
  { id: 'test', wallets: 3, minSol: 0.1, label: 'Test Trial · 3 Wallets · 0.1 SOL' },
];

export function getBundleTier(id: string): BundleTier | undefined {
  return BUNDLE_TIERS.find((t) => t.id === id);
}

export function generateBundleMnemonic(): string {
  return bip39.generateMnemonic(128);
}

// A single BIP39 phrase backs every wallet in a bundle. Each wallet is the
// standard Solana account at hardened index N (m/44'/501'/N'/0').
export function deriveBundleKeypair(mnemonic: string, index: number): Keypair {
  const seed = bip39.mnemonicToSeedSync(mnemonic);
  const { key } = derivePath(`m/44'/501'/${index}'/0'`, seed.toString('hex'));
  return Keypair.fromSeed(key);
}

export function deriveBundleAddresses(mnemonic: string, count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(deriveBundleKeypair(mnemonic, i).publicKey.toBase58());
  return out;
}

async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try {
        await fn(items[index], index);
      } catch {
        // Individual wallet failures must not abort the whole bundle.
      }
    }
  });
  await Promise.all(workers);
}

// Sends each wallet in the bundle its share of the funding wallet's SOL. The
// transfers are grouped into batched transactions because a single Solana
// transaction cannot carry hundreds of transfer instructions.
export async function distributeSol(opts: {
  main: Keypair;
  addresses: string[];
  totalSol: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ perWalletSol: number; batches: number; failed: number }> {
  const conn = getConnection();
  const total = opts.addresses.length;
  const perWalletLamports = Math.floor((opts.totalSol * LAMPORTS_PER_SOL) / total);
  const BATCH = 8;
  let done = 0;
  let failed = 0;
  let batches = 0;

  for (let start = 0; start < total; start += BATCH) {
    const slice = opts.addresses.slice(start, start + BATCH);
    const tx = new Transaction();
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 30_000 }));
    for (const addr of slice) {
      tx.add(
        SystemProgram.transfer({
          fromPubkey: opts.main.publicKey,
          toPubkey: new PublicKey(addr),
          lamports: perWalletLamports,
        }),
      );
    }
    try {
      const { blockhash } = await conn.getLatestBlockhash('confirmed');
      tx.recentBlockhash = blockhash;
      tx.feePayer = opts.main.publicKey;
      tx.sign(opts.main);
      const sig = await conn.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        maxRetries: 3,
        preflightCommitment: 'confirmed',
      });
      await conn.confirmTransaction(sig, 'confirmed');
      done += slice.length;
    } catch {
      failed += slice.length;
    }
    batches += 1;
    opts.onProgress?.(done, total);
  }

  return { perWalletSol: perWalletLamports / LAMPORTS_PER_SOL, batches, failed };
}

// Buys the token from a single bundle wallet, preferring Jupiter routing and
// falling back to the pump.fun bonding curve for freshly created coins.
async function bundleBuy(mint: string, kp: Keypair, solLamports: number, slippageBps: number) {
  try {
    return await executeSwap({
      keypair: kp,
      inputMint: SOL_MINT,
      outputMint: mint,
      amount: solLamports,
      slippageBps,
    });
  } catch (e) {
    if (!isNoRouteError(e)) throw e;
    return buyOnBondingCurve({ keypair: kp, mint, solLamports, slippageBps });
  }
}

async function bundleSell(mint: string, kp: Keypair, tokenAmountRaw: number, slippageBps: number) {
  try {
    return await executeSwap({
      keypair: kp,
      inputMint: mint,
      outputMint: SOL_MINT,
      amount: tokenAmountRaw,
      slippageBps,
    });
  } catch (e) {
    if (!isNoRouteError(e)) throw e;
    return sellOnBondingCurve({ keypair: kp, mint, tokenAmountRaw, slippageBps });
  }
}

export type BundleRunResult = {
  distributed: number;
  buys: number;
  sells: number;
  holds: number;
  stopped: number;
  errors: number;
};

// The full bundle execution: split the funding wallet's SOL across every
// derived wallet, then use those wallets to buy and sell the token at
// randomised intervals. A random subset of wallets is chosen to hold, which
// keeps the resulting volume and holder distribution looking organic.
//
// `getStopCount` is polled periodically while the run is in progress. It
// returns how many wallets (counted from the front of the bundle) the user has
// asked to halt. Those wallets stop buying and selling but keep whatever tokens
// they already hold, so a later refund can sweep them.
export async function executeBundle(opts: {
  mnemonic: string;
  count: number;
  mint: string;
  totalSol: number;
  main: Keypair;
  onProgress?: (line: string) => void;
  getStopCount?: () => Promise<number>;
}): Promise<BundleRunResult> {
  const addresses = deriveBundleAddresses(opts.mnemonic, opts.count);
  const distribution = await distributeSol({
    main: opts.main,
    addresses,
    totalSol: opts.totalSol,
    onProgress: (done, total) =>
      opts.onProgress?.(`Funding bundle wallets — ${done}/${total} distributed`),
  });

  // Leave a small reserve in each wallet to cover transaction fees.
  const perLamports = Math.floor(distribution.perWalletSol * LAMPORTS_PER_SOL);
  const buyLamports = Math.max(0, Math.floor(perLamports * 0.85));

  let buys = 0;
  let sells = 0;
  let holds = 0;
  let stopped = 0;
  let errors = 0;

  // Stop signal: how many wallets from the front of the bundle should halt.
  let stopCount = 0;
  let lastStopPoll = 0;
  const refreshStop = async () => {
    if (!opts.getStopCount) return;
    const now = Date.now();
    if (now - lastStopPoll < 3000) return;
    lastStopPoll = now;
    try {
      const n = await opts.getStopCount();
      if (Number.isFinite(n)) stopCount = Math.max(0, Math.floor(n));
    } catch {
      // A failed poll must never abort the bundle.
    }
  };
  const isStopped = (i: number) => i < stopCount;

  const results: { index: number; kp: Keypair; tokenRaw: number; hold: boolean }[] = [];

  await mapWithConcurrency(Array.from({ length: opts.count }, (_, i) => i), 6, async (i) => {
    await refreshStop();
    if (isStopped(i)) {
      stopped += 1;
      return;
    }
    const kp = deriveBundleKeypair(opts.mnemonic, i);
    // Randomise the buy size a little so the volume does not look uniform.
    const jitter = 0.75 + Math.random() * 0.4;
    const amount = Math.max(10_000, Math.floor(buyLamports * jitter));
    try {
      const res = await bundleBuy(opts.mint, kp, amount, 1500);
      buys += 1;
      results.push({ index: i, kp, tokenRaw: Number(res.outAmount), hold: Math.random() < 0.3 });
    } catch {
      errors += 1;
    }
    if ((buys + errors) % 25 === 0) {
      opts.onProgress?.(`Bundle trading — ${buys} buys executed, ${sells} sells`);
    }
    // Spread trades out in time instead of firing them all at once.
    await new Promise((r) => setTimeout(r, Math.random() * 1200));
  });

  await mapWithConcurrency(results, 6, async (entry) => {
    await refreshStop();
    // A stopped wallet keeps holding: it neither sells nor trades further.
    if (isStopped(entry.index)) {
      holds += 1;
      stopped += 1;
      return;
    }
    if (entry.hold) {
      holds += 1;
      return;
    }
    try {
      const portion = 0.4 + Math.random() * 0.6;
      const amount = Math.max(1, Math.floor(entry.tokenRaw * portion));
      await bundleSell(opts.mint, entry.kp, amount, 2000);
      sells += 1;
    } catch {
      errors += 1;
    }
    await new Promise((r) => setTimeout(r, Math.random() * 1500));
  });

  opts.onProgress?.(`Bundle finished — ${buys} buys, ${sells} sells, ${holds} holders`);

  return {
    distributed: addresses.length - distribution.failed,
    buys,
    sells,
    holds,
    stopped,
    errors,
  };
}

// Reads the raw (base-unit) balance of a single mint held by an owner, checking
// both the classic SPL Token program and Token-2022.
async function getTokenRawBalance(conn: Connection, owner: PublicKey, mint: string): Promise<number> {
  const [t1, t2] = await Promise.all([
    conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }),
    conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM_ID }),
  ]);
  let total = 0;
  for (const acc of [...(t1.value ?? []), ...(t2.value ?? [])]) {
    const info: any = (acc as any)?.account?.data?.parsed?.info;
    if (info?.mint === mint) total += Number(info?.tokenAmount?.amount ?? 0);
  }
  return total;
}

// Lamports left in each wallet to cover the fee of its refund transfer.
const REFUND_FEE_RESERVE = 5_000;

// Refunds a bundle: sells any of the bundle token each wallet still holds, then
// sweeps the remaining SOL back to the funding wallet. Both steps are
// best-effort per wallet so one failure never blocks the rest.
export async function refundBundle(opts: {
  mnemonic: string;
  addresses: string[];
  main: Keypair;
  mint?: string | null;
  onProgress?: (line: string) => void;
}): Promise<{ walletsRefunded: number; failed: number; refundedSol: number; soldWallets: number }> {
  const conn = getConnection();
  const mainPubkey = opts.main.publicKey;
  let walletsRefunded = 0;
  let failed = 0;
  let refundedLamports = 0;
  let soldWallets = 0;
  let done = 0;

  await mapWithConcurrency(opts.addresses.map((address, index) => ({ address, index })), 6, async ({ index }) => {
    try {
      const kp = deriveBundleKeypair(opts.mnemonic, index);

      // 1) Best-effort: liquidate the bundle token this wallet still holds.
      if (opts.mint) {
        try {
          const raw = await getTokenRawBalance(conn, kp.publicKey, opts.mint);
          if (raw > 0) {
            await bundleSell(opts.mint, kp, raw, 2500);
            soldWallets += 1;
          }
        } catch {
          // Selling is best-effort; the SOL sweep still proceeds.
        }
      }

      // 2) Sweep whatever SOL remains back to the funding wallet.
      const balance = await conn.getBalance(kp.publicKey, 'confirmed');
      const amount = balance - REFUND_FEE_RESERVE;
      if (amount > 0) {
        const tx = new Transaction().add(
          SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: mainPubkey, lamports: amount }),
        );
        const { blockhash } = await conn.getLatestBlockhash('confirmed');
        tx.recentBlockhash = blockhash;
        tx.feePayer = kp.publicKey;
        tx.sign(kp);
        const sig = await conn.sendRawTransaction(tx.serialize(), {
          skipPreflight: true,
          maxRetries: 3,
          preflightCommitment: 'confirmed',
        });
        await conn.confirmTransaction(sig, 'confirmed');
        refundedLamports += amount;
      }
      walletsRefunded += 1;
    } catch {
      failed += 1;
    }
    done += 1;
    if (done % 25 === 0) opts.onProgress?.(`Refunding bundle — ${done}/${opts.addresses.length} wallets`);
  });

  opts.onProgress?.(`Refund finished — ${walletsRefunded} wallets swept`);
  return { walletsRefunded, failed, refundedSol: refundedLamports / LAMPORTS_PER_SOL, soldWallets };
}
