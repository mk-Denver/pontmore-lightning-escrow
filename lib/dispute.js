'use strict';

/**
 * lib/dispute.js
 *
 * Shared dispute vocabulary and validation for the operator layer (PIP-03).
 * Kept dependency-free so the HTTP layer, the escrow core, and the persistence
 * layer all agree on the same values.
 *
 * This service implements the release/refund subset of PIP-03 resolution:
 * every resolution mode maps deterministically to exactly one terminal
 * outcome (released or refunded). Modes that would require a split payout or
 * an intermediate "under review" state are intentionally not offered.
 */

const DISPUTE_CLASSES = Object.freeze([
  'payment_not_received',
  'payment_amount_mismatch',
  'payout_not_sent',
  'payout_amount_mismatch',
  'escrow_funding_failure',
  'conflicting_external_confirmations',
  'fraud_or_impersonation_risk',
  'timeout_and_abandonment',
]);

// resolution_mode -> terminal outcome
const RESOLUTION_MODES = Object.freeze({
  confirm_customer_claim: 'refund',
  confirm_agent_claim: 'release',
  cancel_and_refund: 'refund',
});

const SUMMARY_MAX = 1000;
const NOTE_MAX = 2000;

function validateDisputeClass(disputeClass) {
  if (typeof disputeClass !== 'string' || !DISPUTE_CLASSES.includes(disputeClass)) {
    return `dispute_class must be one of: ${DISPUTE_CLASSES.join(', ')}`;
  }
  return null;
}

function validateSummary(summary) {
  if (summary === undefined || summary === null) return null;
  if (typeof summary !== 'string') return 'summary must be a string';
  if (summary.length > SUMMARY_MAX) return `summary must be at most ${SUMMARY_MAX} characters`;
  return null;
}

function validateNote(note) {
  if (note === undefined || note === null) return null;
  if (typeof note !== 'string') return 'note must be a string';
  if (note.length > NOTE_MAX) return `note must be at most ${NOTE_MAX} characters`;
  return null;
}

/**
 * Validate a resolution request and derive the terminal outcome.
 *
 * @param {{ outcome?: string, resolutionMode?: string }} input
 * @returns {{ valid: boolean, errors: string[], outcome: string|null, mode: string|null }}
 */
function resolveOutcome({ outcome, resolutionMode } = {}) {
  const errors = [];

  if (typeof resolutionMode !== 'string' || !Object.prototype.hasOwnProperty.call(RESOLUTION_MODES, resolutionMode)) {
    errors.push(`resolution_mode must be one of: ${Object.keys(RESOLUTION_MODES).join(', ')}`);
  }
  const expected = RESOLUTION_MODES[resolutionMode] || null;

  if (outcome !== undefined && outcome !== null) {
    if (outcome !== 'release' && outcome !== 'refund') {
      errors.push('outcome must be "release" or "refund"');
    } else if (expected && outcome !== expected) {
      errors.push(`outcome "${outcome}" contradicts resolution_mode "${resolutionMode}" (expected "${expected}")`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    outcome: expected,
    mode: typeof resolutionMode === 'string' ? resolutionMode : null,
  };
}

module.exports = {
  DISPUTE_CLASSES,
  RESOLUTION_MODES,
  SUMMARY_MAX,
  NOTE_MAX,
  validateDisputeClass,
  validateSummary,
  validateNote,
  resolveOutcome,
};
