-- ============================================================
-- Fix the generated_wallets schema so wallet generation works
-- ============================================================
-- The original table (migration 20260520172035) required a non-null, UNIQUE
-- `derivation_index`, because wallets used to be derived from one shared
-- master seed phrase.
--
-- Wallet generation was later changed so that every wallet owns its own
-- unique BIP39 recovery phrase (stored in `mnemonic`), with no shared seed and
-- no sequential index. Because `derivation_index` is no longer supplied, the
-- NOT NULL constraint made every insert fail with:
--   null value in column "derivation_index" violates not-null constraint
-- and the `mnemonic` column did not exist on the table at all.
--
-- This migration is idempotent and safe to run repeatedly.

alter table public.generated_wallets alter column derivation_index drop not null;
alter table public.generated_wallets add column if not exists mnemonic text;
alter table public.generated_wallets add column if not exists evm_address text;
