'use strict';

/**
 * scripts/verify-disputes.js
 *
 * Static verification for the dispute/operator upgrade: shared dispute
 * vocabulary, ledger wiring, operator routes, dashboard safety, and schema
 * guarantees. Runs without a database or network.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const results = [];
function check(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (err) {
    results.push([false, `${name} — ${err.message}`]);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ── lib/dispute.js ───────────────────────────────────────────────────────────
const dispute = require('../lib/dispute');

check('dispute: 8 PIP-03 classes', () => {
  assert(dispute.DISPUTE_CLASSES.length === 8, `got ${dispute.DISPUTE_CLASSES.length}`);
});
check('dispute: mode->outcome mapping', () => {
  assert(dispute.RESOLUTION_MODES.confirm_customer_claim === 'refund', 'customer claim must refund');
  assert(dispute.RESOLUTION_MODES.confirm_agent_claim === 'release', 'agent claim must release');
  assert(dispute.RESOLUTION_MODES.cancel_and_refund === 'refund', 'cancel must refund');
});
check('dispute: no split/escalate modes', () => {
  assert(!('split_outcome' in dispute.RESOLUTION_MODES), 'split_outcome must not exist');
  assert(!('escalate_manual_review' in dispute.RESOLUTION_MODES), 'escalate_manual_review must not exist');
});
check('dispute: validators reject bad input', () => {
  assert(dispute.validateDisputeClass('nope') !== null, 'bad class accepted');
  assert(dispute.validateDisputeClass('payout_not_sent') === null, 'good class rejected');
  assert(dispute.validateSummary('x'.repeat(1001)) !== null, 'over-long summary accepted');
  assert(dispute.validateNote('x'.repeat(2001)) !== null, 'over-long note accepted');
});
check('dispute: resolveOutcome derives outcome from mode', () => {
  const r = dispute.resolveOutcome({ resolutionMode: 'confirm_agent_claim' });
  assert(r.valid && r.outcome === 'release', JSON.stringify(r));
});
check('dispute: resolveOutcome rejects contradictions', () => {
  const r = dispute.resolveOutcome({ outcome: 'refund', resolutionMode: 'confirm_agent_claim' });
  assert(!r.valid, 'contradiction accepted');
});
check('dispute: resolveOutcome rejects unknown modes', () => {
  assert(!dispute.resolveOutcome({ resolutionMode: 'split_outcome' }).valid, 'unknown mode accepted');
  assert(!dispute.resolveOutcome({}).valid, 'missing mode accepted');
});

// ── services/supabase.js exports ─────────────────────────────────────────────
const supabase = require('../services/supabase');
const ledgerFns = ['claimPayout', 'markPayoutSent', 'markPayoutFailed', 'getPayoutsForEscrow', 'listUnpaidPayouts', 'allPayoutsSent', 'getUnpaidRefundEscrows'];
check('supabase: payout ledger helpers exported', () => {
  for (const fn of ledgerFns) assert(typeof supabase[fn] === 'function', `${fn} missing`);
});

// ── lib/escrow.js ledger wiring ──────────────────────────────────────────────
const escrowSrc = read('lib/escrow.js');
check('escrow: executePayout uses the ledger', () => {
  assert(/claimPayout\(/.test(escrowSrc), 'claimPayout not called');
  assert(/markPayoutSent\(/.test(escrowSrc), 'markPayoutSent not called');
  assert(/markPayoutFailed\(/.test(escrowSrc), 'markPayoutFailed not called');
});
check('escrow: dead Blink idempotencyKey removed', () => {
  assert(!escrowSrc.includes('idempotencyKey: `escrow-payout'), 'executePayout still passes an ignored idempotency key to Blink');
});
check('escrow: executePayout exported', () => {
  assert(typeof require('../lib/escrow').executePayout === 'function', 'executePayout not exported');
});

// ── server.js routes and recovery ────────────────────────────────────────────
const serverSrc = read('server.js');
check('server: operator fileDispute signature fixed', () => {
  assert(/fileDispute\(req\.body\.escrow_id,\s*\{/.test(serverSrc), 'operator fileDispute call not fixed');
  // The participant endpoint legitimately passes an object to escrow.fileDispute;
  // only a bare object-shaped call to the persistence layer would be wrong.
  const withoutParticipantCall = serverSrc.replace(/escrow\.fileDispute\(\{/g, '');
  assert(!withoutParticipantCall.includes('fileDispute({'), 'object-shaped fileDispute call still present');
});
check('server: resolve route validates mode/outcome', () => {
  assert(/resolveOutcome\(\{ outcome/.test(serverSrc), 'resolveOutcome not used in route');
});
check('server: payout retry endpoint exists', () => {
  assert(/'payouts',\s*'retry'/.test(serverSrc), 'retry route missing');
});
check('server: retry refuses pre-ledger escrows', () => {
  assert(/getPayoutsForEscrow\(escrowId\)/.test(serverSrc) && /ledger\.length === 0/.test(serverSrc), 'no double-payment guard');
});
check('server: recovery covers refunds', () => {
  assert(/getUnpaidRefundEscrows/.test(serverSrc), 'refund recovery missing');
  assert(/'cancel-refund'/.test(serverSrc), 'cancel-refund purpose missing');
});
check('server: 5-minute recovery cron', () => {
  assert(/cron\.schedule\('\*\/5 \* \* \* \*',\s*recoverPendingPayouts\)/.test(serverSrc), '5-minute cron missing');
});
check('server: no direct Blink payout bypass', () => {
  assert(!/blink\.payToLightningAddress/.test(serverSrc), 'server bypasses the ledger with a direct Blink call');
});

// ── dashboard ────────────────────────────────────────────────────────────────
const dash = read('public/operator/index.html');
check('dashboard: dedicated Disputes tab', () => {
  assert(dash.includes('showDisputesTab()'), 'Disputes tab missing');
});
check('dashboard: only release/refund modes', () => {
  assert(!dash.includes('split_outcome'), 'split_outcome still offered');
  assert(!dash.includes('escalate_manual_review'), 'escalate_manual_review still offered');
  assert(dash.includes('RESOLUTION_OUTCOMES'), 'outcome mapping missing');
});
check('dashboard: participant-controlled fields escaped', () => {
  for (const field of ['description', 'dispute_summary', 'dispute_resolution_note', 'refund_ln_address', 'payout_ln_address', 'dispute_opened_by', 'invitation_token']) {
    assert(dash.includes(`escHtml(r.${field}`), `${field} not escaped`);
  }
});
check('dashboard: fmtSats fixed', () => {
  assert(!/fmtSats\(s\)\s*\{\s*return\s*\(s\/1000\)/.test(dash), 'fmtSats still divides by 1000');
});
check('dashboard: cancel and retry actions', () => {
  assert(dash.includes('cancelEscrow') && dash.includes('retryPayouts'), 'cancel/retry actions missing');
});
check('dashboard: payout ledger render', () => {
  assert(dash.includes('renderPayouts'), 'payout ledger render missing');
});

// ── schema.sql ───────────────────────────────────────────────────────────────
const schema = read('schema.sql');
check('schema: runs in a transaction', () => {
  assert(/^\s*begin;\s*$/m.test(schema), 'BEGIN missing');
  assert(/^\s*commit;\s*$/m.test(schema), 'COMMIT missing');
});
check('schema: legacy migrations are targeted', () => {
  assert(/else state\s*\n\s*end\s*\n\s* where state in \(/.test(schema), 'state normalization not scoped by WHERE');
  assert(/where funding_model in \('two_party', 'single_funder', 'm_of_n'\)/.test(schema), 'funding_model migration not scoped');
});
check('schema: funding_model check is NOT VALID then validated', () => {
  assert(/not valid;\s*\n\s*alter table public\.escrow_instances\s*\n\s*validate constraint escrow_instances_funding_model_check/.test(schema), 'NOT VALID/VALIDATE pair missing');
});
check('schema: payout ledger table + claim RPC', () => {
  assert(schema.includes('create table if not exists public.escrow_payouts'), 'escrow_payouts missing');
  assert(/unique \(escrow_id, purpose, recipient_pubkey\)/.test(schema), 'idempotency unique key missing');
  assert(schema.includes('function public.claim_payout('), 'claim_payout RPC missing');
  assert(/status <> 'sent'\s*\n\s* and \(claimed_at is null or claimed_at < lease_cutoff\)/.test(schema), 'lease re-claim guard missing');
});

// ── contract and docs ────────────────────────────────────────────────────────
check('openapi: operator endpoints documented', () => {
  const spec = JSON.parse(read('public/openapi.json'));
  for (const p of ['/operator/escrows', '/operator/escrows/{escrowId}', '/operator/disputes', '/operator/disputes/{escrowId}/resolve', '/operator/escrows/{escrowId}/cancel', '/operator/escrows/{escrowId}/payouts/retry']) {
    assert(spec.paths[p], `${p} missing`);
  }
  const resolve = spec.components.schemas.ResolveDisputeRequest;
  assert(resolve.properties.resolution_mode.enum.length === 3, 'resolve mode enum must have exactly 3 values');
});
check('docs: resolution modes updated', () => {
  const docs = read('docs/curl-examples.md');
  assert(!/`resolution_mode`:.*split_outcome/.test(docs), 'docs still list split_outcome as a valid mode');
  assert(!/"resolution_mode":\s*"confirm_customer_claim"[\s\S]{0,60}"outcome"|"outcome":\s*"release",[\s\S]{0,80}"resolution_mode":\s*"confirm_customer_claim"/.test(docs), 'docs still pair release with confirm_customer_claim');
  assert(docs.includes('confirm_agent_claim'), 'mode table missing');
  assert(docs.includes('/payouts/retry'), 'retry endpoint not documented');
});

// ── report ───────────────────────────────────────────────────────────────────
let failed = 0;
for (const [ok, name] of results) {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
