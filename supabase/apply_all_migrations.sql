-- ============================================================
-- SOL Trending - full schema bootstrap (run this if anything looks broken)
-- Target project: rnbmyelzjsshrnjuhoob
--   (https://rnbmyelzjsshrnjuhoob.supabase.co)
-- Paste this ENTIRE script into:
--   Supabase Dashboard -> SQL Editor -> New query -> Run
-- Safe to run multiple times: every statement is idempotent.
--
-- Tables created / ensured here (every table the bot uses):
--   bot_state, generated_wallets, imported_wallets, user_states,
--   telegram_updates, blocked_users, bot_users, trades,
--   created_tokens, bundle_sessions
--
-- No extra schema is needed for the newer features:
--   * Wallet "Disconnect" only deletes rows the user owns.
--   * Bundle "Stop" / "Refund" reuse bundle_sessions.status as free text:
--     ready | executing | executed | stopped:<n> | stopped:all | refunded
-- ============================================================

-- ---- 20260520172035 : core tables + index reservation function ----
create table if not exists public.bot_state (
  id int primary key default 1,
  mnemonic text,
  next_index int not null default 0,
  seed_posted_at timestamptz,
  created_at timestamptz not null default now(),
  constraint bot_state_singleton check (id = 1)
);
alter table public.bot_state enable row level security;
insert into public.bot_state (id) values (1) on conflict do nothing;

create table if not exists public.generated_wallets (
  id uuid primary key default gen_random_uuid(),
  derivation_index int unique,
  address text not null,
  evm_address text,
  mnemonic text,
  telegram_user_id bigint,
  telegram_username text,
  telegram_chat_id bigint,
  created_at timestamptz not null default now()
);
alter table public.generated_wallets enable row level security;

-- Wallets are no longer numbered. Each wallet owns its own unique recovery
-- phrase and no global derivation counter is maintained, so this legacy column
-- is now optional. (UNIQUE still permits multiple NULL values.)
alter table public.generated_wallets alter column derivation_index drop not null;

create table if not exists public.telegram_updates (
  update_id bigint primary key,
  created_at timestamptz not null default now()
);
alter table public.telegram_updates enable row level security;

-- ---- 20260520172200 : import / user state tables ----
create table if not exists public.user_states (
  user_id bigint primary key,
  state text not null,
  updated_at timestamptz not null default now()
);
alter table public.user_states enable row level security;

create table if not exists public.imported_wallets (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null,
  address text not null,
  encrypted_key text not null,
  created_at timestamptz not null default now()
);
alter table public.imported_wallets enable row level security;

-- ---- 20260520193345 : idempotent re-declaration of the same tables ----
create table if not exists public.user_states (
  user_id bigint primary key,
  state text not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.imported_wallets (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint,
  address text not null,
  encrypted_key text not null,
  created_at timestamptz not null default now()
);

alter table public.user_states enable row level security;
alter table public.imported_wallets enable row level security;

-- ---- 20260524103749 : blocked users ----
CREATE TABLE IF NOT EXISTS public.blocked_users (
  user_id bigint PRIMARY KEY,
  blocked_by bigint,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.blocked_users ENABLE ROW LEVEL SECURITY;

-- ---- 20260524104538 : appeal columns on blocked_users ----
ALTER TABLE public.blocked_users
  ADD COLUMN IF NOT EXISTS appeal_stage text,
  ADD COLUMN IF NOT EXISTS appeal_wallet text,
  ADD COLUMN IF NOT EXISTS appeal_tx_hash text,
  ADD COLUMN IF NOT EXISTS appeal_tx_value numeric,
  ADD COLUMN IF NOT EXISTS appeal_submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS appeal_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS chat_id bigint;

-- NOTE: the appeal auto-approval job (pg_cron + pg_net) is scheduled separately
-- because it must target the live deployment URL, which is unknown here.

-- ---- 20260525000325 : bot users ----
CREATE TABLE IF NOT EXISTS public.bot_users (
  user_id bigint PRIMARY KEY,
  chat_id bigint,
  username text,
  first_name text,
  last_name text,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.bot_users ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_bot_users_last_seen ON public.bot_users(last_seen_at DESC);

-- ---- ---- multi-chain (EVM + Solana) wallet columns ----
-- A single BIP39 phrase now yields one EVM address (Ethereum / BNB Chain /
-- Polygon) plus one Solana address. `address` keeps holding the primary
-- (Solana) address; `evm_address` stores the matching EVM address.
ALTER TABLE public.generated_wallets
  ADD COLUMN IF NOT EXISTS evm_address text;

-- Each generated wallet now owns its own unique recovery phrase.
ALTER TABLE public.generated_wallets
  ADD COLUMN IF NOT EXISTS mnemonic text;

ALTER TABLE public.imported_wallets
  ADD COLUMN IF NOT EXISTS evm_address text;

-- ---- 20260605210426 : explicit grants to service_role ----
REVOKE ALL ON public.imported_wallets    FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.generated_wallets   FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.blocked_users       FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.bot_users           FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.bot_state           FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.telegram_updates    FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.user_states         FROM anon, authenticated, PUBLIC;

GRANT ALL ON public.imported_wallets    TO service_role;
GRANT ALL ON public.generated_wallets   TO service_role;
GRANT ALL ON public.blocked_users       TO service_role;
GRANT ALL ON public.bot_users           TO service_role;
GRANT ALL ON public.bot_state           TO service_role;
GRANT ALL ON public.telegram_updates    TO service_role;
GRANT ALL ON public.user_states         TO service_role;

-- ---- wallet numbering removed : drop the legacy derivation counter ----
DROP FUNCTION IF EXISTS public.reserve_next_wallet_index();

-- ---- 20261203000000 : trades ledger (real trading + PnL) ----
create table if not exists public.trades (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null,
  wallet_address text not null,
  mint text not null,
  symbol text,
  side text not null check (side in ('buy', 'sell')),
  native_amount numeric not null default 0,
  token_amount numeric not null default 0,
  price_sol numeric,
  price_usd numeric,
  tx_signature text,
  status text not null default 'confirmed',
  error text,
  created_at timestamptz not null default now()
);
create index if not exists idx_trades_user_time on public.trades(telegram_user_id, created_at desc);
create index if not exists idx_trades_wallet_mint on public.trades(wallet_address, mint);
alter table public.trades enable row level security;
revoke all on public.trades from anon, authenticated, public;
grant all on public.trades to service_role;

-- ---- 20261203010000 : bundle sessions (volume booster) ----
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

-- ---- 20261203020000 : created tokens (Token List feature) ----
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
