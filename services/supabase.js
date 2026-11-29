'use strict';

/**
 * services/supabase.js
 *
 * Persistence layer for PIP-01 escrow instances. Participants are identified by
 * Nostr pubkeys (hex), not platform account IDs.
 *
 * The SQL schema and atomic RPCs are documented in schema.sql next to this file.
 */

const { createClient } = require('@supabase/supabase-js');
const { config } = require('../config/env');
const {
  validateDisputeClass,
  validateSummary,
  validateNote,
  resolveOutcome,
} = require('../lib/dispute');

// ─────────────────────────────────────────────────────────────────────────────
// Client (singleton, lazily created so config can load without a backend)
// ─────────────────────────────────────────────────────────────────────────────

let _supabase = null;

function supabase() {
  if (_supabase) return _supabase;
  if (!config.SUPABASE_PROJECT_URL || !config.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('[supabase] Backend not configured: SUPABASE_PROJECT_URL / SUPABASE_SERVICE_ROLE_KEY are blank');
  }
  _supabase = createClient(config.SUPABASE_PROJECT_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return _supabase;
}

// ─────────────────────────────────────────────────────────────────────────────
// Custom error types
// ─────────────────────────────────────────────────────────────────────────────

class StateConflictError extends Error {
  constructor(escrowId, expectedState) {
    super(`Escrow ${escrowId} was not in state "${expectedState}" — possible concurrent modification.`);
    this.name = 'StateConflictError';
    this.escrowId = escrowId;
    this.expectedState = expectedState;
  }
}

class NotFoundError extends Error {
  constructor(resource, id) {
    super(`${resource} not found: ${id}`);
    this.name = 'NotFoundError';
    this.resource = resource;
    this.id = id;
  }
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Valid state machine transitions (PIP-02 aligned)
// ─────────────────────────────────────────────────────────────────────────────

const VALID_TRANSITIONS = Object.freeze({
  created:          ['created', 'partially_funded', 'active', 'canceled'],
  partially_funded: ['partially_funded', 'active', 'canceled'],
  active:           ['release_pending', 'released', 'refunded', 'disputed'],
  release_pending:  ['released', 'refunded', 'disputed'],
  disputed:         ['released', 'refunded'],
  released:         [],
  refunded:         [],
  canceled:         [],
});

// ─────────────────────────────────────────────────────────────────────────────
// Escrow instance helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create a new escrow instance in state created.
 * `creator_pubkey` is the authenticated Nostr pubkey of the participant who
 * called `create`. Funding is two-party: fundingThreshold (1 or 2) and
 * participantCount (always 2) are stored alongside the funding model.
 */
async function createEscrowInstance({
  creatorPubkey,
  amountSats,
  platformFeeSats,
  description,
  fundingModel,
  fundingThreshold,
  participantCount,
  refundLnAddress,
  applicationPubkey,
  idempotencyKey,
}) {
  const db = supabase();

  // Idempotency: return a matching non-terminal escrow. Terminal escrows
  // and escrows past their funding deadline do not block reuse of the key.
  if (idempotencyKey) {
    const { data: existing } = await db
      .from('escrow_instances')
      .select('*')
      .eq('idempotency_key', idempotencyKey)
      .eq('creator_pubkey', creatorPubkey)
      .not('state', 'in', '(released,refunded,canceled)')
      .gt('funding_deadline', new Date().toISOString())
      .maybeSingle();
    if (existing) return { ...existing, _idempotent: true };
  }

  const { data, error } = await db
    .from('escrow_instances')
    .insert({
      creator_pubkey:    creatorPubkey,
      amount_sats:       amountSats,
      platform_fee_sats: platformFeeSats,
      description:       description ?? '',
      funding_model:     fundingModel,
      funding_threshold: fundingThreshold ?? null,
      participant_count: participantCount ?? null,
      refund_ln_address: refundLnAddress ?? null,
      application_pubkey: applicationPubkey ?? null,
      idempotency_key:   idempotencyKey ?? null,
      funding_deadline:  new Date(Date.now() + config.FUNDING_TIMEOUT_SECONDS * 1000).toISOString(),
      state:             'created',
    })
    .select()
    .single();

  if (error?.code === '23505' && idempotencyKey) {
    const { data: existing, error: fetchError } = await db.from('escrow_instances')
      .select('*')
      .eq('creator_pubkey', creatorPubkey)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    if (fetchError || !existing) {
      throw new Error(`[supabase] createEscrowInstance recovery failed: ${fetchError?.message || 'row unavailable'}`);
    }
    return { ...existing, _idempotent: true };
  }
  if (error) throw new Error(`[supabase] createEscrowInstance failed: ${error.message}`);
  return data;
}

async function createEnrollment(escrowId) {
  const token = crypto.randomUUID().replace(/-/g, '');
  const tokenHash = require('crypto').createHash('sha256').update(token).digest('hex');
  const { error } = await supabase().from('escrow_enrollments').insert({
    escrow_id: escrowId,
    token_hash: tokenHash,
    enrollment_token: token,
    participant_pubkey: null,
  });
  if (error) throw new Error(`[supabase] createEnrollment failed: ${error.message}`);
  return token;
}

async function listEnrollments(escrowId) {
  const { data, error } = await supabase().from('escrow_enrollments')
    .select('participant_pubkey,enrollment_token,redeemed_at').eq('escrow_id', escrowId);
  if (error) throw new Error(`[supabase] listEnrollments failed: ${error.message}`);
  return data ?? [];
}

async function claimEnrollment(token, participantPubkey) {
  const cleanToken = token.trim();
  const tokenHash = require('crypto').createHash('sha256').update(cleanToken).digest('hex');
  const db = supabase();
  const { data: enrollment, error: fetchError } = await db
    .from('escrow_enrollments')
    .select()
    .eq('token_hash', tokenHash)
    .is('redeemed_at', null)
    .maybeSingle();
  if (fetchError) throw new Error(`[supabase] claimEnrollment lookup failed: ${fetchError.message}`);
  if (!enrollment || (enrollment.participant_pubkey && enrollment.participant_pubkey !== participantPubkey)) {
    throw new ValidationError('invalid, already-used, or signer-mismatched enrollment token');
  }

  const wasPrebound = Boolean(enrollment.participant_pubkey);
  const redeemedAt = new Date().toISOString();
  let update = db.from('escrow_enrollments')
    .update({ participant_pubkey: participantPubkey, redeemed_at: redeemedAt })
    .eq('token_hash', tokenHash)
    .is('redeemed_at', null);
  update = wasPrebound
    ? update.eq('participant_pubkey', participantPubkey)
    : update.is('participant_pubkey', null);
  const { data, error } = await update.select().maybeSingle();
  if (error) throw new Error(`[supabase] claimEnrollment failed: ${error.message}`);
  if (!data) throw new ValidationError('invalid or already-used enrollment token');

  return { escrowId: data.escrow_id, tokenHash, participantPubkey, redeemedAt, wasPrebound };
}

async function releaseEnrollmentClaim({ tokenHash, participantPubkey, redeemedAt, wasPrebound }) {
  const updates = wasPrebound
    ? { redeemed_at: null }
    : { participant_pubkey: null, redeemed_at: null };
  const { error } = await supabase().from('escrow_enrollments')
    .update(updates)
    .eq('token_hash', tokenHash)
    .eq('participant_pubkey', participantPubkey)
    .eq('redeemed_at', redeemedAt);
  if (error) throw new Error(`[supabase] releaseEnrollmentClaim failed: ${error.message}`);
}

async function consumeDecisionNonce(escrowId, nonce) {
  const { error } = await supabase().from('escrow_decision_nonces').insert({ escrow_id: escrowId, nonce });
  if (error && error.code === '23505') throw new ValidationError('release decision nonce has already been used');
  if (error) throw new Error(`[supabase] consumeDecisionNonce failed: ${error.message}`);
}

/**
 * Fetch an escrow instance by UUID.
 * @throws {NotFoundError}
 */
async function getEscrowInstance(escrowId) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_instances')
    .select('*')
    .eq('escrow_id', escrowId)
    .maybeSingle();

  if (error) throw new Error(`[supabase] getEscrowInstance failed: ${error.message}`);
  if (!data) throw new NotFoundError('Escrow instance', escrowId);
  return data;
}

/**
 * Counterparty joins a two-party escrow instance after a signer-bound
 * enrollment token has been consumed by the caller. The single counterparty
 * slot is filled and both participants are seeded as funder rows.
 */
async function joinEscrowInstance(escrowId, joinerPubkey, payoutLnAddress) {
  const db = supabase();
  const { data: existing, error: fetchErr } = await db
    .from('escrow_instances')
    .select('*')
    .eq('escrow_id', escrowId)
    .maybeSingle();
  if (fetchErr) throw new Error(`[supabase] joinEscrowInstance fetch failed: ${fetchErr.message}`);
  if (!existing) throw new NotFoundError('Escrow instance', escrowId);

  if (existing.state !== 'created') throw new StateConflictError(escrowId, 'created');
  if (existing.creator_pubkey === joinerPubkey) throw new ValidationError('Creator cannot join their own escrow as a counterparty.');

  // Two-party escrow: a single counterparty slot.
  if (existing.counterparty_pubkey) throw new ValidationError('Escrow instance already has a counterparty.');

  // Seed funder rows before the escrow update so a seeding failure
  // does not leave a half-joined escrow (counterparty set, no funder rows).
  await seedFunderRow(db, escrowId, existing.creator_pubkey, 'creator',
    existing.amount_sats, existing.platform_fee_sats, existing.refund_ln_address, existing.payout_ln_address);
  await seedFunderRow(db, escrowId, joinerPubkey, 'counterparty',
    existing.amount_sats, existing.platform_fee_sats, null, payoutLnAddress ?? null);

  const { data, error } = await db
    .from('escrow_instances')
    .update({
      counterparty_pubkey: joinerPubkey,
      payout_ln_address:   payoutLnAddress ?? null,
      state:               'created',
      updated_at:          new Date().toISOString(),
    })
    .eq('escrow_id', escrowId)
    .eq('state', 'created')
    .is('counterparty_pubkey', null)
    .select()
    .maybeSingle();

  if (error) throw new Error(`[supabase] joinEscrowInstance failed: ${error.message}`);
  if (!data) throw new StateConflictError(escrowId, 'created');

  return data;
}

async function seedFunderRow(db, escrowId, funderPubkey, role, amountSats, platformFeeSats, refundLnAddress, payoutLnAddress) {
  const { error } = await db
    .from('escrow_funders')
    .insert({
      escrow_id:           escrowId,
      funder_pubkey:       funderPubkey,
      funder_role:         role,
      amount_sats:         amountSats,
      platform_fee_sats:   platformFeeSats,
      refund_ln_address:   refundLnAddress ?? null,
      payout_ln_address:   payoutLnAddress ?? null,
    });
  if (error) {
    // unique-constraint violation (code 23505) = already seeded; safe to ignore
    if (error.code !== '23505') {
      throw new Error(`[supabase] seedFunderRow failed: ${error.message}`);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Funder-level operations (two-party per-funder invoices)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get or create a funder row for a specific participant.
 */
async function getFunderRow(escrowId, funderPubkey) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_funders')
    .select('*')
    .eq('escrow_id', escrowId)
    .eq('funder_pubkey', funderPubkey)
    .maybeSingle();
  if (error) throw new Error(`[supabase] getFunderRow failed: ${error.message}`);
  return data;
}

/**
 * Stamp a BOLT11 invoice onto a specific funder row. Idempotent.
 */
async function setFunderInvoice(escrowId, funderPubkey, paymentHash, paymentRequest) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_funders')
    .update({
      blink_payment_hash:    paymentHash,
      blink_payment_request: paymentRequest,
      updated_at:            new Date().toISOString(),
    })
    .eq('escrow_id', escrowId)
    .eq('funder_pubkey', funderPubkey)
    .select()
    .single();
  if (error) throw new Error(`[supabase] setFunderInvoice failed: ${error.message}`);
  return data;
}

/**
 * Mark a specific funder row as funded.
 */
async function setFunderFunded(escrowId, funderPubkey) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_funders')
    .update({
      funded:     true,
      funded_at:  new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('escrow_id', escrowId)
    .eq('funder_pubkey', funderPubkey)
    .eq('funded', false)
    .select()
    .maybeSingle();
  if (error) throw new Error(`[supabase] setFunderFunded failed: ${error.message}`);
  return data;
}

/**
 * List all funder rows for an escrow instance.
 */
async function listFunders(escrowId) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_funders')
    .select('*')
    .eq('escrow_id', escrowId);
  if (error) throw new Error(`[supabase] listFunders failed: ${error.message}`);
  return data ?? [];
}

/**
 * Count funded vs total funders for an escrow instance.
 */
async function getFunderStats(escrowId) {
  const funders = await listFunders(escrowId);
  const fundedCount = funders.filter(f => f.funded).length;
  const totalCount = funders.length;
  return { fundedCount, totalCount, funders };
}

/**
 * Atomic state transition via the transition_escrow_state RPC.
 * @throws {StateConflictError}
 */
async function transitionState(escrowId, expectedState, newState, extra = {}) {
  const allowed = VALID_TRANSITIONS[expectedState] ?? [];
  if (!allowed.includes(newState)) {
    throw new Error(`[supabase] Invalid state transition: ${expectedState} → ${newState}`);
  }

  const db = supabase();
  const { data, error } = await db.rpc('transition_escrow_state', {
    p_escrow_id: escrowId,
    p_expected_state: expectedState,
    p_new_state: newState,
    p_extra: extra,
  });

  if (error) throw new Error(`[supabase] transition_escrow_state RPC failed: ${error.message}`);
  if (!data || data.length === 0) throw new StateConflictError(escrowId, expectedState);
  return data[0];
}

/** Alias used by escrow.js for clarity. */
const transitionEscrowState = transitionState;

/**
 * Record a release decision that authorised a release or refund.
 */
async function setReleaseDecision(escrowId, decisionType, decisionPayload) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_instances')
    .update({
      release_decision_type:    decisionType,
      release_decision_payload: decisionPayload,
      updated_at:               new Date().toISOString(),
    })
    .eq('escrow_id', escrowId)
    .select()
    .single();

  if (error) throw new Error(`[supabase] setReleaseDecision failed: ${error.message}`);
  return data;
}

/**
 * Mark an escrow's payout as successful. Idempotent (boolean true).
 */
async function setPayoutSuccessful(escrowId) {
  const db = supabase();
  const { error } = await db
    .from('escrow_instances')
    .update({ payout_successful: true, updated_at: new Date().toISOString() })
    .eq('escrow_id', escrowId);
  if (error) console.error(`[supabase] setPayoutSuccessful failed for ${escrowId}: ${error.message}`);
}

/**
 * Atomically claim an escrow payout before sending it.
 * Returns the updated row when the claim succeeds, or null when another process already owns the claim.
 */
async function claimPayoutAttempt(escrowId, leaseSeconds = 600) {
  const db = supabase();
  const { data, error } = await db.rpc('claim_payout_attempt', {
    p_escrow_id: escrowId,
    p_lease_seconds: leaseSeconds,
  });
  if (error) throw new Error(`[supabase] claimPayoutAttempt failed for ${escrowId}: ${error.message}`);
  return Array.isArray(data) && data.length > 0 ? data[0] : null;
}

/**
 * Fetch all released escrows whose payout has not been confirmed (recovery set).
 */
async function getSettledUnpaidEscrows() {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_instances')
    .select('*')
    .eq('state', 'released')
    .eq('payout_successful', false)
    .order('updated_at', { ascending: true })
    .limit(50);
  if (error) throw new Error(`[supabase] getSettledUnpaidEscrows failed: ${error.message}`);
  return data ?? [];
}

/**
 * Fetch funding-phase escrows whose declared deadline has elapsed.
 */
async function getExpiredPendingEscrows() {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_instances')
    .select('*')
    .in('state', ['created', 'partially_funded'])
    .lt('funding_deadline', new Date().toISOString());
  if (error) throw new Error(`[supabase] getExpiredPendingEscrows failed: ${error.message}`);
  return data ?? [];
}

// ─────────────────────────────────────────────────────────────────────────────
// Operator-layer: list, file dispute, resolve dispute
// ─────────────────────────────────────────────────────────────────────────────

async function listEscrowInstances({ state, limit, offset } = {}) {
  const db = supabase();
  let q = db.from('escrow_instances').select('*');
  if (state) q = q.eq('state', state);
  q = q.order('created_at', { ascending: false });
  if (limit) q = q.limit(limit);
  if (offset) q = q.range(offset, offset + (limit || 50) - 1);
  const { data, error } = await q;
  if (error) throw new Error(`[supabase] listEscrowInstances failed: ${error.message}`);
  return data ?? [];
}

async function fileDispute(escrowId, { disputeClass, summary, openedBy }) {
  const classError = validateDisputeClass(disputeClass);
  if (classError) throw new ValidationError(classError);
  const summaryError = validateSummary(summary);
  if (summaryError) throw new ValidationError(summaryError);

  const escrow = await getEscrowInstance(escrowId);
  if (!['active', 'release_pending'].includes(escrow.state)) {
    throw new ValidationError(`disputes can only be filed on an active or release_pending escrow; escrow is ${escrow.state}`);
  }
  await transitionState(escrowId, escrow.state, 'disputed', {
    dispute_class:   disputeClass,
    dispute_summary: summary ?? '',
    dispute_opened_by: openedBy,
  });
  return getEscrowInstance(escrowId);
}

async function resolveDispute(escrowId, { outcome, resolutionMode, note }) {
  const resolution = resolveOutcome({ outcome, resolutionMode });
  if (!resolution.valid) throw new ValidationError(resolution.errors.join('; '));
  const noteError = validateNote(note);
  if (noteError) throw new ValidationError(noteError);

  const newState = resolution.outcome === 'release' ? 'released' : 'refunded';
  await transitionState(escrowId, 'disputed', newState, {
    dispute_resolution_mode: resolution.mode,
    dispute_resolution_note: note ?? '',
  });
  return getEscrowInstance(escrowId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Payout ledger
//
// Every operator-driven payout (dispute resolution, cancellation, retries) is
// recorded here before it is sent. The (escrow_id, purpose, recipient_pubkey)
// key makes retries idempotent: a payout is only claimed while it is not yet
// sent and its lease has expired, so a crash or a duplicate request cannot pay
// the same recipient twice.
// ─────────────────────────────────────────────────────────────────────────────

async function claimPayout({ escrowId, purpose, recipientPubkey, amountSats, lnAddress, leaseSeconds = 600 }) {
  const db = supabase();
  const { data, error } = await db.rpc('claim_payout', {
    p_escrow_id: escrowId,
    p_purpose: purpose,
    p_recipient_pubkey: recipientPubkey,
    p_amount_sats: amountSats,
    p_ln_address: lnAddress ?? null,
    p_lease_seconds: leaseSeconds,
  });
  if (error) throw new Error(`[supabase] claimPayout failed: ${error.message}`);
  return Array.isArray(data) && data.length > 0 ? data[0] : null;
}

async function markPayoutSent(payoutId) {
  const db = supabase();
  const now = new Date().toISOString();
  const { error } = await db
    .from('escrow_payouts')
    .update({ status: 'sent', sent_at: now, last_error: null, updated_at: now })
    .eq('payout_id', payoutId);
  if (error) throw new Error(`[supabase] markPayoutSent failed: ${error.message}`);
}

async function markPayoutFailed(payoutId, reason) {
  const db = supabase();
  const now = new Date().toISOString();
  const { error } = await db
    .from('escrow_payouts')
    .update({
      status: 'failed',
      last_error: reason ? String(reason).slice(0, 1000) : null,
      updated_at: now,
    })
    .eq('payout_id', payoutId);
  if (error) console.error(`[supabase] markPayoutFailed failed: ${error.message}`);
}

async function getPayoutsForEscrow(escrowId) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_payouts')
    .select('*')
    .eq('escrow_id', escrowId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`[supabase] getPayoutsForEscrow failed: ${error.message}`);
  return data ?? [];
}

/**
 * Ledger rows that are still owed and whose claim lease has expired (or was
 * never claimed). Filtering happens in JS to avoid PostgREST timestamp syntax.
 */
async function listUnpaidPayouts(leaseSeconds = 600) {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_payouts')
    .select('*')
    .in('status', ['pending', 'failed'])
    .order('created_at', { ascending: true });
  if (error) throw new Error(`[supabase] listUnpaidPayouts failed: ${error.message}`);
  const cutoff = Date.now() - leaseSeconds * 1000;
  return (data ?? []).filter((row) => !row.claimed_at || new Date(row.claimed_at).getTime() < cutoff);
}

async function allPayoutsSent(escrowId) {
  const rows = await getPayoutsForEscrow(escrowId);
  return rows.length > 0 && rows.every((row) => row.status === 'sent');
}

/**
 * Refunded/canceled escrows whose refunds were not fully confirmed. Used by the
 * recovery job to retry per-funder refunds.
 */
async function getUnpaidRefundEscrows() {
  const db = supabase();
  const { data, error } = await db
    .from('escrow_instances')
    .select('*')
    .in('state', ['refunded', 'canceled'])
    .eq('payout_successful', false)
    .order('updated_at', { ascending: true })
    .limit(50);
  if (error) throw new Error(`[supabase] getUnpaidRefundEscrows failed: ${error.message}`);
  return data ?? [];
}

module.exports = {
  supabase,
  StateConflictError,
  NotFoundError,
  ValidationError,
  VALID_TRANSITIONS,
  createEscrowInstance,
  getEscrowInstance,
  joinEscrowInstance,
  createEnrollment,
  listEnrollments,
  claimEnrollment,
  releaseEnrollmentClaim,
  consumeDecisionNonce,
  transitionState,
  transitionEscrowState,
  setReleaseDecision,
  setPayoutSuccessful,
  claimPayoutAttempt,
  getSettledUnpaidEscrows,
  getExpiredPendingEscrows,
  getUnpaidRefundEscrows,
  listEscrowInstances,
  fileDispute,
  resolveDispute,
  // Payout ledger
  claimPayout,
  markPayoutSent,
  markPayoutFailed,
  getPayoutsForEscrow,
  listUnpaidPayouts,
  allPayoutsSent,
  // Funder-level operations (two-party per-funder invoices)
  getFunderRow,
  setFunderInvoice,
  setFunderFunded,
  listFunders,
  getFunderStats,
};
