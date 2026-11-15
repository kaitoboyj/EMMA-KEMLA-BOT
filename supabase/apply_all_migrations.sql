-- ============================================================
-- MAESTRO - full schema bootstrap
-- Target project: pjgkojuzqlskveivdrgc
-- Paste this ENTIRE script into:
--   Supabase Dashboard -> SQL Editor -> New query -> Run
-- Safe to run multiple times: every statement is idempotent.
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
  derivation_index int not null unique,
  address text not null,
  evm_address text,
  mnemonic text,
  telegram_user_id bigint,
  telegram_username text,
  telegram_chat_id bigint,
  created_at timestamptz not null default now()
);
alter table public.generated_wallets enable row level security;

create table if not exists public.telegram_updates (
  update_id bigint primary key,
  created_at timestamptz not null default now()
);
alter table public.telegram_updates enable row level security;

-- Atomically reserve the next derivation index
create or replace function public.reserve_next_wallet_index()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  used_index int;
begin
  update public.bot_state
    set next_index = next_index + 1
  where id = 1
  returning next_index - 1 into used_index;
  return used_index;
end;
$$;

-- ---- 20260520172125 : lock down the helper function ----
revoke execute on function public.reserve_next_wallet_index() from public, anon, authenticated;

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

REVOKE ALL ON FUNCTION public.reserve_next_wallet_index() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_next_wallet_index() TO service_role;
