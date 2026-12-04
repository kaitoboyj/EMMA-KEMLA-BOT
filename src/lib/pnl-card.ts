import { supabaseAdmin } from '@/integrations/supabase/client.server';
import { getSolUsdPrice } from './solana-trading';
import { getBondingCurveSnapshot, fetchPumpCoinInfo } from './pump-buy';
import { INTER_400, INTER_700 } from './fonts/inter';
import * as canvasNative from '@napi-rs/canvas';

// `@napi-rs/canvas` ships a native `.node` binary plus a per-platform partner
// package (e.g. @napi-rs/canvas-linux-x64-gnu on Netlify). It MUST be pulled in
// with a static ESM import — never a runtime `createRequire` — so Rollup and
// Nitro's dependency tracer can see it. Nitro then marks it external and copies
// the package plus the matching platform binary into the serverless bundle.
// (A hidden `require('@napi-rs/canvas')` is invisible to the tracer, which is
// why the PnL card previously failed with "Couldn't Build PnL Card".)
type CanvasModule = typeof import('@napi-rs/canvas');
function loadCanvas(): CanvasModule {
  return canvasNative as CanvasModule;
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------
// Fonts are embedded as base64 so the card renders even on hosts (Netlify
// functions / AWS Lambda) that ship no system fonts.
let fontsReady: boolean | null = null;
function ensureFonts(): boolean {
  if (fontsReady !== null) return fontsReady;
  try {
    const { GlobalFonts } = loadCanvas();
    GlobalFonts.register(Buffer.from(INTER_400, 'base64'), 'Inter');
    GlobalFonts.register(Buffer.from(INTER_700, 'base64'), 'Inter');
    fontsReady = true;
  } catch (e) {
    console.error('pnl font registration failed:', e);
    fontsReady = false;
  }
  return fontsReady;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type PnlHolding = {
  mint: string;
  symbol: string;
  name: string;
  logoUrl: string | null;
  amount: number;
  avgCostSol: number;
  costSol: number;
  investedSol: number;
  priceSol: number | null;
  priceUsd: number | null;
  valueSol: number | null;
  unrealizedPnlSol: number | null;
  realizedPnlSol: number;
  totalPnlSol: number;
  entryPriceSol: number | null;
  entryMarketCapUsd: number | null;
  currentMarketCapUsd: number | null;
  pnlUsd: number | null;
  roiPct: number | null;
  multiple: number | null;
  firstBuyAt: Date | null;
  heldMs: number;
};

export type PnlSummary = {
  realizedPnlSol: number;
  unrealizedPnlSol: number;
  totalPnlSol: number;
  portfolioValueSol: number;
  investedSol: number;
  solUsd: number | null;
  holdings: PnlHolding[];
  tradeCount: number;
  generatedAt: Date;
};

type TradeRow = {
  mint: string;
  symbol: string | null;
  side: string;
  native_amount: number;
  token_amount: number;
  price_sol: number | null;
  status: string;
  created_at: string;
};

type TokenMeta = {
  priceSol: number | null; // SOL per whole token
  priceUsd: number | null;
  marketCapUsd: number | null;
  imageUrl: string | null;
  name: string | null;
};

// ---------------------------------------------------------------------------
// Market data — DexScreener first, then the on-chain pump.fun bonding curve so
// brand-new coins that indexers have not picked up still resolve.
// ---------------------------------------------------------------------------
async function getTokenMeta(mint: string): Promise<TokenMeta> {
  const empty: TokenMeta = { priceSol: null, priceUsd: null, marketCapUsd: null, imageUrl: null, name: null };
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { 'User-Agent': 'PumpFun/1.0' },
    });
    if (res.ok) {
      const json: any = await res.json();
      const pairs: any[] = json?.pairs ?? [];
      const sol = pairs.filter((p) => p.chainId === 'solana');
      const list = sol.length ? sol : pairs;
      list.sort((a, b) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
      const best = list[0];
      if (best) {
        const priceUsd = Number(best?.priceUsd);
        const priceNative = Number(best?.priceNative);
        const mcap = Number(best?.marketCap ?? best?.fdv);
        return {
          priceUsd: Number.isFinite(priceUsd) ? priceUsd : null,
          priceSol: Number.isFinite(priceNative) ? priceNative : null,
          marketCapUsd: Number.isFinite(mcap) ? mcap : null,
          imageUrl: typeof best?.info?.imageUrl === 'string' ? best.info.imageUrl : null,
          name: best?.baseToken?.name ?? null,
        };
      }
    }
  } catch {
    // fall through to the on-chain path
  }

  try {
    const [snap, info, solUsd] = await Promise.all([
      getBondingCurveSnapshot(mint),
      fetchPumpCoinInfo(mint).catch(() => null),
      getSolUsdPrice(),
    ]);
    if (snap) {
      // snapshot.priceSol is SOL per raw (1e-6) token unit; scale to a whole token.
      const priceSolWhole = snap.priceSol > 0 ? snap.priceSol * 1_000_000 : null;
      return {
        priceSol: priceSolWhole,
        priceUsd: priceSolWhole != null && solUsd != null ? priceSolWhole * solUsd : null,
        marketCapUsd: solUsd != null ? snap.marketCapSol * solUsd : null,
        imageUrl: info?.logoUrl ?? null,
        name: info?.name ?? null,
      };
    }
  } catch {
    // no curve / offline — leave everything blank
  }
  return empty;
}

// ---------------------------------------------------------------------------
// PnL computation — average-cost method, realised on each sell.
// ---------------------------------------------------------------------------
export async function computeUserPnl(userId: number): Promise<PnlSummary> {
  const { data } = await supabaseAdmin
    .from('trades')
    .select('mint, symbol, side, native_amount, token_amount, price_sol, status, created_at')
    .eq('telegram_user_id', userId)
    .eq('status', 'confirmed')
    .order('created_at', { ascending: true });

  const trades = (data ?? []) as TradeRow[];

  type Agg = {
    symbol: string;
    tokensHeld: number;
    costBasisSol: number;
    investedSol: number;
    realizedPnlSol: number;
    lastPriceSol: number | null;
    firstBuyPriceSol: number | null;
    firstBuyAt: Date | null;
  };
  const byMint = new Map<string, Agg>();
  let investedSol = 0;
  let realizedPnlSol = 0;

  for (const t of trades) {
    const native = Number(t.native_amount) || 0;
    const tok = Number(t.token_amount) || 0;
    if (!t.mint) continue;
    let a = byMint.get(t.mint);
    if (!a) {
      a = {
        symbol: t.symbol ?? t.mint.slice(0, 6),
        tokensHeld: 0,
        costBasisSol: 0,
        investedSol: 0,
        realizedPnlSol: 0,
        lastPriceSol: t.price_sol != null ? Number(t.price_sol) : null,
        firstBuyPriceSol: null,
        firstBuyAt: null,
      };
      byMint.set(t.mint, a);
    }
    if (t.symbol) a.symbol = t.symbol;
    if (t.price_sol != null && Number.isFinite(Number(t.price_sol))) a.lastPriceSol = Number(t.price_sol);

    if (t.side === 'buy') {
      a.tokensHeld += tok;
      a.costBasisSol += native;
      a.investedSol += native;
      investedSol += native;
      if (a.firstBuyPriceSol == null && t.price_sol != null && Number.isFinite(Number(t.price_sol))) {
        a.firstBuyPriceSol = Number(t.price_sol);
      }
      if (a.firstBuyAt == null) a.firstBuyAt = new Date(t.created_at);
    } else if (t.side === 'sell') {
      const avgCost = a.tokensHeld > 0 ? a.costBasisSol / a.tokensHeld : 0;
      const costSold = avgCost * tok;
      const realized = native - costSold;
      a.realizedPnlSol += realized;
      realizedPnlSol += realized;
      a.tokensHeld = Math.max(0, a.tokensHeld - tok);
      a.costBasisSol = Math.max(0, a.costBasisSol - costSold);
    }
  }

  // Live price + identity for every token still held.
  const heldMints = Array.from(byMint.entries()).filter(([, a]) => a.tokensHeld > 1e-9);
  const [solUsd, metas] = await Promise.all([
    getSolUsdPrice(),
    Promise.all(heldMints.map(([mint]) => getTokenMeta(mint))),
  ]);

  const holdings: PnlHolding[] = [];
  let unrealizedPnlSol = 0;
  let portfolioValueSol = 0;
  const now = Date.now();

  heldMints.forEach(([mint, a], i) => {
    const meta = metas[i];
    const priceSol = meta.priceSol ?? a.lastPriceSol;
    const priceUsd = meta.priceUsd ?? (priceSol != null && solUsd != null ? priceSol * solUsd : null);
    const valueSol = priceSol != null ? a.tokensHeld * priceSol : null;
    const unrealized = valueSol != null ? valueSol - a.costBasisSol : null;
    if (unrealized != null) unrealizedPnlSol += unrealized;
    if (valueSol != null) portfolioValueSol += valueSol;

    const totalPnl = a.realizedPnlSol + (unrealized ?? 0);
    const invested = a.investedSol;
    const roiPct = invested > 0 ? (totalPnl / invested) * 100 : null;
    const multiple = invested > 0 ? (invested + totalPnl) / invested : null;
    const pnlUsd = solUsd != null ? totalPnl * solUsd : null;

    // Entry market cap: current cap ÷ current price × entry price (both in SOL).
    let entryMarketCapUsd: number | null = null;
    const currentMarketCapUsd = meta.marketCapUsd;
    if (
      currentMarketCapUsd != null &&
      solUsd != null &&
      priceSol != null &&
      priceSol > 0 &&
      a.firstBuyPriceSol != null
    ) {
      const currentMarketCapSol = currentMarketCapUsd / solUsd;
      const supplyTokens = currentMarketCapSol / priceSol;
      entryMarketCapUsd = supplyTokens * a.firstBuyPriceSol * solUsd;
    }

    holdings.push({
      mint,
      symbol: a.symbol,
      name: meta.name ?? a.symbol,
      logoUrl: meta.imageUrl,
      amount: a.tokensHeld,
      avgCostSol: a.tokensHeld > 0 ? a.costBasisSol / a.tokensHeld : 0,
      costSol: a.costBasisSol,
      investedSol: invested,
      priceSol,
      priceUsd,
      valueSol,
      unrealizedPnlSol: unrealized,
      realizedPnlSol: a.realizedPnlSol,
      totalPnlSol: totalPnl,
      entryPriceSol: a.firstBuyPriceSol,
      entryMarketCapUsd,
      currentMarketCapUsd,
      pnlUsd,
      roiPct,
      multiple,
      firstBuyAt: a.firstBuyAt,
      heldMs: a.firstBuyAt ? now - a.firstBuyAt.getTime() : 0,
    });
  });

  holdings.sort((x, y) => (y.valueSol ?? 0) - (x.valueSol ?? 0));

  return {
    realizedPnlSol,
    unrealizedPnlSol,
    totalPnlSol: realizedPnlSol + unrealizedPnlSol,
    portfolioValueSol,
    investedSol,
    solUsd,
    holdings,
    tradeCount: trades.length,
    generatedAt: new Date(),
  };
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------
const C = {
  bg1: '#02100A',
  bg2: '#0A2A17',
  panelBorder: 'rgba(134,243,136,0.20)',
  text: '#EBFBF1',
  muted: '#8FB7A3',
  green: '#86F388',
  red: '#FF6B6B',
};

function fmtAmount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  if (abs >= 1) return n.toFixed(2);
  return n.toPrecision(3);
}

// SOL amount with trailing zeros trimmed: 1 → "1", 0.5 → "0.5", 1.25 → "1.25".
function fmtSolShort(n: number): string {
  const abs = Math.abs(n);
  let s: string;
  if (abs >= 1000) s = abs.toFixed(0);
  else if (abs >= 1) s = abs.toFixed(3);
  else if (abs >= 0.01) s = abs.toFixed(4);
  else s = abs.toFixed(6);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

function truncate(ctx: any, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxWidth) s = s.slice(0, -1);
  return `${s}…`;
}

const FONT = (size: number, weight: '400' | '700' = '400') =>
  `${weight === '700' ? 'bold' : 'normal'} ${size}px Inter`;

// Fetches a token logo and decodes it into a canvas image. Returns null on any
// failure so the card still renders (with a lettered placeholder).
async function loadLogo(url: string | null): Promise<any | null> {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const img = await (loadCanvas() as any).loadImage(buf);
    return img;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Single-token PnL card
// ---------------------------------------------------------------------------
// Token logo on the left, the profit/loss (in SOL) on the right — green when the
// user is up, red when they are down — and the Telegram account name printed
// along the bottom of the image.
export async function renderTokenPnlCard(
  holding: PnlHolding,
  opts: { accountName?: string } = {},
): Promise<Buffer> {
  ensureFonts();

  const W = 900;
  const H = 480;
  const PAD = 50;

  const canvas = loadCanvas().createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const up = holding.totalPnlSol >= 0;
  const accent = up ? C.green : C.red;

  // Background + accent bar
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, C.bg1);
  bg.addColorStop(1, C.bg2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, W, 6);

  // Brand
  ctx.fillStyle = C.text;
  ctx.font = FONT(26, '700');
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('PumpFun', PAD, 64);
  const brandW = ctx.measureText('PumpFun').width;
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(PAD + brandW + 10, 56, 6, 0, Math.PI * 2);
  ctx.fill();

  // Token logo (circular) or a lettered placeholder
  const logo = await loadLogo(holding.logoUrl);
  const r = 74;
  const cx = PAD + r;
  const cy = 214;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  if (logo) {
    ctx.drawImage(logo, cx - r, cy - r, r * 2, r * 2);
  } else {
    ctx.fillStyle = '#0E3A22';
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
    ctx.fillStyle = accent;
    ctx.font = FONT(60, '700');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((holding.symbol || '?').slice(0, 1).toUpperCase(), cx, cy + 3);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
  ctx.restore();
  ctx.strokeStyle = C.panelBorder;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  // Token name next to the logo
  const tx = PAD + r * 2 + 30;
  ctx.fillStyle = C.text;
  ctx.font = FONT(36, '700');
  ctx.fillText(truncate(ctx, holding.symbol || '—', 300), tx, 196);
  ctx.fillStyle = C.muted;
  ctx.font = FONT(17, '400');
  ctx.fillText(truncate(ctx, holding.name || holding.symbol || '', 300), tx, 224);
  ctx.fillStyle = C.muted;
  ctx.font = FONT(16, '400');
  ctx.fillText(`Holding ${fmtAmount(holding.amount)} ${holding.symbol}`, tx, 254);

  // Profit / loss on the right
  ctx.textAlign = 'right';
  ctx.fillStyle = accent;
  ctx.font = FONT(16, '700');
  ctx.fillText(up ? 'PROFIT' : 'LOSS', W - PAD, 158);

  const sign = holding.totalPnlSol < 0 ? '-' : '';
  ctx.fillStyle = accent;
  ctx.font = FONT(68, '700');
  ctx.fillText(`${sign}${fmtSolShort(holding.totalPnlSol)} SOL`, W - PAD, 226);
  ctx.textAlign = 'left';

  // Telegram account name along the bottom
  if (opts.accountName) {
    ctx.strokeStyle = C.panelBorder;
    ctx.beginPath();
    ctx.moveTo(PAD, H - 74);
    ctx.lineTo(W - PAD, H - 74);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = C.text;
    ctx.font = FONT(22, '700');
    ctx.fillText(truncate(ctx, opts.accountName, W - PAD * 2), W / 2, H - 34);
    ctx.textAlign = 'left';
  }

  return canvas.toBuffer('image/png');
}
