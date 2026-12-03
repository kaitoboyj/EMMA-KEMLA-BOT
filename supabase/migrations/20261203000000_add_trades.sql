-- ============================================================
-- PumpFun - trades ledger
-- Records every executed buy/sell so the bot can compute PnL
-- and render PnL cards. Apply in Supabase SQL Editor.
-- ============================================================

create table if not exists public.trades (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null,
  wallet_address text not null,
  mint text not null,
  symbol text,
  side text not null check (side in ('buy', 'sell')),
  native_amount numeric not null default 0,   -- SOL in (buy) / SOL out (sell)
  token_amount numeric not null default 0,    -- token units received (buy) / sold (sell)
  price_sol numeric,                          -- SOL per token at execution
  price_usd numeric,                          -- USD per token at execution
  tx_signature text,
  status text not null default 'confirmed',   -- pending | confirmed | failed
  error text,
  created_at timestamptz not null default now()
);

create index if not exists idx_trades_user_time on public.trades(telegram_user_id, created_at desc);
create index if not exists idx_trades_wallet_mint on public.trades(wallet_address, mint);

alter table public.trades enable row level security;

revoke all on public.trades from anon, authenticated, public;
grant all on public.trades to service_role;
