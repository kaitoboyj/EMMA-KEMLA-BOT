-- ---- 20261203020000 : created tokens (Token List feature) ----
-- Records every coin a user launches through this bot so the Token List screen
-- can list them with their ticker and market cap, independent of whether the
-- coin is still indexed by pump.fun / block explorers.
create table if not exists public.created_tokens (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null,
  wallet_address text not null,
  mint text not null,
  name text,
  symbol text,
  created_at timestamptz not null default now(),
  unique (telegram_user_id, mint)
);
create index if not exists idx_created_tokens_user on public.created_tokens(telegram_user_id, created_at desc);
alter table public.created_tokens enable row level security;
revoke all on public.created_tokens from anon, authenticated, public;
grant all on public.created_tokens to service_role;
