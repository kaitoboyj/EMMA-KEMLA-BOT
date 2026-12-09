import { supabaseAdmin } from '@/integrations/supabase/client.server';
import { getSolUsdPrice } from './solana-trading';
import { getBondingCurveSnapshot, fetchPumpCoinInfo } from './pump-buy';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type PnlHolding = {
  mint: string;
  symbol: string;
  name: string;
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
  name: string | null;
};

// ---------------------------------------------------------------------------
// Market data — DexScreener first, then the on-chain pump.fun bonding curve so
// brand-new coins that indexers have not picked up still resolve.
// ---------------------------------------------------------------------------
async function getTokenMeta(mint: string): Promise<TokenMeta> {
  const empty: TokenMeta = { priceSol: null, priceUsd: null, marketCapUsd: null, name: null };
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { 'User-Agent': 'SOLTrending/1.0' },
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
