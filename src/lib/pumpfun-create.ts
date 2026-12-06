import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  Transaction,
} from '@solana/web3.js';
import { PUMP_SDK } from '@pump-fun/pump-sdk';
import { supabaseAdmin } from '@/integrations/supabase/client.server';
import { getConnection } from './solana-trading';

// Storage bucket that holds token artwork + Metaplex metadata JSON. Created
// lazily (public) the first time we publish a coin so the operator does not
// have to provision it by hand.
const BUCKET = process.env.SUPABASE_TOKEN_BUCKET ?? 'token-metadata';

// pump.fun program expects a standard Metaplex off-chain metadata document.
export type TokenMetadataInput = {
  name: string;
  symbol: string;
  description: string;
  imageUrl: string;
  twitter?: string;
  telegram?: string;
  website?: string;
};

type UploadResult = { url: string | null; error?: string };

async function ensureBucket(): Promise<void> {
  try {
    const { data } = await supabaseAdmin.storage.getBucket(BUCKET);
    if (data) return;
  } catch {
    // getBucket throws when the bucket is absent on some SDK versions.
  }
  try {
    await supabaseAdmin.storage.createBucket(BUCKET, {
      public: true,
      fileSizeLimit: 5 * 1024 * 1024,
    });
  } catch (e) {
    // Already-exists / permission errors are non-fatal; the upload below will
    // surface a real failure if the bucket truly cannot be used.
    console.warn('ensureBucket:', (e as Error)?.message);
  }
}

async function uploadObject(path: string, body: Buffer, contentType: string): Promise<UploadResult> {
  await ensureBucket();
  const { error } = await supabaseAdmin.storage
    .from(BUCKET)
    .upload(path, body, { contentType, upsert: true });
  if (error) return { url: null, error: error.message };
  const { data } = supabaseAdmin.storage.from(BUCKET).getPublicUrl(path);
  return { url: data.publicUrl };
}

// Stores the uploaded artwork and returns a permanent public URL for it.
export async function uploadTokenImage(bytes: Buffer, ext = 'png'): Promise<UploadResult> {
  const safeExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
  const contentType = safeExt === 'png' ? 'image/png' : safeExt === 'gif' ? 'image/gif' : 'image/jpeg';
  return uploadObject(`images/${randomSlug()}.${safeExt}`, bytes, contentType);
}

// Publishes the Metaplex JSON document and returns its public URL (the `uri`
// that gets written on-chain).
export async function uploadTokenMetadata(meta: TokenMetadataInput): Promise<UploadResult> {
  const json = Buffer.from(JSON.stringify(meta), 'utf8');
  return uploadObject(`metadata/${randomSlug()}.json`, json, 'application/json');
}

function randomSlug(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Downloads a Telegram-hosted file (used to grab a user's token artwork).
// `tokenOverride` lets the caller pass the bot token that received the upload —
// Telegram file_ids are bot-specific, so the matching bot must fetch the file.
export async function downloadTelegramFile(fileId: string, tokenOverride?: string): Promise<Buffer | null> {
  try {
    const token = tokenOverride || process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return null;
    const meta = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`, {
      signal: AbortSignal.timeout(15_000),
    }).then((r) => r.json() as Promise<any>);
    const filePath = meta?.result?.file_path;
    if (!filePath) return null;
    const fileRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!fileRes.ok) return null;
    return Buffer.from(await fileRes.arrayBuffer());
  } catch (e) {
    console.error('downloadTelegramFile error:', e);
    return null;
  }
}

async function confirmTransaction(signature: string, timeoutMs = 60_000): Promise<void> {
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
  throw new Error('Token creation was not confirmed in time');
}

// Creates a brand-new pump.fun coin on the bonding curve, signed by the user's
// own wallet. Uses the official pump-sdk `create_v2` builder (Token-2022).
export async function createPumpToken(opts: {
  payer: Keypair;
  name: string;
  symbol: string;
  uri: string;
}): Promise<{ mint: string; signature: string }> {
  const conn = getConnection();
  const mint = Keypair.generate();

  const createIx = await PUMP_SDK.createV2Instruction({
    mint: mint.publicKey,
    name: opts.name,
    symbol: opts.symbol,
    uri: opts.uri,
    creator: opts.payer.publicKey,
    user: opts.payer.publicKey,
    mayhemMode: false,
  });

  const tx = new Transaction();
  tx.add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: Number(process.env.TOKEN_CREATE_CU_LIMIT ?? 600_000),
    }),
  );
  tx.add(
    ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: Number(process.env.TOKEN_CREATE_PRIORITY_MICRO_LAMPORTS ?? 50_000),
    }),
  );
  tx.add(createIx);

  const { blockhash } = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = opts.payer.publicKey;
  tx.sign(opts.payer, mint);

  const signature = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
    preflightCommitment: 'confirmed',
  });
  await confirmTransaction(signature);

  return { mint: mint.publicKey.toBase58(), signature };
}

// Validates + trims a user supplied coin name/symbol against pump.fun limits.
export function normaliseName(raw: string): string | null {
  const v = raw.trim();
  if (v.length < 1 || v.length > 32) return null;
  return v;
}

export function normaliseSymbol(raw: string): string | null {
  const v = raw.trim().replace(/\s+/g, '');
  if (v.length < 1 || v.length > 13) return null;
  return v;
}

export const PUMP_CREATE_PROGRAM_ID = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');

// A coin the user has launched, either through this bot or on the pump.fun
// site/app, normalised for the Token List screen.
export type CreatedCoin = {
  mint: string;
  name: string;
  symbol: string;
  marketCapUsd: number | null;
  source: 'bot' | 'pumpfun';
  createdAt: string | null;
};

// Persists a coin this bot launched so the Token List can always show it, even
// once third-party indexers stop returning it. Idempotent per (user, mint).
export async function recordCreatedToken(opts: {
  telegramUserId: number;
  walletAddress: string;
  mint: string;
  name: string;
  symbol: string;
}): Promise<void> {
  try {
    await supabaseAdmin.from('created_tokens').upsert(
      {
        telegram_user_id: opts.telegramUserId,
        wallet_address: opts.walletAddress,
        mint: opts.mint,
        name: opts.name,
        symbol: opts.symbol,
      },
      { onConflict: 'telegram_user_id,mint' },
    );
  } catch (e) {
    console.error('recordCreatedToken error:', e);
  }
}

// Reads coins a wallet created on the pump.fun site/app from pump.fun's public
// frontend API. Best-effort: any failure just yields an empty list so the Token
// List still works from the bot's own `created_tokens` records.
export async function fetchCoinsCreatedByWallet(wallet: string): Promise<CreatedCoin[]> {
  try {
    const res = await fetch(
      `https://frontend-api-v3.pump.fun/coins/user-created-coins/${encodeURIComponent(wallet)}?offset=0&limit=50&includeNsfw=false`,
      {
        headers: { Origin: 'https://pump.fun', Accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!res.ok) return [];
    const data: any = await res.json();
    const arr = Array.isArray(data) ? data : Array.isArray(data?.coins) ? data.coins : [];
    return (arr as any[])
      .map((c) => ({
        mint: String(c?.mint ?? ''),
        name: String(c?.name ?? ''),
        symbol: String(c?.symbol ?? ''),
        marketCapUsd:
          typeof c?.usd_market_cap === 'number'
            ? c.usd_market_cap
            : typeof c?.market_cap === 'number'
              ? c.market_cap
              : null,
        source: 'pumpfun' as const,
        createdAt: c?.created_timestamp ? new Date(Number(c.created_timestamp)).toISOString() : null,
      }))
      .filter((c) => c.mint.length >= 32);
  } catch {
    return [];
  }
}
