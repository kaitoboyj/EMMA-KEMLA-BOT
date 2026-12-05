import { supabaseAdmin } from '@/integrations/supabase/client.server';
import { getSolUsdPrice } from './solana-trading';
import { getBondingCurveSnapshot, fetchPumpCoinInfo } from './pump-buy';
import { INTER_400, INTER_700 } from './fonts/inter';
import { PNL_TEMPLATE_JPG_BASE64 } from './pnl-template-data';
import * as gifencNs from 'gifenc';
import * as canvasNative from '@napi-rs/canvas';

// gifenc ships separate CJS + ESM builds and has no default export. Depending on
// whether the bundler inlines the ESM build or Node interops the CJS one, the
// functions live either on the namespace or under its `.default`.
const gifencModule: any = (gifencNs as any)?.default ?? gifencNs;
const GIFEncoder = gifencModule.GIFEncoder as typeof gifencNs.GIFEncoder;
const quantize = gifencModule.quantize as typeof gifencNs.quantize;
const applyPalette = gifencModule.applyPalette as typeof gifencNs.applyPalette;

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
// Single-token PnL card — rendered as an animated GIF on top of the neon
// template (see pnl-template-data.ts). Dynamic fields are composited over a
// translucent "glass" panel and a pulsing neon glow animates the frame.
// ---------------------------------------------------------------------------
const TEMPLATE_W = 1024;
const TEMPLATE_H = 935;

// Panel + field geometry. FIRST-PASS values — nudge these constants to move the
// layout around without touching the drawing code below.
const PNL_LAYOUT = {
  panelW: 780,
  panelH: 600,
  panelY: 168,
  pad: 44,
  frames: 16,
  frameDelayMs: 70,
};

let _templateImg: Promise<any | null> | null = null;
function loadTemplate(): Promise<any | null> {
  if (!_templateImg) {
    _templateImg = (async () => {
      try {
        const buf = Buffer.from(PNL_TEMPLATE_JPG_BASE64, 'base64');
        return await (loadCanvas() as any).loadImage(buf);
      } catch (e) {
        console.error('pnl template load failed:', e);
        return null;
      }
    })();
  }
  return _templateImg;
}

function roundRectPath(ctx: any, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export async function renderTokenPnlCard(
  holding: PnlHolding,
  opts: { accountName?: string } = {},
): Promise<Buffer> {
  ensureFonts();
  const { createCanvas } = loadCanvas();
  const W = TEMPLATE_W;
  const H = TEMPLATE_H;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const [template, logo] = await Promise.all([loadTemplate(), loadLogo(holding.logoUrl)]);

  const up = holding.totalPnlSol >= 0;
  const accent = up ? C.green : C.red;
  const neon = '#3BFF9E';

  const PW = PNL_LAYOUT.panelW;
  const PH = PNL_LAYOUT.panelH;
  const PX = (W - PW) / 2;
  const PY = PNL_LAYOUT.panelY;
  const PAD = PNL_LAYOUT.pad;
  const frames = PNL_LAYOUT.frames;

  const gif = GIFEncoder();
  let palette: ReturnType<typeof quantize> | null = null;

  for (let f = 0; f < frames; f++) {
    // 0..1 pulse used to drive the glow on every frame.
    const wave = (Math.sin((f / frames) * Math.PI * 2) + 1) / 2;

    // 1) Background — the neon template, or a gradient fallback if it fails.
    if (template) {
      ctx.drawImage(template, 0, 0, W, H);
    } else {
      const bg = ctx.createLinearGradient(0, 0, W, H);
      bg.addColorStop(0, C.bg1);
      bg.addColorStop(1, C.bg2);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);
    }

    // 2) Glass panel with a pulsing neon halo.
    ctx.save();
    ctx.shadowColor = `rgba(59,255,158,${(0.30 + 0.35 * wave).toFixed(3)})`;
    ctx.shadowBlur = 26 + 26 * wave;
    ctx.fillStyle = 'rgba(3,14,9,0.82)';
    roundRectPath(ctx, PX, PY, PW, PH, 34);
    ctx.fill();
    ctx.restore();

    // 3) Panel border.
    ctx.save();
    ctx.strokeStyle = `rgba(59,255,158,${(0.45 + 0.4 * wave).toFixed(3)})`;
    ctx.lineWidth = 3;
    roundRectPath(ctx, PX, PY, PW, PH, 34);
    ctx.stroke();
    ctx.restore();

    // 4) Token logo (circular) or a lettered placeholder.
    const lr = 66;
    const lx = PX + PAD + lr;
    const ly = PY + PAD + lr;
    ctx.save();
    ctx.beginPath();
    ctx.arc(lx, ly, lr, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    if (logo) {
      ctx.drawImage(logo, lx - lr, ly - lr, lr * 2, lr * 2);
    } else {
      ctx.fillStyle = '#0E3A22';
      ctx.fillRect(lx - lr, ly - lr, lr * 2, lr * 2);
      ctx.fillStyle = accent;
      ctx.font = FONT(56, '700');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText((holding.symbol || '?').slice(0, 1).toUpperCase(), lx, ly + 3);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
    ctx.restore();
    ctx.strokeStyle = `rgba(59,255,158,${(0.5 + 0.3 * wave).toFixed(3)})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(lx, ly, lr, 0, Math.PI * 2);
    ctx.stroke();

    // 5) Token identity next to the logo.
    const tx = lx + lr + 28;
    const txMax = PX + PW - PAD - tx;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = C.text;
    ctx.font = FONT(40, '700');
    ctx.fillText(truncate(ctx, holding.symbol || '-', txMax), tx, ly - 6);
    ctx.fillStyle = C.muted;
    ctx.font = FONT(20, '400');
    ctx.fillText(truncate(ctx, holding.name || holding.symbol || '', txMax), tx, ly + 26);
    ctx.fillStyle = neon;
    ctx.font = FONT(19, '400');
    ctx.fillText(`Holding ${fmtAmount(holding.amount)} ${holding.symbol}`, tx, ly + 54);

    // 6) Divider.
    const divY = PY + 300;
    ctx.strokeStyle = 'rgba(134,243,136,0.20)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(PX + PAD, divY);
    ctx.lineTo(PX + PW - PAD, divY);
    ctx.stroke();

    // 7) PROFIT / LOSS label + big pulsing number.
    ctx.textAlign = 'left';
    ctx.fillStyle = accent;
    ctx.font = FONT(22, '700');
    ctx.fillText(up ? 'PROFIT' : 'LOSS', PX + PAD, divY + 54);

    const sign = holding.totalPnlSol < 0 ? '-' : '';
    const bigText = `${sign}${fmtSolShort(holding.totalPnlSol)} SOL`;
    ctx.save();
    ctx.shadowColor = accent;
    ctx.shadowBlur = 10 + 22 * wave;
    ctx.fillStyle = accent;
    ctx.font = FONT(96, '700');
    ctx.fillText(truncate(ctx, bigText, PW - PAD * 2), PX + PAD, divY + 150);
    ctx.restore();

    // 8) Stats line (ROI / multiple / entry market cap).
    const roi = holding.roiPct != null ? `${holding.roiPct >= 0 ? '+' : ''}${holding.roiPct.toFixed(1)}%` : '-';
    const mult = holding.multiple != null ? `${holding.multiple.toFixed(2)}x` : '-';
    const entryMc = holding.entryMarketCapUsd != null ? `$${fmtAmount(holding.entryMarketCapUsd)}` : '-';
    ctx.fillStyle = C.muted;
    ctx.font = FONT(20, '400');
    ctx.fillText(`ROI ${roi}   •   ${mult}   •   Called at ${entryMc}`, PX + PAD, divY + 192);

    // 9) Telegram account name footer.
    if (opts.accountName) {
      ctx.strokeStyle = 'rgba(134,243,136,0.20)';
      ctx.beginPath();
      ctx.moveTo(PX + PAD, PY + PH - 70);
      ctx.lineTo(PX + PW - PAD, PY + PH - 70);
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillStyle = C.text;
      ctx.font = FONT(24, '700');
      ctx.fillText(truncate(ctx, opts.accountName, PW - PAD * 2), PX + PW / 2, PY + PH - 30);
      ctx.textAlign = 'left';
    }

    // 10) Encode this frame into the GIF. One palette is computed from the first
    // frame and reused for the rest, which keeps encoding fast and consistent.
    const rgba = ctx.getImageData(0, 0, W, H).data;
    if (!palette) palette = quantize(rgba, 256);
    const indexed = applyPalette(rgba, palette);
    if (f === 0) gif.writeFrame(indexed, W, H, { palette, delay: PNL_LAYOUT.frameDelayMs, repeat: 0 });
    else gif.writeFrame(indexed, W, H, { palette, delay: PNL_LAYOUT.frameDelayMs });
  }

  gif.finish();
  return Buffer.from(gif.bytes());
}
