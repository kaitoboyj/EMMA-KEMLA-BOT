-- ---- 20261203010000 : bundle sessions (volume booster) ----
-- A bundle is a set of wallets derived from a single BIP39 phrase that the bot
-- uses to mass-buy and mass-sell a token. One session is kept per Telegram user
-- so a returning user can reuse existing bundle wallets instead of generating
-- a fresh set.
create table if not exists public.bundle_sessions (
  telegram_user_id bigint primary key,
  mnemonic text not null,
  wallet_count int not null,
  tier_id text,
  min_sol numeric not null default 0,
  target_sol numeric,
  token_mint text,
  addresses jsonb not null default '[]'::jsonb,
  status text not null default 'ready',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.bundle_sessions enable row level security;
revoke all on public.bundle_sessions from anon, authenticated, public;
grant all on public.bundle_sessions to service_role;
