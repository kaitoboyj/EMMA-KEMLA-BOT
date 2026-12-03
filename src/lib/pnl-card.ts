import { supabaseAdmin } from '@/integrations/supabase/client.server';
import { getSolUsdPrice } from './solana-trading';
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
  amount: number;
  avgCostSol: number;
  costSol: number;
  priceSol: number | null;
  priceUsd: number | null;
  valueSol: number | null;
  unrealizedPnlSol: number | null;
  realizedPnlSol: number;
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

// ---------------------------------------------------------------------------
// Price lookup (DexScreener) — returns SOL and USD price per token unit.
// ---------------------------------------------------------------------------
async function getTokenPrice(mint: string): Promise<{ priceSol: number | null; priceUsd: number | null }> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { 'User-Agent': 'PumpFun/1.0' },
    });
    if (!res.ok) return { priceSol: null, priceUsd: null };
    const json: any = await res.json();
    const pairs: any[] = json?.pairs ?? [];
    const sol = pairs.filter((p) => p.chainId === 'solana');
    const list = sol.length ? sol : pairs;
    list.sort((a, b) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0));
    const best = list[0];
    const priceUsd = Number(best?.priceUsd);
    const priceNative = Number(best?.priceNative);
    return {
      priceUsd: Number.isFinite(priceUsd) ? priceUsd : null,
      priceSol: Number.isFinite(priceNative) ? priceNative : null,
    };
  } catch {
    return { priceSol: null, priceUsd: null };
  }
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
    realizedPnlSol: number;
    lastPriceSol: number | null;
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
        realizedPnlSol: 0,
        lastPriceSol: t.price_sol != null ? Number(t.price_sol) : null,
      };
      byMint.set(t.mint, a);
    }
    if (t.symbol) a.symbol = t.symbol;
    if (t.price_sol != null && Number.isFinite(Number(t.price_sol))) a.lastPriceSol = Number(t.price_sol);

    if (t.side === 'buy') {
      a.tokensHeld += tok;
      a.costBasisSol += native;
      investedSol += native;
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

  // Current prices for every token still held.
  const heldMints = Array.from(byMint.entries()).filter(([, a]) => a.tokensHeld > 1e-9);
  const [solUsd, prices] = await Promise.all([
    getSolUsdPrice(),
    Promise.all(heldMints.map(([mint]) => getTokenPrice(mint))),
  ]);

  const holdings: PnlHolding[] = [];
  let unrealizedPnlSol = 0;
  let portfolioValueSol = 0;

  heldMints.forEach(([mint, a], i) => {
    const p = prices[i];
    const priceSol = p.priceSol ?? a.lastPriceSol;
    const valueSol = priceSol != null ? a.tokensHeld * priceSol : null;
    const unrealized = valueSol != null ? valueSol - a.costBasisSol : null;
    if (unrealized != null) unrealizedPnlSol += unrealized;
    if (valueSol != null) portfolioValueSol += valueSol;
    holdings.push({
      mint,
      symbol: a.symbol,
      amount: a.tokensHeld,
      avgCostSol: a.tokensHeld > 0 ? a.costBasisSol / a.tokensHeld : 0,
      costSol: a.costBasisSol,
      priceSol,
      priceUsd: p.priceUsd,
      valueSol,
      unrealizedPnlSol: unrealized,
      realizedPnlSol: a.realizedPnlSol,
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
// Card rendering
// ---------------------------------------------------------------------------
const C = {
  bg1: '#0A1120',
  bg2: '#0F1B33',
  panel: '#141F38',
  panelBorder: '#23324F',
  text: '#E8EEF9',
  muted: '#8EA0C0',
  faint: '#5C6F92',
  green: '#22C55E',
  red: '#EF4444',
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
  return `${sign}$${abs.toFixed(2)}`;
}

function fmtAmount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  if (abs >= 1) return n.toFixed(2);
  return n.toPrecision(3);
}

function truncate(ctx: any, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxWidth) s = s.slice(0, -1);
  return `${s}…`;
}

// Renders a PNG PnL card and returns the raw bytes.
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
  const ROW_H = 60;
  const bodyRows = showRows.length > 0 ? showRows.length : 1;
  const H = 560 + bodyRows * ROW_H + (extraCount > 0 ? 34 : 0);

  const canvas = loadCanvas().createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const font = (size: number, weight: '400' | '700' = '400') =>
    `${weight === '700' ? 'bold' : 'normal'} ${size}px Inter`;

  // Background
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, C.bg1);
  bg.addColorStop(1, C.bg2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const up = summary.totalPnlSol >= 0;
  const accent = up ? C.green : C.red;

  // Top accent bar
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, W, 6);

  let y = 68;

  // Header
  ctx.fillStyle = C.text;
  ctx.font = font(30, '700');
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('PumpFun', PAD, y);
  const brandW = ctx.measureText('PumpFun').width;
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(PAD + brandW + 10, y - 10, 6, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = C.muted;
  ctx.font = font(15, '400');
  const dateStr = summary.generatedAt.toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC';
  ctx.textAlign = 'right';
  ctx.fillText(dateStr, W - PAD, y - 8);
  ctx.textAlign = 'left';

  y += 26;
  ctx.fillStyle = C.faint;
  ctx.font = font(14, '400');
  ctx.fillText('PROFIT & LOSS REPORT', PAD, y);

  // Account name and wallet (short form) for this report.
  const identity = [opts.accountName, opts.wallet].filter(Boolean).join('   ');
  if (identity) {
    ctx.textAlign = 'right';
    ctx.fillStyle = C.muted;
    ctx.font = font(14, '400');
    ctx.fillText(truncate(ctx, identity, W - PAD - 286), W - PAD, y);
    ctx.textAlign = 'left';
  }

  // Big total P&L
  y += 58;
  ctx.fillStyle = C.muted;
  ctx.font = font(15, '400');
  ctx.fillText('Total P&L', PAD, y);

  y += 60;
  const sign = summary.totalPnlSol >= 0 ? '+' : '-';
  ctx.fillStyle = accent;
  ctx.font = font(58, '700');
  const pnlSolText = `${sign}${fmtSol(Math.abs(summary.totalPnlSol))} SOL`;
  ctx.fillText(pnlSolText, PAD, y);

  y += 40;
  const usdTotal = summary.solUsd != null ? summary.totalPnlSol * summary.solUsd : null;
  const pct = summary.investedSol > 0 ? (summary.totalPnlSol / summary.investedSol) * 100 : null;
  ctx.font = font(20, '400');
  ctx.fillStyle = C.text;
  let secondary = `${usdTotal != null ? `${sign}${fmtUsd(Math.abs(usdTotal))}` : '— USD'}`;
  if (pct != null) secondary += `   (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
  ctx.fillText(secondary, PAD, y);

  // Stat panels
  y += 40;
  const stats = [
    { label: 'Realized P&L', value: summary.realizedPnlSol, sol: true },
    { label: 'Unrealized P&L', value: summary.unrealizedPnlSol, sol: true },
    { label: 'Positions Value', value: summary.portfolioValueSol, sol: true, neutral: true },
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
    ctx.font = font(13, '400');
    ctx.fillText(s.label.toUpperCase(), bx + 18, y + 30);

    const col = s.neutral ? C.text : s.value >= 0 ? C.green : C.red;
    ctx.fillStyle = col;
    ctx.font = font(26, '700');
    const vsign = s.value >= 0 && !s.neutral ? '+' : '';
    ctx.fillText(`${vsign}${fmtSol(s.value)} SOL`, bx + 18, y + 64);
  });

  y += boxH + 44;

  // Holdings table header
  ctx.fillStyle = C.muted;
  ctx.font = font(13, '400');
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
    ctx.font = font(16, '400');
    ctx.fillText('No open positions yet — your filled buys will appear here.', PAD, y + 34);
  } else {
    showRows.forEach((h) => {
      const rowMid = y + ROW_H / 2 + 4;

      ctx.fillStyle = C.text;
      ctx.font = font(17, '700');
      ctx.fillText(truncate(ctx, h.symbol, 300), colToken, rowMid);

      ctx.fillStyle = C.faint;
      ctx.font = font(12, '400');
      ctx.fillText(`${h.mint.slice(0, 4)}…${h.mint.slice(-4)}`, colToken, rowMid + 18);

      ctx.fillStyle = C.muted;
      ctx.font = font(16, '400');
      ctx.fillText(fmtAmount(h.amount), colAmount, rowMid);

      ctx.textAlign = 'right';
      ctx.fillStyle = C.text;
      ctx.font = font(16, '400');
      ctx.fillText(h.valueSol != null ? fmtSol(h.valueSol) : '—', colValue + 60, rowMid);

      const pnl = h.unrealizedPnlSol;
      const pnlCol = pnl == null ? C.faint : pnl >= 0 ? C.green : C.red;
      ctx.fillStyle = pnlCol;
      ctx.font = font(16, '700');
      const pnlText = pnl == null ? '—' : `${pnl >= 0 ? '+' : '-'}${fmtSol(Math.abs(pnl))}`;
      ctx.fillText(pnlText, W - PAD, rowMid);
      ctx.font = font(12, '400');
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
      ctx.font = font(13, '400');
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
  ctx.font = font(13, '400');
  const label = opts.label ? ` • ${opts.label}` : '';
  ctx.fillText(`PumpFun • Solana${label} • ${summary.tradeCount} executed trade${summary.tradeCount === 1 ? '' : 's'}`, PAD, H - 34);
  ctx.textAlign = 'right';
  ctx.fillText('Not financial advice', W - PAD, H - 34);
  ctx.textAlign = 'left';

  return canvas.toBuffer('image/png');
}
