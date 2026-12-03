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
  panel: 'rgba(255,255,255,0.05)',
  panelBorder: 'rgba(134,243,136,0.20)',
  accent: '#86F388',
  accentSoft: '#3BE27A',
  text: '#EBFBF1',
  muted: '#8FB7A3',
  faint: '#5B7C6C',
  green: '#86F388',
  red: '#FF6B6B',
  white: '#FFFFFF',
};

function roundedRect(ctx: any, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fmtSol(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toFixed(0);
  if (abs >= 1) return n.toFixed(3);
  return n.toFixed(5);
}

function fmtUsd(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}K`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  return `${sign}$${abs.toFixed(4)}`;
}

function fmtAmount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  if (abs >= 1) return n.toFixed(2);
  return n.toPrecision(3);
}

// Compact market-cap formatter: 65.8K / 1.24M / 320.5M.
function fmtMcap(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${(abs / 1_000).toFixed(1)}K`;
  return `$${abs.toFixed(2)}`;
}

// Human duration like "14h 36m", "2d 3h", "36m", "<1m".
function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return '<1m';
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

function paintBackground(ctx: any, W: number, H: number, accent: string) {
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, C.bg1);
  bg.addColorStop(1, C.bg2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, W, 6);
}

// Left-aligned brand wordmark + status dot.
function drawBrand(ctx: any, x: number, y: number, accent: string) {
  ctx.fillStyle = C.text;
  ctx.font = FONT(28, '700');
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('PumpFun', x, y);
  const w = ctx.measureText('PumpFun').width;
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(x + w + 10, y - 9, 6, 0, Math.PI * 2);
  ctx.fill();
}

function drawStatBox(
  ctx: any,
  x: number,
  y: number,
  w: number,
  h: number,
  label: string,
  value: string,
  valueColor: string,
  sub?: string,
) {
  ctx.fillStyle = C.panel;
  roundedRect(ctx, x, y, w, h, 14);
  ctx.fill();
  ctx.strokeStyle = C.panelBorder;
  ctx.lineWidth = 1;
  roundedRect(ctx, x, y, w, h, 14);
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = C.muted;
  ctx.font = FONT(12, '400');
  ctx.fillText(label.toUpperCase(), x + 16, y + 28);

  ctx.fillStyle = valueColor;
  ctx.font = FONT(sub ? 26 : 30, '700');
  ctx.fillText(value, x + 16, sub ? y + 62 : y + 66);

  if (sub) {
    ctx.fillStyle = C.muted;
    ctx.font = FONT(13, '400');
    ctx.fillText(sub, x + 16, y + 88);
  }
}

// ---------------------------------------------------------------------------
// Portfolio summary card
// ---------------------------------------------------------------------------
export function renderPnlCard(
  summary: PnlSummary,
  opts: { label?: string; accountName?: string; wallet?: string } = {},
): Buffer {
  ensureFonts();

  const allRows = summary.holdings;
  const showRows = allRows.slice(0, 8);
  const extraCount = Math.max(0, allRows.length - showRows.length);

  const W = 1000;
  const PAD = 46;
  const ROW_H = 62;
  const bodyRows = showRows.length > 0 ? showRows.length : 1;
  const H = 610 + bodyRows * ROW_H + (extraCount > 0 ? 34 : 0);

  const canvas = loadCanvas().createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const up = summary.totalPnlSol >= 0;
  const accent = up ? C.green : C.red;

  paintBackground(ctx, W, H, accent);

  let y = 70;
  drawBrand(ctx, PAD, y, accent);

  ctx.fillStyle = C.muted;
  ctx.font = FONT(15, '400');
  const dateStr = summary.generatedAt.toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC';
  ctx.textAlign = 'right';
  ctx.fillText(dateStr, W - PAD, y - 8);
  ctx.textAlign = 'left';

  y += 28;
  ctx.fillStyle = C.faint;
  ctx.font = FONT(14, '400');
  ctx.fillText('PORTFOLIO P&L REPORT', PAD, y);

  const identity = [opts.accountName, opts.wallet].filter(Boolean).join('   ');
  if (identity) {
    ctx.textAlign = 'right';
    ctx.fillStyle = C.muted;
    ctx.font = FONT(14, '400');
    ctx.fillText(truncate(ctx, identity, W - PAD - 286), W - PAD, y);
    ctx.textAlign = 'left';
  }

  // Big total P&L
  y += 58;
  ctx.fillStyle = C.muted;
  ctx.font = FONT(15, '400');
  ctx.fillText('Total P&L', PAD, y);

  y += 62;
  const sign = summary.totalPnlSol >= 0 ? '+' : '-';
  ctx.fillStyle = accent;
  ctx.font = FONT(58, '700');
  ctx.fillText(`${sign}${fmtSol(Math.abs(summary.totalPnlSol))} SOL`, PAD, y);

  y += 42;
  const usdTotal = summary.solUsd != null ? summary.totalPnlSol * summary.solUsd : null;
  const pct = summary.investedSol > 0 ? (summary.totalPnlSol / summary.investedSol) * 100 : null;
  ctx.font = FONT(20, '400');
  ctx.fillStyle = C.text;
  let secondary = `${usdTotal != null ? `${sign}${fmtUsd(Math.abs(usdTotal))}` : '— USD'}`;
  if (pct != null) secondary += `   (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
  ctx.fillText(secondary, PAD, y);

  // Stat panels
  y += 40;
  const stats = [
    { label: 'Realized P&L', value: summary.realizedPnlSol, sol: true },
    { label: 'Unrealized P&L', value: summary.unrealizedPnlSol, sol: true },
    { label: 'Positions Value', value: summary.portfolioValueSol, neutral: true },
  ];
  const gap = 18;
  const boxW = (W - PAD * 2 - gap * 2) / 3;
  const boxH = 96;
  stats.forEach((s, i) => {
    const bx = PAD + i * (boxW + gap);
    ctx.fillStyle = C.panel;
    roundedRect(ctx, bx, y, boxW, boxH, 14);
    ctx.fill();
    ctx.strokeStyle = C.panelBorder;
    ctx.lineWidth = 1;
    roundedRect(ctx, bx, y, boxW, boxH, 14);
    ctx.stroke();

    ctx.fillStyle = C.muted;
    ctx.font = FONT(13, '400');
    ctx.fillText(s.label.toUpperCase(), bx + 18, y + 30);

    const col = s.neutral ? C.text : s.value >= 0 ? C.green : C.red;
    ctx.fillStyle = col;
    ctx.font = FONT(26, '700');
    const vsign = s.value >= 0 && !s.neutral ? '+' : '';
    ctx.fillText(`${vsign}${fmtSol(s.value)} SOL`, bx + 18, y + 64);
  });

  y += boxH + 44;

  // Holdings table header
  ctx.fillStyle = C.muted;
  ctx.font = FONT(13, '400');
  const colToken = PAD;
  const colAmount = PAD + 430;
  const colValue = PAD + 610;
  ctx.fillText('TOKEN', colToken, y);
  ctx.fillText('HOLDINGS', colAmount, y);
  ctx.textAlign = 'right';
  ctx.fillText('VALUE (SOL)', colValue + 60, y);
  ctx.fillText('P&L', W - PAD, y);
  ctx.textAlign = 'left';
  y += 14;
  ctx.strokeStyle = C.panelBorder;
  ctx.beginPath();
  ctx.moveTo(PAD, y);
  ctx.lineTo(W - PAD, y);
  ctx.stroke();
  y += 12;

  if (showRows.length === 0) {
    ctx.fillStyle = C.faint;
    ctx.font = FONT(16, '400');
    ctx.fillText('No open positions yet — your filled buys will appear here.', PAD, y + 34);
  } else {
    showRows.forEach((h) => {
      const rowMid = y + ROW_H / 2 + 4;

      ctx.fillStyle = C.text;
      ctx.font = FONT(17, '700');
      ctx.fillText(truncate(ctx, h.symbol, 300), colToken, rowMid);

      ctx.fillStyle = C.faint;
      ctx.font = FONT(12, '400');
      ctx.fillText(`${h.mint.slice(0, 4)}…${h.mint.slice(-4)}`, colToken, rowMid + 18);

      ctx.fillStyle = C.muted;
      ctx.font = FONT(16, '400');
      ctx.fillText(fmtAmount(h.amount), colAmount, rowMid);

      ctx.textAlign = 'right';
      ctx.fillStyle = C.text;
      ctx.font = FONT(16, '400');
      ctx.fillText(h.valueSol != null ? fmtSol(h.valueSol) : '—', colValue + 60, rowMid);

      const pnl = h.unrealizedPnlSol;
      const pnlCol = pnl == null ? C.faint : pnl >= 0 ? C.green : C.red;
      ctx.fillStyle = pnlCol;
      ctx.font = FONT(16, '700');
      const pnlText = pnl == null ? '—' : `${pnl >= 0 ? '+' : '-'}${fmtSol(Math.abs(pnl))}`;
      ctx.fillText(pnlText, W - PAD, rowMid);
      ctx.font = FONT(12, '400');
      ctx.fillStyle = C.faint;
      const pnlPct = h.costSol > 0 && pnl != null ? (pnl / h.costSol) * 100 : null;
      if (pnlPct != null) ctx.fillText(`${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}%`, W - PAD, rowMid + 18);
      ctx.textAlign = 'left';

      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.beginPath();
      ctx.moveTo(PAD, y + ROW_H - 6);
      ctx.lineTo(W - PAD, y + ROW_H - 6);
      ctx.stroke();

      y += ROW_H;
    });

    if (extraCount > 0) {
      ctx.fillStyle = C.faint;
      ctx.font = FONT(13, '400');
      ctx.fillText(`+${extraCount} more position${extraCount === 1 ? '' : 's'} not shown`, PAD, y + 8);
      y += 26;
    }
  }

  // Footer
  ctx.strokeStyle = C.panelBorder;
  ctx.beginPath();
  ctx.moveTo(PAD, H - 62);
  ctx.lineTo(W - PAD, H - 62);
  ctx.stroke();
  ctx.fillStyle = C.faint;
  ctx.font = FONT(13, '400');
  const label = opts.label ? ` • ${opts.label}` : '';
  ctx.fillText(
    `PumpFun • Solana${label} • ${summary.tradeCount} executed trade${summary.tradeCount === 1 ? '' : 's'}`,
    PAD,
    H - 34,
  );
  ctx.textAlign = 'right';
  ctx.fillText('Not financial advice', W - PAD, H - 34);
  ctx.textAlign = 'left';

  return canvas.toBuffer('image/png');
}

// ---------------------------------------------------------------------------
// Single-token trade card
// ---------------------------------------------------------------------------
// One card per token, styled like a "call/trade" card: token logo + name,
// entry market cap ("called at"), PnL with percentage and multiple, profit in
// SOL + USD, current market cap, and time held.
export async function renderTradeCard(
  holding: PnlHolding,
  summary: PnlSummary,
): Promise<Buffer> {
  ensureFonts();

  const W = 1000;
  const H = 560;
  const PAD = 46;

  const canvas = loadCanvas().createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const up = holding.totalPnlSol >= 0;
  const accent = up ? C.green : C.red;

  paintBackground(ctx, W, H, accent);

  const logo = await loadLogo(holding.logoUrl);

  // Header
  let y = 66;
  drawBrand(ctx, PAD, y, accent);

  ctx.fillStyle = C.muted;
  ctx.font = FONT(15, '400');
  ctx.textAlign = 'right';
  ctx.fillText(summary.generatedAt.toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC', W - PAD, y - 8);
  ctx.textAlign = 'left';

  y += 26;
  ctx.fillStyle = C.faint;
  ctx.font = FONT(13, '400');
  ctx.fillText('TRADE P&L CARD', PAD, y);

  // Token logo (circular) or a lettered placeholder
  const r = 50;
  const cx = PAD + r;
  const cy = 168;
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
    ctx.font = FONT(44, '700');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((holding.symbol || '?').slice(0, 1).toUpperCase(), cx, cy + 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
  ctx.restore();
  ctx.strokeStyle = C.panelBorder;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  // Token identity
  const tx = PAD + r * 2 + 26;
  ctx.fillStyle = C.text;
  ctx.font = FONT(34, '700');
  ctx.fillText(truncate(ctx, holding.symbol || '—', 430), tx, 150);
  ctx.fillStyle = C.muted;
  ctx.font = FONT(16, '400');
  ctx.fillText(truncate(ctx, holding.name || holding.symbol || '', 430), tx, 178);
  const entryText = holding.entryMarketCapUsd != null ? `called at ${fmtMcap(holding.entryMarketCapUsd)}` : 'entry market cap unavailable';
  ctx.fillStyle = holding.entryMarketCapUsd != null ? C.accentSoft : C.faint;
  ctx.font = FONT(16, '700');
  ctx.fillText(entryText, tx, 204);

  // Hero PnL (right aligned)
  ctx.textAlign = 'right';
  const sign = holding.totalPnlSol >= 0 ? '+' : '-';
  ctx.fillStyle = accent;
  ctx.font = FONT(46, '700');
  ctx.fillText(`${sign}${fmtSol(Math.abs(holding.totalPnlSol))} SOL`, W - PAD, 150);
  ctx.fillStyle = C.text;
  ctx.font = FONT(19, '400');
  const usd = holding.pnlUsd != null ? `${sign}${fmtUsd(Math.abs(holding.pnlUsd))}` : '— USD';
  ctx.fillText(usd, W - PAD, 182);
  if (holding.roiPct != null || holding.multiple != null) {
    ctx.fillStyle = accent;
    ctx.font = FONT(19, '700');
    const parts: string[] = [];
    if (holding.roiPct != null) parts.push(`${holding.roiPct >= 0 ? '+' : ''}${holding.roiPct.toFixed(1)}%`);
    if (holding.multiple != null) parts.push(`${holding.multiple.toFixed(2)}x`);
    ctx.fillText(parts.join('   '), W - PAD, 210);
  }
  ctx.textAlign = 'left';

  // Stat boxes
  const gap = 16;
  const boxW = (W - PAD * 2 - gap * 3) / 4;
  const boxH = 108;
  const by = 300;
  const roiColor = holding.roiPct == null ? C.muted : holding.roiPct >= 0 ? C.green : C.red;
  drawStatBox(ctx, PAD + 0 * (boxW + gap), by, boxW, boxH, 'Entry MCap', fmtMcap(holding.entryMarketCapUsd), C.text);
  drawStatBox(ctx, PAD + 1 * (boxW + gap), by, boxW, boxH, 'Current MCap', fmtMcap(holding.currentMarketCapUsd), C.text);
  drawStatBox(ctx, PAD + 2 * (boxW + gap), by, boxW, boxH, 'Time Held', fmtDuration(holding.heldMs), C.text);
  drawStatBox(
    ctx,
    PAD + 3 * (boxW + gap),
    by,
    boxW,
    boxH,
    'Return',
    holding.roiPct != null ? `${holding.roiPct >= 0 ? '+' : ''}${holding.roiPct.toFixed(0)}%` : '—',
    roiColor,
    holding.multiple != null ? `${holding.multiple.toFixed(2)}x` : undefined,
  );

  // Holdings line + footer
  ctx.fillStyle = C.muted;
  ctx.font = FONT(15, '400');
  const holdLine = `Holding ${fmtAmount(holding.amount)} ${holding.symbol}`;
  const costLine = ` • Cost ${fmtSol(holding.costSol)} SOL`;
  const valueLine = holding.valueSol != null ? ` • Value ${fmtSol(holding.valueSol)} SOL` : '';
  ctx.fillText(truncate(ctx, `${holdLine}${costLine}${valueLine}`, W - PAD * 2), PAD, by + boxH + 46);

  ctx.strokeStyle = C.panelBorder;
  ctx.beginPath();
  ctx.moveTo(PAD, H - 62);
  ctx.lineTo(W - PAD, H - 62);
  ctx.stroke();
  ctx.fillStyle = C.faint;
  ctx.font = FONT(13, '400');
  ctx.fillText(`PumpFun • Solana • ${holding.mint.slice(0, 4)}…${holding.mint.slice(-4)}`, PAD, H - 34);
  ctx.textAlign = 'right';
  ctx.fillText('Not financial advice', W - PAD, H - 34);
  ctx.textAlign = 'left';

  return canvas.toBuffer('image/png');
}
