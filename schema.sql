-- ============================================================================
-- schema.sql — Pontmore custodial escrow (PIP-01 conformant)
--
-- Run this in the Supabase SQL editor. It creates the escrow_instances table,
-- indexes, and the atomic transition_escrow_state RPC used by the service.
--
-- Dispute fields and operator-layer columns are included for the operator UI
-- (PIP-03 dispute classes / resolution modes). These are operator-layer
-- overlays, not canonical public protocol state.
--
-- SAFETY: This script is idempotent and additive. Legacy data normalization is
-- targeted with explicit WHERE clauses so it only rewrites rows that need it.
-- Destructive DDL (DROP INDEX/CONSTRAINT/TRIGGER) only replaces objects that
-- this script immediately recreates, and the whole script runs in a single
-- transaction so a failure cannot leave a half-applied swap behind.
-- ============================================================================

begin;

create table if not exists public.escrow_instances (
    escrow_id                  uuid        primary key default gen_random_uuid(),
    state                      text        not null default 'created',
    funding_model              text        not null default '2_of_2',
    funding_threshold          integer     check (funding_threshold is null or funding_threshold >= 1),
    participant_count          integer     check (participant_count is null or participant_count >= 1),
    funding_deadline           timestamptz not null default (now() + interval '24 hours'),
    creator_pubkey             text        not null,
    counterparty_pubkey        text,
    amount_sats                integer     not null check (amount_sats > 0),
    platform_fee_sats          integer     not null default 0 check (platform_fee_sats >= 0),
    description                text        not null default '',
    refund_ln_address          text,
    payout_ln_address          text,
    application_pubkey          text check (application_pubkey is null or application_pubkey ~ '^[0-9a-f]{64}$'),
    idempotency_key            text        unique,
    invitation_token           text        unique,
    invitation_pubkey          text,
    invitation_redeemed_at     timestamptz,
    blink_payment_hash         text,
    blink_payment_request      text,
    release_decision_type      text,
    release_decision_payload   jsonb,
    payout_successful          boolean     not null default false,
    payout_claimed_at          timestamptz,
    -- operator-layer dispute columns (PIP-03)
    dispute_class              text,
    dispute_opened_by          text,
    dispute_opened_at          timestamptz,
    dispute_summary            text,
    dispute_resolution_mode    text,
    dispute_resolution_note    text,
    dispute_resolved_at        timestamptz,
    created_at                 timestamptz not null default now(),
    updated_at                 timestamptz not null default now()
);

alter table public.escrow_instances add column if not exists funding_deadline timestamptz;
alter table public.escrow_instances add column if not exists invitation_pubkey text;
alter table public.escrow_instances add column if not exists invitation_redeemed_at timestamptz;
alter table public.escrow_instances alter column invitation_token drop not null;

alter table public.escrow_instances drop constraint if exists escrow_instances_idempotency_key_key;
create unique index if not exists idx_escrow_creator_idempotency
    on public.escrow_instances (creator_pubkey, idempotency_key)
    where idempotency_key is not null;

-- Allow idempotency key reuse after the original escrow is terminal.
drop index if exists idx_escrow_creator_idempotency;
create unique index idx_escrow_creator_idempotency
    on public.escrow_instances (creator_pubkey, idempotency_key)
    where idempotency_key is not null
      and state not in ('released', 'refunded', 'canceled');

alter table public.escrow_instances alter column state set default 'created';
alter table public.escrow_instances add column if not exists payout_claimed_at timestamptz;
alter table public.escrow_instances add column if not exists application_pubkey text;
-- Normalize only legacy uppercase states; already-canonical rows are untouched.
update public.escrow_instances set state = case state
    when 'CREATED' then 'created'
    when 'PENDING_FUNDING' then 'created'
    when 'FUNDED' then 'active'
    when 'DISPUTED' then 'disputed'
    when 'SETTLED' then 'released'
    when 'CANCELLED' then 'canceled'
    else state
end
 where state in ('CREATED', 'PENDING_FUNDING', 'FUNDED', 'DISPUTED', 'SETTLED', 'CANCELLED');
update public.escrow_instances set funding_model = 'm_of_n' where funding_model = 'n_of_m';
-- Migrate legacy funding models to the two-party 1_of_2 / 2_of_2 set (PIP-01).
-- Scoped to legacy values so canonical rows are never rewritten.
update public.escrow_instances
   set participant_count = 2,
       funding_model = case funding_model
           when 'two_party'      then '2_of_2'
           when 'single_funder'  then '1_of_2'
           when 'm_of_n'         then case when funding_threshold >= 2 then '2_of_2' else '1_of_2' end
           else funding_model
       end
 where funding_model in ('two_party', 'single_funder', 'm_of_n');
update public.escrow_instances
   set funding_threshold = case funding_model when '2_of_2' then 2 else 1 end
 where funding_threshold is null or funding_threshold not in (1, 2);
alter table public.escrow_instances drop constraint if exists escrow_instances_funding_model_check;
-- Add as NOT VALID first so the existing table is not fully locked while the
-- constraint is introduced, then validate in the same transaction.
alter table public.escrow_instances
    add constraint escrow_instances_funding_model_check
    check (funding_model in ('1_of_2', '2_of_2')) not valid;
alter table public.escrow_instances
    validate constraint escrow_instances_funding_model_check;
update public.escrow_instances
set funding_deadline = coalesce(funding_deadline, created_at + interval '24 hours');
alter table public.escrow_instances alter column funding_deadline set not null;

create table if not exists public.escrow_enrollments (
    enrollment_id          uuid        primary key default gen_random_uuid(),
    escrow_id              uuid        not null references public.escrow_instances(escrow_id) on delete cascade,
    token_hash             text        not null unique,
    enrollment_token       text        not null,
    participant_pubkey     text,
    redeemed_at            timestamptz,
    created_at             timestamptz not null default now(),
    unique (escrow_id, participant_pubkey)
);
alter table public.escrow_enrollments add column if not exists enrollment_token text;
alter table public.escrow_enrollments alter column participant_pubkey drop not null;

create table if not exists public.escrow_decision_nonces (
    escrow_id              uuid        not null references public.escrow_instances(escrow_id) on delete cascade,
    nonce                  text        not null,
    created_at             timestamptz not null default now(),
    primary key (escrow_id, nonce)
);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at := now();
    return new;
end;
$$;

-- ============================================================================
-- escrow_funders: per-funder contributions for the two-party funding models
-- (1_of_2 / 2_of_2). Each funder row tracks an individual BOLT11 invoice and
-- payment status.
-- ============================================================================
create table if not exists public.escrow_funders (
    funder_id              uuid        primary key default gen_random_uuid(),
    escrow_id              uuid        not null references public.escrow_instances(escrow_id) on delete cascade,
    funder_pubkey          text        not null,
    funder_role            text        not null default 'participant',
    amount_sats            integer     not null check (amount_sats > 0),
    platform_fee_sats      integer     not null default 0 check (platform_fee_sats >= 0),
    blink_payment_hash     text,
    blink_payment_request  text,
    funded                 boolean     not null default false,
    funded_at              timestamptz,
    refund_ln_address      text,
    payout_ln_address      text,
    created_at             timestamptz not null default now(),
    updated_at             timestamptz not null default now(),
    unique (escrow_id, funder_pubkey)
);

create index if not exists idx_funders_escrow  on public.escrow_funders (escrow_id);
create index if not exists idx_funders_pubkey  on public.escrow_funders (funder_pubkey);
create index if not exists idx_funders_funded  on public.escrow_funders (escrow_id) where funded = true;

drop trigger if exists trg_funders_updated_at on public.escrow_funders;
create trigger trg_funders_updated_at
    before update on public.escrow_funders
    for each row
    execute function public.set_updated_at();

-- Indexes for common query patterns
create index if not exists idx_escrow_state           on public.escrow_instances (state);
create index if not exists idx_escrow_creator         on public.escrow_instances (creator_pubkey);
create index if not exists idx_escrow_counterparty    on public.escrow_instances (counterparty_pubkey);
create index if not exists idx_escrow_dispute_class   on public.escrow_instances (dispute_class) where dispute_class is not null;

-- ============================================================================
-- Atomic state transition RPC
-- ============================================================================
-- Atomically transitions an escrow from p_expected_state to p_new_state.
-- Applies extra column updates passed in p_extra (jsonb) when provided.
-- Returns the updated row, or an empty set on state mismatch (caller
-- interprets empty as a StateConflictError).
-- ============================================================================

create or replace function public.transition_escrow_state(
    p_escrow_id       uuid,
    p_expected_state  text,
    p_new_state       text,
    p_extra           jsonb default '{}'::jsonb
) returns setof public.escrow_instances
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    allowed_transitions text[][] := array[
        array['created',          'created'],
        array['created',          'partially_funded'],
        array['created',          'active'],
        array['created',          'canceled'],
        array['partially_funded', 'partially_funded'],
        array['partially_funded', 'active'],
        array['partially_funded', 'canceled'],
        array['active',           'release_pending'],
        array['active',           'released'],
        array['active',           'refunded'],
        array['active',           'disputed'],
        array['release_pending',  'released'],
        array['release_pending',  'refunded'],
        array['release_pending',  'disputed'],
        array['disputed',         'released'],
        array['disputed',         'refunded']
    ];
    is_valid boolean := false;
    now_ts timestamptz := now();
begin
    for i in 1..array_length(allowed_transitions, 1) loop
        if allowed_transitions[i][1] = p_expected_state
           and allowed_transitions[i][2] = p_new_state then
            is_valid := true;
            exit;
        end if;
    end loop;

    if not is_valid then
        raise exception 'Invalid state transition: % → %', p_expected_state, p_new_state;
    end if;

    return query
    update public.escrow_instances
       set state                   = p_new_state,
            updated_at              = now_ts,
            -- conditionally set dispute timestamps
            dispute_opened_at       = case when p_new_state = 'disputed' then now_ts else dispute_opened_at end,
            dispute_resolved_at     = case when p_expected_state = 'disputed' and p_new_state in ('released', 'refunded') then now_ts else dispute_resolved_at end,
            -- apply p_extra columns (coalesce prefers explicit value, falls back to existing)
            blink_payment_hash      = coalesce((p_extra->>'blink_payment_hash')::text,       blink_payment_hash),
            blink_payment_request   = coalesce((p_extra->>'blink_payment_request')::text,    blink_payment_request),
            dispute_class           = coalesce((p_extra->>'dispute_class')::text,            dispute_class),
            dispute_opened_by       = coalesce((p_extra->>'dispute_opened_by')::text,        dispute_opened_by),
            dispute_summary         = coalesce((p_extra->>'dispute_summary')::text,          dispute_summary),
            dispute_resolution_mode = coalesce((p_extra->>'dispute_resolution_mode')::text,  dispute_resolution_mode),
            dispute_resolution_note = coalesce((p_extra->>'dispute_resolution_note')::text,  dispute_resolution_note),
            funding_threshold       = coalesce((p_extra->>'funding_threshold')::int,         funding_threshold),
            participant_count       = coalesce((p_extra->>'participant_count')::int,         participant_count)
    where escrow_id = p_escrow_id
      and state     = p_expected_state
    returning *;
end;
$$;

create or replace function public.claim_payout_attempt(
    p_escrow_id uuid,
    p_lease_seconds integer default 600
) returns setof public.escrow_instances
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    now_ts timestamptz := now();
    lease_cutoff timestamptz := now_ts - make_interval(secs => greatest(p_lease_seconds, 1));
begin
    return query
    update public.escrow_instances
       set payout_claimed_at = now_ts,
           updated_at = now_ts
     where escrow_id = p_escrow_id
       and payout_successful = false
       and (payout_claimed_at is null or payout_claimed_at < lease_cutoff)
    returning *;
end;
$$;

revoke all on function public.claim_payout_attempt(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_payout_attempt(uuid, integer) to service_role;

revoke all on function public.transition_escrow_state(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.transition_escrow_state(uuid, text, text, jsonb) to service_role;

-- ============================================================================
-- escrow_payouts: idempotent payout ledger
--
-- One row per (escrow, purpose, recipient). Operator-driven payouts (dispute
-- resolution, cancellation, recovery retries) claim a row before sending. A
-- row is only re-claimable while it is not 'sent' and its lease has expired, so
-- a crash or duplicate request cannot pay the same recipient twice.
-- ============================================================================

create table if not exists public.escrow_payouts (
    payout_id         uuid        primary key default gen_random_uuid(),
    escrow_id         uuid        not null references public.escrow_instances(escrow_id) on delete cascade,
    purpose           text        not null,
    recipient_pubkey  text        not null,
    amount_sats       integer     not null check (amount_sats > 0),
    ln_address        text,
    status            text        not null default 'pending' check (status in ('pending', 'sent', 'failed')),
    attempt_count     integer     not null default 0,
    last_error        text,
    claimed_at        timestamptz,
    sent_at           timestamptz,
    created_at        timestamptz not null default now(),
    updated_at        timestamptz not null default now(),
    unique (escrow_id, purpose, recipient_pubkey)
);

create index if not exists idx_payouts_escrow on public.escrow_payouts (escrow_id);
create index if not exists idx_payouts_unpaid on public.escrow_payouts (status)
    where status in ('pending', 'failed');

drop trigger if exists trg_payouts_updated_at on public.escrow_payouts;
create trigger trg_payouts_updated_at
    before update on public.escrow_payouts
    for each row
    execute function public.set_updated_at();

-- Atomically insert-or-lease a payout row. Returns the leased row, or no rows
-- when the payout is already sent or another caller holds an active lease.
create or replace function public.claim_payout(
    p_escrow_id        uuid,
    p_purpose          text,
    p_recipient_pubkey text,
    p_amount_sats      integer,
    p_ln_address       text,
    p_lease_seconds    integer default 600
) returns setof public.escrow_payouts
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    now_ts timestamptz := now();
    lease_cutoff timestamptz := now_ts - make_interval(secs => greatest(p_lease_seconds, 1));
begin
    insert into public.escrow_payouts (
        escrow_id, purpose, recipient_pubkey, amount_sats, ln_address, status
    ) values (
        p_escrow_id, p_purpose, p_recipient_pubkey, p_amount_sats, p_ln_address, 'pending'
    )
    on conflict (escrow_id, purpose, recipient_pubkey) do update
       set ln_address  = coalesce(excluded.ln_address, escrow_payouts.ln_address),
           amount_sats = excluded.amount_sats,
           updated_at  = now_ts
     where escrow_payouts.status <> 'sent';

    return query
    update public.escrow_payouts
       set claimed_at    = now_ts,
           attempt_count = attempt_count + 1,
           updated_at    = now_ts
     where escrow_id = p_escrow_id
       and purpose = p_purpose
       and recipient_pubkey = p_recipient_pubkey
       and status <> 'sent'
       and (claimed_at is null or claimed_at < lease_cutoff)
    returning *;
end;
$$;

revoke all on function public.claim_payout(uuid, text, text, integer, text, integer) from public, anon, authenticated;
grant execute on function public.claim_payout(uuid, text, text, integer, text, integer) to service_role;

-- ============================================================================
-- updated_at auto-maintenance trigger
-- ============================================================================

drop trigger if exists trg_escrow_updated_at on public.escrow_instances;
create trigger trg_escrow_updated_at
    before update on public.escrow_instances
    for each row
    execute function public.set_updated_at();

-- ============================================================================
-- PIP-02: Coordination event chains
--
-- Stores validated coordination roots (kind 7300) and append-only actions
-- (kind 7301). The chain tip is tracked per root for linear progression.
-- Fork detection is performed at insertion time: two actions referencing
-- the same predecessor freeze the coordination.
-- ============================================================================

create table if not exists public.coordination_roots (
    coordination_id      text        primary key,  -- Nostr event id of the root
    event_pubkey         text        not null,
    created_at           timestamptz not null,
    profile              text        not null,
    content              jsonb       not null,
    raw_event            jsonb       not null,
    escrow_descriptor_id text        not null,   -- e tag: exact descriptor event id
    escrow_descriptor_addr text      not null,   -- a tag: 30361:pubkey:d-tag
    state                text        not null default 'proposed',
    chain_tip            text,                     -- event id of the latest action
    forked               boolean     not null default false,
    stored_at            timestamptz not null default now()
);

create index if not exists idx_coord_roots_pubkey on public.coordination_roots (event_pubkey);

create table if not exists public.coordination_actions (
    action_id            text        primary key,  -- Nostr event id of the action
    coordination_id      text        not null references public.coordination_roots(coordination_id) on delete cascade,
    event_pubkey         text        not null,
    created_at           timestamptz not null,
    action_type          text        not null,
    prev_id              text        not null,     -- predecessor event id
    content              jsonb       not null,
    data                 jsonb,
    raw_event            jsonb       not null,
    stored_at            timestamptz not null default now()
);

create index if not exists idx_coord_actions_root    on public.coordination_actions (coordination_id);
create index if not exists idx_coord_actions_prev     on public.coordination_actions (prev_id);
create index if not exists idx_coord_actions_type     on public.coordination_actions (action_type);

-- Fork handling: PIP-02 requires retaining BOTH sibling actions as evidence
-- of a fork, freezing further economic action, and never selecting a branch
-- by arrival order. Two actions therefore MUST be allowed to share a
-- predecessor. A unique index on (coordination_id, prev_id) would reject the
-- sibling and discard the evidence, so it is dropped and intentionally not
-- recreated. The trigger below marks the root forked when a sibling is
-- stored; the application also marks the root forked when its compare-and-set
-- tip update loses a concurrent race.
drop index if exists public.idx_coord_actions_prev_unique;

-- Fork detection: if two actions share the same prev_id for one root,
-- the coordination is forked. This trigger marks the root as forked.
create or replace function public.detect_coordination_fork()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    sibling_count integer;
begin
    select count(*) into sibling_count
      from public.coordination_actions
     where coordination_id = new.coordination_id
       and prev_id = new.prev_id
       and action_id <> new.action_id;

    if sibling_count > 0 then
        update public.coordination_roots
           set forked = true, state = 'forked'
         where coordination_id = new.coordination_id;
    end if;
    return new;
end;
$$;

drop trigger if exists trg_coord_action_fork on public.coordination_actions;
create trigger trg_coord_action_fork
    after insert on public.coordination_actions
    for each row
    execute function public.detect_coordination_fork();

revoke all on function public.detect_coordination_fork() from public, anon, authenticated;
grant execute on function public.detect_coordination_fork() to service_role;

-- ============================================================================
-- Atomic coordination action append
--
-- Inserts a validated action and advances the chain tip in ONE transaction,
-- locking the root row. This closes the window where an action could be
-- stored while the tip still points at its predecessor (which would strand
-- the coordination and misclassify the next valid continuation as a fork).
-- Returns a JSON status:
--   ok        — action appended and tip advanced
--   fork      — sibling action retained as evidence; root frozen
--   forked    — coordination was already forked; action not stored
--   duplicate — action_id already stored (replay)
--   not_found — coordination root does not exist
-- ============================================================================

create or replace function public.append_coordination_action(
    p_coordination_id text,
    p_action_id       text,
    p_event_pubkey    text,
    p_created_at      timestamptz,
    p_action_type     text,
    p_prev_id         text,
    p_content         jsonb,
    p_data            jsonb,
    p_raw_event       jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    root_row public.coordination_roots%rowtype;
begin
    select * into root_row
      from public.coordination_roots
     where coordination_id = p_coordination_id
     for update;

    if not found then
        return jsonb_build_object('status', 'not_found');
    end if;

    if root_row.forked then
        return jsonb_build_object('status', 'forked');
    end if;

    begin
        insert into public.coordination_actions (
            action_id, coordination_id, event_pubkey, created_at,
            action_type, prev_id, content, data, raw_event
        ) values (
            p_action_id, p_coordination_id, p_event_pubkey, p_created_at,
            p_action_type, p_prev_id, p_content, p_data, p_raw_event
        );
    exception when unique_violation then
        return jsonb_build_object('status', 'duplicate');
    end;

    -- The after-insert fork trigger may have marked this coordination forked
    -- if a sibling action already shares this predecessor. Re-read the locked
    -- row so we never advance the tip on a forked coordination.
    select * into root_row
      from public.coordination_roots
     where coordination_id = p_coordination_id;

    if root_row.forked then
        return jsonb_build_object('status', 'fork');
    end if;

    if p_prev_id = coalesce(root_row.chain_tip, p_coordination_id) then
        update public.coordination_roots
           set chain_tip = p_action_id
         where coordination_id = p_coordination_id;
        return jsonb_build_object('status', 'ok', 'chain_tip', p_action_id);
    end if;

    -- Sibling that the trigger did not catch (defensive): retain it as
    -- evidence and freeze. Never select a branch by arrival order.
    update public.coordination_roots
       set forked = true, state = 'forked'
     where coordination_id = p_coordination_id;
    return jsonb_build_object('status', 'fork');
end;
$$;

revoke all on function public.append_coordination_action(text, text, text, timestamptz, text, text, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.append_coordination_action(text, text, text, timestamptz, text, text, jsonb, jsonb, jsonb) to service_role;

-- ============================================================================
-- pontmore/escrow-http@1 private overlay
-- Quotes, custody state, and NIP-98 replay ids. These tables are not public
-- protocol state and MUST NOT be exposed through status or descriptor routes.
-- ============================================================================

create table if not exists public.escrow_quotes (
    digest          text        primary key,
    envelope_bytes  text        not null,
    quote           jsonb       not null,
    pubkey          text        not null,
    signature       text        not null,
    expires_at      bigint      not null,
    stored_at       timestamptz not null default now()
);

create table if not exists public.coordination_custody (
    coordination_id      text        primary key references public.coordination_roots(coordination_id) on delete cascade,
    quote_digest         text,
    funding_capability   text,
    payout_capability    text,
    invoice              text,
    payment_hash         text,
    invoice_expires_at   bigint,
    funded               boolean     not null default false,
    payout_target        jsonb,
    refund_target        jsonb,
    settlement_status    text,
    refund_status        text,
    updated_at           timestamptz not null default now()
);

create table if not exists public.nip98_replay (
    event_id    text        primary key,
    expires_at  bigint      not null
);

commit;
