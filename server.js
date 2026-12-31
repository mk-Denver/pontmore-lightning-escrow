'use strict';

/**
 * server.js
 *
 * PIP-01 conformant custodial escrow service over HTTPS.
 *
 * Public endpoints (no auth):
 *   GET  /health                      — liveness
 *   GET  /pontmore/v1/descriptor      — the PIP-01 escrow descriptor (service block)
 *   GET  /pontmore/v1/openapi.json    — the normative wire contract (schema_url)
 *
 * Protected endpoints (NIP-98 auth required):
 *   POST /pontmore/v1/create
 *   POST /pontmore/v1/funding_instructions
 *   POST /pontmore/v1/fund_status
 *   POST /pontmore/v1/release
 *   POST /pontmore/v1/refund
 *   POST /pontmore/v1/cancel
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const cron = require('node-cron');

const { config, hasBackend, hasDb, hasStore } = require('./config/env');
const escrowHttp = require('./lib/escrow-http');
const { requireNostrAuth } = require('./lib/nostr-auth');
const { decodeNsec } = require('./lib/nostr-keys');
const escrow = require('./lib/escrow');
const { resolveOutcome } = require('./lib/dispute');
const { StateConflictError, NotFoundError, ValidationError } = require('./services/supabase');

const {
  listEscrowInstances,
  getEscrowInstance,
  fileDispute,
  resolveDispute,
  setPayoutSuccessful,
  listFunders,
  transitionState,
  getPayoutsForEscrow,
  getUnpaidRefundEscrows,
  getSettledUnpaidEscrows,
} = require('./services/supabase');
const pip01 = require('./lib/pip01');
const pip02 = require('./lib/pip02');
const swapProfile = require('./lib/swap-profile');
const coordination = require('./services/coordination');

const { schnorr } = require('@noble/curves/secp256k1');
const { sha256 } = require('@noble/hashes/sha256');
const WebSocket = require('ws');

const NOSTR_RELAYS = ['wss://nos.lol', 'wss://relay.damus.io'];

// Send a payout through the idempotent ledger in lib/escrow.js. Returns the
// ledger/blink status string; 'pending_bolt11' means no payment was sent.
async function sendLightningPayout({ escrowId, purpose, recipientPubkey, lnAddress, amountSats }) {
  const result = await escrow.executePayout(
    { escrow_id: escrowId },
    amountSats,
    lnAddress,
    recipientPubkey,
    purpose
  );
  return result.status;
}

function isHexPubkey(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

// Release pays one recipient: the decision recipient, or the counterparty.
async function planReleasePayouts(row) {
  const decision = row.release_decision_payload || {};
  const recipient = decision.recipient || 'counterparty';
  const recipientPubkey = isHexPubkey(recipient)
    ? recipient
    : recipient === 'creator'
      ? row.creator_pubkey
      : row.counterparty_pubkey;
  if (!recipientPubkey) throw new ValidationError('no recipient pubkey bound for this escrow');

  const funders = await listFunders(row.escrow_id);
  const fundedSats = funders.filter((f) => f.funded).reduce((sum, f) => sum + f.amount_sats, 0);
  const amountSats = Number.isInteger(decision.payout_sats) ? decision.payout_sats : fundedSats;
  if (amountSats <= 0) throw new ValidationError('no funded principal is available for release');

  const recipientFunder = funders.find((f) => f.funder_pubkey === recipientPubkey);
  const lnAddress = recipientFunder?.payout_ln_address
    || recipientFunder?.refund_ln_address
    || row.payout_ln_address;
  return [{ purpose: 'release', recipientPubkey, lnAddress, amountSats }];
}

// Refund/cancel pays each funded funder their contribution.
async function planRefundPayouts(row, purpose) {
  const funders = await listFunders(row.escrow_id);
  return funders.filter((f) => f.funded).map((f) => ({
    purpose,
    recipientPubkey: f.funder_pubkey,
    lnAddress:    f.refund_ln_address,
    amountSats:   f.amount_sats,
  }));
}

// Execute a payout plan and mark the escrow paid only when every leg is sent.
async function executePayoutPlan(escrowId, plans) {
  const results = [];
  for (const plan of plans) {
    try {
      const status = await sendLightningPayout({ escrowId, ...plan });
      results.push({
        purpose:          plan.purpose,
        recipient_pubkey: plan.recipientPubkey,
        sats:             plan.amountSats,
        status:           status === 'pending_bolt11' ? 'pending_bolt11' : 'sent',
      });
    } catch (err) {
      results.push({
        purpose:          plan.purpose,
        recipient_pubkey: plan.recipientPubkey,
        sats:             plan.amountSats,
        status:           'pending_bolt11',
        reason:           err.message,
      });
    }
  }
  if (results.every((result) => result.status === 'sent')) {
    await setPayoutSuccessful(escrowId);
  }
  return results;
}

// ─────────────────────────────────────────────────────────────────────────────
// App setup
// ─────────────────────────────────────────────────────────────────────────────

const app = express();

// Honor X-Forwarded-Proto / X-Forwarded-Host from the hosting proxy (e.g. Render)
// so req.protocol and req.get('host') match the URL the client signed in NIP-98.
app.set('trust proxy', 1);

// CORS: allow browser-based clients (e.g. the test UI) to call the API cross-origin.
// NIP-98 auth is the real security layer; CORS only governs browser reachability.
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.set('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// Capture the raw request body (for NIP-98 payload hash verification) before JSON parse.
app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

// Helper: Express has no built-in full URL; add one for NIP-98 `u` tag matching.
app.use((req, _res, next) => {
  req.fullUrl = () => {
    const proto = req.protocol;
    const host = req.get('host');
    return `${proto}://${host}${req.originalUrl}`;
  };
  next();
});

// ─────────────────────────────────────────────────────────────────────────────
// Public routes
// ─────────────────────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    backend_configured: hasBackend(),
    interface: config.SERVICE_INTERFACE,
  });
});

// Serve the descriptor. The endpoint/schema_url fields are rewritten at serve
// time to reflect the configured SERVICE_BASE_URL so the document is self-consistent.
app.get(path.join(config.SERVICE_PATH_PREFIX, 'descriptor'), (_req, res) => {
  const descriptorPath = path.join(__dirname, 'public', 'descriptor.json');
  const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));

  if (descriptor.service) {
    descriptor.service.base_url = config.CONTRACT_BASE_URL;
    if (descriptor.service.schema) descriptor.service.schema.url = config.SCHEMA_URL;
  }
  res.json(descriptor);
});

function serveLegacyOpenApi(_req, res) {
  const schemaPath = path.join(__dirname, 'public', 'legacy-openapi.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  if (Array.isArray(schema.servers) && schema.servers.length > 0) {
    schema.servers[0].url = config.SERVICE_ENDPOINT;
  }
  res.json(schema);
}

// Legacy provider-specific schema remains available under the original prefix.
app.get(path.join(config.SERVICE_PATH_PREFIX, 'openapi.json'), serveLegacyOpenApi);
app.get(path.join(config.SERVICE_PATH_PREFIX, 'openapi', 'v1.0.0.json'), serveLegacyOpenApi);

// Common contract: pontmore/escrow-http@1
escrowHttp.mount(app, config.CONTRACT_PATH_PREFIX);

// ─────────────────────────────────────────────────────────────────────────────
// Operator web UI (static, no auth)
// ─────────────────────────────────────────────────────────────────────────────

app.use('/operator', express.static(path.join(__dirname, 'public', 'operator')));

// ─────────────────────────────────────────────────────────────────────────────
// Protected routes — all require NIP-98 auth
// ─────────────────────────────────────────────────────────────────────────────

const PREFIX = config.SERVICE_PATH_PREFIX;

// Middleware: refuse mutating operations when the backend is not configured.
function requireBackend(req, res, next) {
  if (!hasBackend()) {
    return res.status(503).json({ error: 'escrow backend not configured (Supabase/Blink credentials are blank in .env)' });
  }
  next();
}

// Middleware: coordination persistence only needs the database, not Blink.
function requireDb(req, res, next) {
  if (!hasStore()) {
    return res.status(503).json({ error: 'coordination database not configured (SUPABASE_PROJECT_URL / SUPABASE_SERVICE_ROLE_KEY are blank in .env)' });
  }
  next();
}

// Middleware: require NIP-98 auth AND the pubkey must match the configured OPERATOR_PUBKEY.
function requireOperator(req, res, next) {
  if (!config.OPERATOR_PUBKEY) {
    return res.status(503).json({ error: 'OPERATOR_PUBKEY is not configured in .env' });
  }
  if (req.authPubkey !== config.OPERATOR_PUBKEY) {
    return res.status(403).json({ error: 'only the configured operator pubkey may access this endpoint' });
  }
  next();
}

app.post(path.join(PREFIX, 'create'), requireBackend, requireNostrAuth, async (req, res) => {
  try {
    const result = await escrow.create({
      authPubkey:       req.authPubkey,
      amountSats:       req.body.amount_sats,
      description:      req.body.description,
      refundLnAddress:  req.body.refund_ln_address,
      applicationPubkey: req.body.application_pubkey,
      idempotencyKey:   req.body.idempotency_key,
      enrollmentToken:  req.body.enrollment_token,
      participantPubkeys: req.body.participant_pubkeys,
      fundingModel:     req.body.funding_model,
      fundingThreshold: req.body.funding_threshold,
      participantCount: req.body.participant_count,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'funding_instructions'), requireBackend, requireNostrAuth, async (req, res) => {
  try {
    const result = await escrow.fundingInstructions({
      escrowId:   req.body.escrow_id,
      authPubkey: req.authPubkey,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'fund_status'), requireBackend, requireNostrAuth, async (req, res) => {
  try {
    const result = await escrow.fundStatus({
      escrowId:   req.body.escrow_id,
      authPubkey: req.authPubkey,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'release'), requireBackend, requireNostrAuth, async (req, res) => {
  try {
    const result = await escrow.release({
      escrowId:      req.body.escrow_id,
      authPubkey:    req.authPubkey,
      decisionBody:  req.body.decision ?? req.body,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'refund'), requireBackend, requireNostrAuth, async (req, res) => {
  try {
    const result = await escrow.refund({
      escrowId:      req.body.escrow_id,
      authPubkey:    req.authPubkey,
      decisionBody:  req.body.decision ?? req.body,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'cancel'), requireBackend, requireNostrAuth, async (req, res) => {
  try {
    const result = await escrow.cancel({
      escrowId:   req.body.escrow_id,
      authPubkey: req.authPubkey,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'disputes'), requireBackend, requireNostrAuth, async (req, res) => {
  try {
    const result = await escrow.fileDispute({
      escrowId:      req.body.escrow_id,
      authPubkey:    req.authPubkey,
      disputeClass:  req.body.dispute_class,
      summary:       req.body.summary,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Operator dashboard (NIP-98 + operator pubkey required)
// ─────────────────────────────────────────────────────────────────────────────

app.get(path.join(PREFIX, 'operator', 'escrows'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    const rows = await listEscrowInstances({ state: req.query.state || null, limit: 200 });
    res.json(
      rows.map((r) => ({
        escrow_id:             r.escrow_id,
        state:                 r.state,
        funding_model:         r.funding_model,
        creator_pubkey:        r.creator_pubkey,
        counterparty_pubkey:   r.counterparty_pubkey,
        amount_sats:           r.amount_sats,
        payout_successful:     r.payout_successful,
        dispute_class:         r.dispute_class,
        dispute_opened_at:     r.dispute_opened_at,
        dispute_resolution_mode: r.dispute_resolution_mode,
        created_at:            r.created_at,
        updated_at:            r.updated_at,
      }))
    );
  } catch (err) {
    handleError(res, err);
  }
});

app.get(path.join(PREFIX, 'operator', 'escrows', ':escrowId'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    const r = await getEscrowInstance(req.params.escrowId);
    // Strip internal payment fields from public listing
    const { blink_payment_hash, blink_payment_request, ...safe } = r;
    safe.payouts = await getPayoutsForEscrow(r.escrow_id);
    res.json(safe);
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'operator', 'disputes'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    if (!req.body.escrow_id) throw new ValidationError('escrow_id is required');
    const result = await fileDispute(req.body.escrow_id, {
      disputeClass: req.body.dispute_class,
      summary:      req.body.summary,
      openedBy:     req.authPubkey,
    });
    res.json({
      escrow_id:      result.escrow_id,
      state:          result.state,
      dispute_class:  result.dispute_class,
      dispute_opened_by: result.dispute_opened_by,
      dispute_opened_at: result.dispute_opened_at,
    });
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'operator', 'disputes', ':escrowId', 'resolve'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    const escrowId = req.params.escrowId;
    const { outcome, resolution_mode, note } = req.body;

    const resolution = resolveOutcome({ outcome, resolutionMode: resolution_mode });
    if (!resolution.valid) throw new ValidationError(resolution.errors.join('; '));

    const row = await getEscrowInstance(escrowId);
    if (row.state !== 'disputed') throw new ValidationError(`escrow is ${row.state}, not disputed`);
    if (resolution.outcome === 'release' && !row.counterparty_pubkey) {
      throw new ValidationError('cannot release: escrow has no bound counterparty');
    }

    const resolved = await resolveDispute(escrowId, {
      outcome,
      resolutionMode: resolution_mode,
      note,
    });

    const plans = resolution.outcome === 'release'
      ? await planReleasePayouts(resolved)
      : await planRefundPayouts(resolved, 'refund');
    const payoutResults = await executePayoutPlan(escrowId, plans);

    // Re-read so payout_successful reflects the ledger write, not the stale
    // row returned by the state transition.
    const final = await getEscrowInstance(escrowId);
    res.json({
      escrow_id:         final.escrow_id,
      state:             final.state,
      resolution_mode:   final.dispute_resolution_mode,
      resolved_at:       final.dispute_resolved_at,
      payout_successful: final.payout_successful,
      payouts:           payoutResults,
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Cancel an expired or abandoned escrow. Only callable by the operator.
// Moves the escrow to canceled first, then refunds funded contributions. If a
// refund fails the escrow stays canceled and the recovery job (or the payout
// retry endpoint) finishes it from the ledger.
app.post(path.join(PREFIX, 'operator', 'escrows', ':escrowId', 'cancel'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    const escrowId = req.params.escrowId;
    const row = await getEscrowInstance(escrowId);

    if (['released', 'refunded', 'canceled'].includes(row.state)) {
      throw new ValidationError(`escrow is already terminal (${row.state})`);
    }
    if (['active', 'release_pending', 'disputed'].includes(row.state)) {
      throw new ValidationError('cannot cancel an active escrow; use refund with a valid decision');
    }

    await transitionState(escrowId, row.state, 'canceled');
    const plans = await planRefundPayouts(row, 'cancel-refund');
    const refunds = await executePayoutPlan(escrowId, plans);
    const final = await getEscrowInstance(escrowId);

    res.json({
      escrow_id:         escrowId,
      state:             'canceled',
      payout_successful: final.payout_successful,
      refunds,
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Retry any unsent payouts for a terminal escrow. Only ledger-tracked payouts
// are retried, so an escrow created before the ledger existed is refused
// rather than risking a double-payment.
app.post(path.join(PREFIX, 'operator', 'escrows', ':escrowId', 'payouts', 'retry'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    const escrowId = req.params.escrowId;
    const row = await getEscrowInstance(escrowId);
    if (!['released', 'refunded', 'canceled'].includes(row.state)) {
      throw new ValidationError(`payout retry requires a terminal escrow; escrow is ${row.state}`);
    }

    const ledger = await getPayoutsForEscrow(escrowId);
    if (ledger.length === 0) {
      throw new ValidationError('no payout ledger rows for this escrow; refusing to retry to avoid a double-payment');
    }

    const plans = row.state === 'released'
      ? await planReleasePayouts(row)
      : await planRefundPayouts(row, row.state === 'canceled' ? 'cancel-refund' : 'refund');
    const payouts = await executePayoutPlan(escrowId, plans);
    const final = await getEscrowInstance(escrowId);

    res.json({
      escrow_id:         escrowId,
      state:             final.state,
      payout_successful: final.payout_successful,
      payouts,
    });
  } catch (err) {
    handleError(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Descriptor management (operator only)
// ─────────────────────────────────────────────────────────────────────────────

// Get the current descriptor as served (with live endpoint/schema_url rewrites).
app.get(path.join(PREFIX, 'operator', 'descriptor'), (_req, res) => {
  const descriptorPath = path.join(__dirname, 'public', 'descriptor.json');
  const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
  if (descriptor.service) {
    descriptor.service.base_url = config.CONTRACT_BASE_URL;
    if (descriptor.service.schema) descriptor.service.schema.url = config.SCHEMA_URL;
  }
  res.json(descriptor);
});

// Publish a signed kind 30361 descriptor event to Nostr relays. The operator
// signs the event client-side; this endpoint is a relay broadcast proxy.
app.post(path.join(PREFIX, 'operator', 'publish'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    const { event } = req.body;
    if (!event || !event.id || !event.sig || event.kind !== 30361) {
      return res.status(400).json({ error: 'body must contain a signed kind 30361 Nostr event as "event"' });
    }

    const results = [];

    // Broadcast via poc.pontmore.xyz API (HTTP proxy, faster)
    try {
      const pocRes = await fetch('https://poc.pontmore.xyz/api/escrows/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relays: NOSTR_RELAYS, event }),
      });
      const pocJson = await pocRes.json();
      if (Array.isArray(pocJson.results)) results.push(...pocJson.results);
      else results.push(...pocJson);
    } catch (err) {
      console.warn('[publish] poc.pontmore.xyz proxy failed:', err.message);
    }

    // Fallback: direct WebSocket broadcast for any relays not covered above
    const covered = new Set(results.map((r) => r.relay));
    for (const relay of NOSTR_RELAYS) {
      if (covered.has(relay)) continue;
      try {
        const ws = new WebSocket(relay);
        await new Promise((resolve) => {
          let result = null;
          ws.on('open', () => ws.send(JSON.stringify(['EVENT', event])));
          ws.on('message', (data) => {
            try {
              const [type, , ok, msg] = JSON.parse(data.toString());
              if (type === 'OK') result = { relay, ok, message: msg || '' };
            } catch {}
          });
          ws.on('error', (err) => { result = { relay, ok: false, message: err.message }; resolve(); });
          ws.on('close', () => resolve());
          setTimeout(() => { try { ws.close(); } catch {} resolve(); }, 8000);
        });
        results.push(result || { relay, ok: false, message: 'no response' });
      } catch (err) {
        results.push({ relay, ok: false, message: err.message });
      }
    }

    res.json({ event_id: event.id, results });
  } catch (err) {
    handleError(res, err);
  }
});

// Delete the escrow descriptor listing from Nostr relays.
// The operator signs a kind 5 deletion event referencing the kind 30361
// descriptor event id(s). Relays hide the referenced events upon seeing it.
app.post(path.join(PREFIX, 'operator', 'unpublish'), requireBackend, requireNostrAuth, requireOperator, async (req, res) => {
  try {
    const { event_ids } = req.body;
    if (!Array.isArray(event_ids) || event_ids.length === 0) {
      return res.status(400).json({ error: 'body must contain a non-empty "event_ids" array of kind 30361 event ids to delete' });
    }

    for (const id of event_ids) {
      if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
        return res.status(400).json({ error: `event_ids must be 32-byte hex (64 hex chars); got invalid value: "${id}"` });
      }
    }

    if (!config.OPERATOR_NSEC) {
      return res.status(503).json({ error: 'OPERATOR_NSEC is not configured; cannot sign deletion event' });
    }

    const privkey = decodeNsec(config.OPERATOR_NSEC);
    const pubkey  = Buffer.from(schnorr.getPublicKey(privkey)).toString('hex');

    const tags = event_ids.map(id => ['e', id]);
    tags.push(['k', '30361']);

    const delEvent = {
      kind: 5,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: 'Escrow service listing deleted by operator',
      pubkey,
    };

    const canonical = JSON.stringify([0, delEvent.pubkey, delEvent.created_at, delEvent.kind, delEvent.tags, delEvent.content]);
    delEvent.id  = Buffer.from(sha256(canonical)).toString('hex');
    delEvent.sig = Buffer.from(schnorr.sign(Buffer.from(delEvent.id, 'hex'), privkey)).toString('hex');

    const results = [];

    // Broadcast via poc.pontmore.xyz API
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const pocRes = await fetch('https://poc.pontmore.xyz/api/escrows/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relays: NOSTR_RELAYS, event: delEvent }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      const pocJson = await pocRes.json();
      if (Array.isArray(pocJson.results)) results.push(...pocJson.results);
      else results.push(...pocJson);
    } catch (err) {
      console.warn('[unpublish] poc.pontmore.xyz proxy failed:', err.message);
    }

    // Fallback: direct WebSocket broadcast
    const covered = new Set(results.map((r) => r.relay));
    for (const relay of NOSTR_RELAYS) {
      if (covered.has(relay)) continue;
      try {
        const ws = new WebSocket(relay);
        await new Promise((resolve) => {
          let result = null;
          ws.on('open', () => ws.send(JSON.stringify(['EVENT', delEvent])));
          ws.on('message', (data) => {
            try {
              const [type, , ok, msg] = JSON.parse(data.toString());
              if (type === 'OK') result = { relay, ok, message: msg || '' };
            } catch {}
          });
          ws.on('error', (err) => { result = { relay, ok: false, message: err.message }; resolve(); });
          ws.on('close', () => resolve());
          setTimeout(() => { try { ws.close(); } catch {} resolve(); }, 8000);
        });
        results.push(result || { relay, ok: false, message: 'no response' });
      } catch (err) {
        results.push({ relay, ok: false, message: err.message });
      }
    }

    res.json({ deletion_event_id: delEvent.id, deleted_event_ids: event_ids, results });
  } catch (err) {
    handleError(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Error handling
// ─────────────────────────────────────────────────────────────────────────────

function handleError(res, err) {
  if (err instanceof NotFoundError)      return res.status(404).json({ error: err.message });
  if (err instanceof StateConflictError) return res.status(409).json({ error: err.message });
  if (err instanceof ValidationError)    return res.status(400).json({ error: err.message });
  console.error('[server] unhandled error:', err.message, err.stack);
  return res.status(500).json({ error: err.message || 'internal server error' });
}

// ─────────────────────────────────────────────────────────────────────────────
// PIP-02 Coordination endpoints
//
// Submit and validate coordination roots (kind 7300) and actions (kind 7301)
// per the PIP-02 coordination event chain spec. The pontmore/swap@1 profile
// is loaded for swap coordinations.
// ─────────────────────────────────────────────────────────────────────────────

app.post(path.join(PREFIX, 'coordination', 'root'), requireDb, requireNostrAuth, async (req, res) => {
  try {
    const event = req.body.event;
    if (!event || typeof event !== 'object') {
      return res.status(400).json({ error: 'body must contain an "event" object (Nostr kind 7300)' });
    }
    if (!Array.isArray(event.tags)) {
      return res.status(400).json({ error: 'event.tags must be an array' });
    }

    // The service cannot validate escrow binding without its operator key.
    // Never accept a root that names an authority we cannot check.
    if (!config.OPERATOR_PUBKEY) {
      return res.status(503).json({ error: 'coordination root binding requires OPERATOR_PUBKEY to be configured' });
    }

    const rootResult = pip02.validateRoot(event, swapProfile);
    if (!rootResult.valid) {
      return res.status(400).json({ error: 'root validation failed', errors: rootResult.errors });
    }

    // Escrow-service binding: the bound core/escrow pubkey MUST be this
    // service's operator pubkey, preventing spoofed coordinations that
    // name an unrelated escrow authority.
    const escrowPubkey = rootResult.root.roleMap['core/escrow']?.[0];
    if (escrowPubkey !== config.OPERATOR_PUBKEY) {
      return res.status(403).json({
        error: 'the bound core/escrow pubkey does not match this service\'s OPERATOR_PUBKEY',
        bound: escrowPubkey,
        expected: config.OPERATOR_PUBKEY,
      });
    }

    // Extract escrow descriptor references from tags.
    const eEscrow = event.tags.find((t) => t[0] === 'e' && t[3] === 'escrow-version');
    const aEscrow = event.tags.find((t) => t[0] === 'a' && t[3] === 'escrow');

    // Resolve and validate the referenced descriptor. A root is only as
    // trustworthy as the descriptor it binds: verify the descriptor event is
    // signed, matches both the e (event id) and a (address) tags, was created
    // by the bound operator, and was selectable at the root's created_at.
    const descriptorEvent = req.body.descriptor_event;
    if (!descriptorEvent || typeof descriptorEvent !== 'object') {
      return res.status(400).json({ error: 'body must contain a "descriptor_event" (signed PIP-01 kind 30361 descriptor referenced by the root)' });
    }
    const descResult = pip01.validateDescriptorEvent(descriptorEvent, { now: event.created_at });
    if (!descResult.valid) {
      return res.status(400).json({ error: 'referenced descriptor validation failed', errors: descResult.errors });
    }
    if (descriptorEvent.id !== eEscrow[1]) {
      return res.status(400).json({ error: 'descriptor_event id does not match the root e tag (escrow-version)' });
    }
    if (descriptorEvent.pubkey !== escrowPubkey) {
      return res.status(403).json({ error: 'descriptor_event was not created by the bound core/escrow operator' });
    }
    if (!Number.isInteger(descriptorEvent.created_at) || descriptorEvent.created_at > event.created_at) {
      return res.status(400).json({ error: 'descriptor_event must be created at or before the root' });
    }
    const dTag = (descriptorEvent.tags || []).find((t) => t[0] === 'd');
    const expectedAddr = `30361:${descriptorEvent.pubkey}:${dTag?.[1]}`;
    if (expectedAddr !== aEscrow[1]) {
      return res.status(400).json({ error: 'root a tag (escrow) does not match descriptor_event address' });
    }
    if (descResult.descriptor.escrow_type !== 'custodial_escrow') {
      return res.status(400).json({ error: 'referenced descriptor escrow_type must be "custodial_escrow"' });
    }
    if (!Array.isArray(descResult.descriptor.networks) || !descResult.descriptor.networks.includes('lightning')) {
      return res.status(400).json({ error: 'referenced descriptor must advertise the "lightning" network' });
    }

    await coordination.storeRoot(event, {
      content: rootResult.root.content,
      escrowDescriptorId: eEscrow[1],
      escrowDescriptorAddr: aEscrow[1],
    });

    // storeRoot is insert-only; report the persisted state so a resubmitted
    // root reflects any actions that have already advanced the coordination.
    const stored = await coordination.getRoot(event.id);

    res.json({
      coordination_id: event.id,
      state: stored?.state ?? 'proposed',
      forked: Boolean(stored?.forked),
      profile: rootResult.root.content.profile,
      valid: true,
    });
  } catch (err) {
    handleError(res, err);
  }
});

app.post(path.join(PREFIX, 'coordination', 'action'), requireDb, requireNostrAuth, async (req, res) => {
  try {
    const event = req.body.event;
    if (!event || typeof event !== 'object') {
      return res.status(400).json({ error: 'body must contain an "event" object (Nostr kind 7301)' });
    }
    if (!Array.isArray(event.tags)) {
      return res.status(400).json({ error: 'event.tags must be an array' });
    }

    // Extract the root reference to look up the coordination.
    const rootRef = event.tags.find((t) => t[0] === 'e' && t[3] === 'root');
    if (!rootRef) {
      return res.status(400).json({ error: 'action must contain an e tag with marker "root"' });
    }
    const coordinationId = rootRef[1];

    const rootRow = await coordination.getRoot(coordinationId);
    if (!rootRow) {
      return res.status(404).json({ error: 'coordination root not found' });
    }
    if (rootRow.forked) {
      return res.status(409).json({ error: 'coordination is forked; no further actions accepted' });
    }

    const expectedPrev = rootRow.chain_tip || coordinationId;

    // Use the validated root from pip02.validateRoot to avoid hand-rolled
    // roleMap reconstruction with weaker validation.
    const rootParsed = pip02.validateRoot(rootRow.raw_event, swapProfile);
    if (!rootParsed.valid) {
      return res.status(500).json({ error: 'stored root is invalid', errors: rootParsed.errors });
    }

    const prevRef = (event.tags || []).find((t) => t[0] === 'e' && t[3] === 'prev');
    const prevId = prevRef?.[1];
    if (!prevId) {
      return res.status(400).json({ error: 'action must contain an e tag with marker "prev"' });
    }

    // Validate structure and linkage against the action's declared predecessor.
    const actResult = pip02.validateAction(event, rootParsed.root, prevId);
    if (!actResult.valid) {
      return res.status(400).json({ error: 'action validation failed', errors: actResult.errors });
    }

    // The declared predecessor MUST be a known event in this coordination
    // (the root or an already-stored action); anything else is out of order.
    const allActions = await coordination.listActions(coordinationId);
    const knownIds = new Set([rootRow.coordination_id, ...allActions.map((a) => a.action_id)]);
    if (!knownIds.has(prevId)) {
      return res.status(400).json({ error: 'action prev reference does not identify a known chain event (out of order)' });
    }

    // A predecessor that is not the current tip is a sibling: it forks the
    // chain. PIP-02 requires retaining both siblings as evidence, freezing
    // further economic action, and refusing to select a canonical branch by
    // arrival order. Store the sibling and freeze.
    if (prevId !== expectedPrev) {
      const appended = await coordination.appendAction(event, {
        coordinationId,
        actionType: actResult.action.actionType,
        prevId,
        content: actResult.action.content,
        data: actResult.action.data,
      });
      if (appended.status === 'duplicate') {
        return res.status(409).json({ error: 'action has already been stored (replay)' });
      }
      if (appended.status === 'not_found') {
        return res.status(404).json({ error: 'coordination root not found' });
      }
      return res.status(409).json({
        error: 'coordination forked: sibling action retained as evidence and the chain is frozen',
        coordination_id: coordinationId,
        action_id: event.id,
        forked: true,
      });
    }

    // Validate-before-persist: simulate the chain with the candidate action
    // appended and reject if the action fails authorization or invariants.
    // This prevents chain poisoning by unauthorized actions.
    const chain = await coordination.getOrderedChain(coordinationId);
    const actionEvents = chain.actions.map((a) => a.raw_event);
    actionEvents.push(event); // candidate action
    const stateResult = pip02.validateChain(rootRow.raw_event, actionEvents, swapProfile);

    if (!stateResult.valid) {
      return res.status(400).json({
        error: 'action rejected by kernel invariants or authorization',
        errors: stateResult.errors,
        state: stateResult.state,
      });
    }

    // Persist only after validation passes. The RPC inserts the action and
    // advances the tip in one transaction; a concurrent sibling becomes fork
    // evidence and freezes the coordination instead of stranding the chain.
    const appended = await coordination.appendAction(event, {
      coordinationId,
      actionType: actResult.action.actionType,
      prevId,
      content: actResult.action.content,
      data: actResult.action.data,
    });
    if (appended.status === 'duplicate') {
      return res.status(409).json({ error: 'action has already been stored (replay)' });
    }
    if (appended.status === 'not_found') {
      return res.status(404).json({ error: 'coordination root not found' });
    }
    if (appended.status === 'fork' || appended.status === 'forked') {
      return res.status(409).json({
        error: 'coordination forked concurrently; action retained as evidence',
        coordination_id: coordinationId,
        action_id: event.id,
        forked: true,
      });
    }

    // Update the derived state on the root (guarded against forked roots).
    // If the guarded update matches zero rows, the coordination changed
    // concurrently; report the real state instead of a stale success.
    const updated = await coordination.updateState(coordinationId, stateResult.state);
    if (!updated) {
      const fresh = await coordination.getRoot(coordinationId);
      if (fresh?.forked) {
        return res.status(409).json({
          error: 'coordination forked concurrently; action retained as evidence',
          coordination_id: coordinationId,
          action_id: event.id,
          forked: true,
          state: 'forked',
        });
      }
      return res.status(409).json({
        error: 'coordination state changed concurrently',
        coordination_id: coordinationId,
        action_id: event.id,
        state: fresh?.state ?? null,
      });
    }

    res.json({
      action_id: event.id,
      action_type: actResult.action.actionType,
      coordination_id: coordinationId,
      state: updated.state ?? stateResult.state,
      terminal: stateResult.terminal,
      errors: stateResult.errors,
    });
  } catch (err) {
    handleError(res, err);
  }
});

app.get(path.join(PREFIX, 'coordination', ':coordinationId'), requireDb, requireNostrAuth, async (req, res) => {
  try {
    const coordinationId = req.params.coordinationId;
    const rootRow = await coordination.getRoot(coordinationId);
    if (!rootRow) {
      return res.status(404).json({ error: 'coordination root not found' });
    }

    const chain = await coordination.getOrderedChain(coordinationId);
    const actionEvents = chain.actions.map((a) => a.raw_event);
    // A forked coordination has no canonical branch: never derive a winner
    // from arrival order. Report the fork and surface every stored action
    // (including both siblings) as evidence, while keeping derived history
    // branch-free.
    const actionRows = rootRow.forked
      ? await coordination.listActions(coordinationId)
      : chain.actions;
    const stateResult = rootRow.forked
      ? { valid: false, state: 'forked', terminal: false, history: [], errors: ['coordination is forked; no canonical branch is selected'] }
      : pip02.validateChain(rootRow.raw_event, actionEvents, swapProfile);

    res.json({
      coordination_id: coordinationId,
      state: stateResult.state,
      terminal: stateResult.terminal,
      forked: rootRow.forked,
      profile: rootRow.profile,
      root_event: rootRow.raw_event,
      actions: actionRows.map((a) => ({
        action_id: a.action_id,
        action_type: a.action_type,
        signer: a.event_pubkey,
        created_at: a.created_at,
        data: a.data,
      })),
      derived_history: stateResult.history,
      errors: stateResult.errors,
    });
  } catch (err) {
    handleError(res, err);
  }
});

app.use((req, res) => res.status(404).json({ error: 'not found' }));

// ─────────────────────────────────────────────────────────────────────────────
// Cron jobs (only when backend is configured)
// ─────────────────────────────────────────────────────────────────────────────

async function recoverPendingPayouts() {
  if (!hasBackend()) return;

  let released;
  let refunded;
  try {
    [released, refunded] = await Promise.all([
      getSettledUnpaidEscrows(),
      getUnpaidRefundEscrows(),
    ]);
  } catch (err) {
    return console.error('[recovery] query failed:', err.message);
  }

  // Released escrows may predate the ledger; retry them the legacy way. The
  // ledger still prevents duplicate sends for rows created after this deploy.
  for (const row of released) {
    try {
      const plans = await planReleasePayouts(row);
      await executePayoutPlan(row.escrow_id, plans);
      console.log(`[recovery] release payout settled for ${row.escrow_id}`);
    } catch (err) {
      console.warn(`[recovery] release payout failed for ${row.escrow_id}: ${err.message}`);
    }
  }

  // Refunded/canceled escrows are only retried when ledger rows exist. Without
  // a ledger we cannot tell which funders were already paid, so a blind retry
  // could double-pay.
  for (const row of refunded) {
    try {
      const ledger = await getPayoutsForEscrow(row.escrow_id);
      if (ledger.length === 0) continue;
      const plans = await planRefundPayouts(row, row.state === 'canceled' ? 'cancel-refund' : 'refund');
      await executePayoutPlan(row.escrow_id, plans);
      console.log(`[recovery] refund payout settled for ${row.escrow_id}`);
    } catch (err) {
      console.warn(`[recovery] refund payout failed for ${row.escrow_id}: ${err.message}`);
    }
  }
}

async function cleanupZombieEscrows() {
  if (!hasBackend()) return;
  const { getExpiredPendingEscrows } = require('./services/supabase');
  let dead;
  try { dead = await getExpiredPendingEscrows(); }
  catch { return; }
  for (const row of dead) {
    try { await escrow.cancel({ escrowId: row.escrow_id, authPubkey: row.creator_pubkey }); }
    catch (err) { console.warn(`[cron] funding-timeout cancellation failed for ${row.escrow_id}: ${err.message}`); }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Startup
// ─────────────────────────────────────────────────────────────────────────────

let _initStarted = false;
let _initDone = false;
async function init() {
  if (_initDone) return;
  if (_initStarted) return;
  _initStarted = true;
  console.log('[startup] Environment validated ✓');
  console.log(`[startup] Service interface: ${config.SERVICE_INTERFACE}`);
  console.log(`[startup] Contract base URL: ${config.CONTRACT_BASE_URL}`);
  console.log(`[startup] Accepted models:  ${config.ACCEPTED_FUNDING_MODELS.join(', ')}`);
  console.log(`[startup] Release decisions: ${config.ACCEPTED_RELEASE_DECISIONS.join(', ')}`);
  console.log(`[startup] Backend configured: ${hasBackend()}`);

  if (hasBackend()) {
    const { initBlink } = require('./services/blink');
    try {
      await initBlink();
      await recoverPendingPayouts();
    } catch (err) {
      console.warn(`[startup] Backend init failed: ${err.message}`);
    }

    cron.schedule('*/5 * * * *', recoverPendingPayouts);
    cron.schedule('0 0 * * *', cleanupZombieEscrows);
    console.log('[startup] Cron jobs scheduled.');
  } else {
    console.log('[startup] Skipping backend init (credentials blank). Descriptor + schema are still served.');
  }
  _initDone = true;
}

module.exports = { app, init };

if (require.main === module) {
  init().then(() => {
    app.listen(config.PORT, () => {
      console.log(`[startup] Express listening on port ${config.PORT}`);
      console.log(`[startup] Descriptor:  ${config.SERVICE_ENDPOINT}/descriptor`);
      console.log(`[startup] Interface:   ${config.CONTRACT_BASE_URL}/interface`);
      console.log(`[startup] OpenAPI:     ${config.CONTRACT_BASE_URL}/openapi.json`);
      console.log('[startup] Service ready. ⚡');
    });
  }).catch((err) => {
    console.error('[startup] FATAL:', err.message);
    process.exit(1);
  });
}
