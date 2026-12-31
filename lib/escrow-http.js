'use strict';

/**
 * HTTPS handlers for pontmore/escrow-http@1.
 * Paths are relative to the contract OpenAPI servers[0].url.
 */

const fs = require('fs');
const path = require('path');
const { config, hasLightning, hasStore } = require('../config/env');
const { requireNostrAuth } = require('./nostr-auth');
const { ContractError, sendContractError } = require('./contract-error');
const {
  CONTRACT,
  REQUIRED_CAPABILITIES,
  OPTIONAL_CAPABILITIES,
  FUNDING_CAPABILITIES,
  PAYOUT_CAPABILITIES,
  NETWORKS,
  PROFILE,
  FUNDING_BOLT11,
  isAdvertised,
} = require('./capabilities');
const { satAmount, signQuote, envelopeDigest } = require('./quote');
const pip01 = require('./pip01');
const pip02 = require('./pip02');
const swapProfile = require('./swap-profile');
const coordination = require('../services/coordination');
const contractStore = require('../services/contract-store');
const blink = require('../services/blink');
const custody = require('./custody');

const HEX64 = /^[0-9a-f]{64}$/;
const SAT_VALUE = /^[1-9][0-9]*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function descriptorDocument() {
  const descriptorPath = path.join(__dirname, '..', 'public', 'descriptor.json');
  const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
  if (descriptor.service && descriptor.service.schema) {
    descriptor.service.schema.url = config.SCHEMA_URL;
  }
  return descriptor;
}

function interfaceDocument() {
  const escrowPubkey = custody.operatorPubkey();
  if (!escrowPubkey) {
    throw new ContractError('unavailable', 'escrow identity is not configured');
  }
  return {
    contract: CONTRACT,
    base_url: config.CONTRACT_BASE_URL,
    auth: 'nip98',
    escrow_pubkey: escrowPubkey,
    networks: [...NETWORKS],
    required_capabilities: [...REQUIRED_CAPABILITIES],
    optional_capabilities: [...OPTIONAL_CAPABILITIES],
  };
}

function openApiDocument() {
  const schemaPath = path.join(__dirname, '..', 'public', 'openapi.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  if (Array.isArray(schema.servers) && schema.servers.length > 0) {
    schema.servers[0].url = config.CONTRACT_BASE_URL;
  }
  return schema;
}

function requireContractStore(req, res, next) {
  if (!hasStore()) {
    return sendContractError(res, new ContractError('unavailable', 'coordination store is not configured'));
  }
  next();
}

function requireLightning(req, res, next) {
  if (!hasLightning()) {
    return sendContractError(res, new ContractError('unavailable', 'Lightning backend is not configured'));
  }
  next();
}

function contractAuth(req, res, next) {
  req.contractAuth = true;
  return requireNostrAuth(req, res, next);
}

function boundPubkeys(root) {
  const keys = new Set();
  for (const pubkeys of Object.values(root.roleMap || {})) {
    for (const pk of pubkeys) keys.add(pk);
  }
  return keys;
}

function swapRoles(root) {
  const econ = swapProfile.deriveEconomicRoles(root.content.terms);
  return {
    funder: swapProfile.resolveRole(root, econ.bitcoinProvider),
    settlementRecipient: swapProfile.resolveRole(root, econ.bitcoinRecipient),
    refundRecipient: swapProfile.resolveRole(root, econ.bitcoinProvider),
  };
}

async function statusObject(coordinationId) {
  const progressed = await custody.progress(coordinationId);
  if (!progressed) return null;
  const { loaded, custody: row } = progressed;
  return {
    coordination_id: coordinationId,
    profile: loaded.rootRow.profile,
    state: custody.publicState(loaded.stateResult),
    funding: custody.fundingView(row, loaded.stateResult.state),
    payout_set: Boolean(row?.payout_target),
    terminal: Boolean(loaded.stateResult.terminal),
    forked: Boolean(loaded.rootRow.forked),
    escrow_pubkey: custody.operatorPubkey(),
  };
}

async function loadAuthorized(coordinationId, authPubkey, { roles } = {}) {
  if (!HEX64.test(coordinationId)) {
    throw new ContractError('invalid_request', 'coordination_id must be a 64-character hex event id');
  }
  const loaded = await custody.loadChain(coordinationId);
  if (!loaded || !loaded.root) {
    throw new ContractError('not_found', 'coordination not found', coordinationId);
  }
  const allowed = roles || boundPubkeys(loaded.root);
  if (!allowed.has(authPubkey)) {
    throw new ContractError('forbidden', 'caller is not authorized for this operation', coordinationId);
  }
  return loaded;
}

function parseQuoteRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError('invalid_request', 'quote request must be a JSON object');
  }
  const allowed = new Set([
    'profile', 'network', 'amount', 'funding_capability', 'payout_capability', 'terms_digest', 'direction',
  ]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new ContractError('invalid_request', `unexpected field "${key}"`);
  }
  if (body.profile !== PROFILE) {
    throw new ContractError('invalid_request', 'profile must be pontmore/swap@1');
  }
  if (!NETWORKS.includes(body.network)) {
    throw new ContractError('invalid_request', 'network is not declared by this escrow');
  }
  if (!body.amount || body.amount.unit !== 'sat' || !SAT_VALUE.test(String(body.amount.value || ''))) {
    throw new ContractError('invalid_request', 'amount must be a positive satoshi amount object');
  }
  if (!FUNDING_CAPABILITIES.has(body.funding_capability) || !isAdvertised(body.funding_capability)) {
    throw new ContractError('unsupported_capability', 'funding capability is not advertised');
  }
  if (!PAYOUT_CAPABILITIES.has(body.payout_capability) || !isAdvertised(body.payout_capability)) {
    throw new ContractError('unsupported_capability', 'payout capability is not advertised');
  }
  if (body.direction !== 'fiat_to_btc' && body.direction !== 'btc_to_fiat') {
    throw new ContractError('invalid_request', 'direction is required for pontmore/swap@1');
  }
  if (body.terms_digest !== undefined && !DIGEST.test(body.terms_digest)) {
    throw new ContractError('invalid_request', 'terms_digest must be a sha256: digest');
  }
  return body;
}

async function handleGetQuote(req, res) {
  let digest = req.params.digest;
  if (typeof digest === 'string' && digest.startsWith('sha256:')) {
    digest = digest.slice('sha256:'.length);
  }
  if (!HEX64.test(digest || '')) {
    throw new ContractError('invalid_request', 'digest must be 64 lowercase hex characters');
  }
  const stored = await contractStore.getQuote(`sha256:${digest}`);
  if (!stored) {
    throw new ContractError('not_found', 'quote not found');
  }
  const now = Math.floor(Date.now() / 1000);
  if (stored.expires_at <= now) {
    throw new ContractError('quote_expired', 'quote has expired');
  }
  res.set('Content-Type', 'application/json');
  return res.status(200).send(stored.envelope_bytes);
}

async function handleQuote(req, res) {
  const body = parseQuoteRequest(req.body);
  const amountSats = Number(body.amount.value);
  if (!Number.isSafeInteger(amountSats) || amountSats < 1) {
    throw new ContractError('invalid_request', 'amount.value is too large');
  }
  const fees = custody.quoteEconomics(amountSats);
  const now = Math.floor(Date.now() / 1000);
  const quoteFields = {
    contract: CONTRACT,
    profile: body.profile,
    network: body.network,
    amount: satAmount(amountSats),
    funding_capability: body.funding_capability,
    payout_capability: body.payout_capability,
    gross: satAmount(fees.gross),
    operator_fee: satAmount(fees.operator_fee, { allowZero: true }),
    network_fee: satAmount(fees.network_fee, { allowZero: true }),
    payout: satAmount(fees.payout),
    fee_bearer: fees.fee_bearer,
    expires_at: now + config.QUOTE_TTL_SECONDS,
  };
  if (body.terms_digest) quoteFields.terms_digest = body.terms_digest;
  quoteFields.direction = body.direction;

  const signed = signQuote(quoteFields, custody.operatorPrivkey(), custody.operatorPubkey());
  await contractStore.saveQuote({
    digest: signed.commitment,
    envelope_bytes: signed.envelopeBytes.toString('utf8'),
    quote: signed.envelope.quote,
    pubkey: signed.envelope.pubkey,
    signature: signed.envelope.signature,
    expires_at: quoteFields.expires_at,
  });
  res.set('Content-Type', 'application/json');
  return res.status(200).send(signed.envelopeBytes);
}

function validateBindDescriptor(rootEvent, descriptorEvent) {
  const descResult = pip01.validateDescriptorEvent(descriptorEvent, { now: rootEvent.created_at });
  if (!descResult.valid) {
    const expired = descResult.errors.some((e) => /expired/i.test(e));
    throw new ContractError(
      expired ? 'descriptor_unselectable' : 'invalid_request',
      'referenced descriptor validation failed'
    );
  }
  const eEscrow = rootEvent.tags.find((t) => t[0] === 'e' && t[3] === 'escrow-version');
  const aEscrow = rootEvent.tags.find((t) => t[0] === 'a' && t[3] === 'escrow');
  if (!eEscrow || descriptorEvent.id !== eEscrow[1]) {
    throw new ContractError('invalid_request', 'descriptor_event id does not match the root');
  }
  const dTag = (descriptorEvent.tags || []).find((t) => t[0] === 'd');
  const expectedAddr = `30361:${descriptorEvent.pubkey}:${dTag?.[1]}`;
  if (!aEscrow || expectedAddr !== aEscrow[1]) {
    throw new ContractError('invalid_request', 'root a tag does not match descriptor_event address');
  }
  if (!Number.isInteger(descriptorEvent.created_at) || descriptorEvent.created_at > rootEvent.created_at) {
    throw new ContractError('invalid_request', 'descriptor_event must be created at or before the root');
  }
  const descriptor = descResult.descriptor;
  if (descriptor.escrow_type !== 'custodial_escrow') {
    throw new ContractError('invalid_request', 'descriptor escrow_type must be custodial_escrow');
  }
  if (!Array.isArray(descriptor.networks) || !descriptor.networks.includes('lightning')) {
    throw new ContractError('invalid_request', 'descriptor must advertise the lightning network');
  }
  if (!descriptor.service || !descriptor.service.schema) {
    throw new ContractError('invalid_request', 'descriptor must include service.schema');
  }
  if (!pip01.advertisesContract(descriptorEvent, descriptor)) {
    throw new ContractError('invalid_request', 'descriptor must advertise pontmore/escrow-http@1');
  }
  const schemaUrl = descriptor.service.schema.url;
  const legacyBase = descriptor.service.base_url;
  if (schemaUrl !== config.SCHEMA_URL && legacyBase !== config.CONTRACT_BASE_URL) {
    throw new ContractError('descriptor_unselectable', 'descriptor schema url does not match this service');
  }
  return descriptor;
}

async function handleBind(req, res) {
  const rootEvent = req.body?.root;
  const descriptorEvent = req.body?.descriptor_event;
  if (!rootEvent || typeof rootEvent !== 'object') {
    throw new ContractError('invalid_request', 'body must contain a signed root event');
  }
  if (!descriptorEvent || typeof descriptorEvent !== 'object') {
    throw new ContractError('invalid_request', 'body must contain a signed descriptor_event');
  }

  const rootResult = pip02.validateRoot(rootEvent, swapProfile);
  if (!rootResult.valid) {
    throw new ContractError('invalid_request', 'root validation failed');
  }

  const escrowPubkey = rootResult.root.roleMap['core/escrow']?.[0];
  if (escrowPubkey !== custody.operatorPubkey()) {
    throw new ContractError('forbidden', 'bound core/escrow pubkey does not match this service');
  }
  if (descriptorEvent.pubkey !== escrowPubkey) {
    throw new ContractError('forbidden', 'descriptor_event was not created by the bound core/escrow');
  }
  if (!boundPubkeys(rootResult.root).has(req.authPubkey)) {
    throw new ContractError('forbidden', 'caller is not bound by the root');
  }

  validateBindDescriptor(rootEvent, descriptorEvent);

  const existing = await coordination.getRoot(rootEvent.id);
  if (existing) {
    const status = await statusObject(rootEvent.id);
    return res.json(status);
  }

  const quoteCommit = rootResult.root.content.commitments?.quote;
  if (!quoteCommit || quoteCommit.algorithm !== 'sha256-bytes@1' || !DIGEST.test(quoteCommit.digest || '')) {
    throw new ContractError('invalid_request', 'root must bind commitments.quote with sha256-bytes@1');
  }
  const storedQuote = await contractStore.getQuote(quoteCommit.digest);
  if (!storedQuote) {
    throw new ContractError('quote_expired', 'accepted quote is unknown to this service');
  }
  const now = Math.floor(Date.now() / 1000);
  if (storedQuote.expires_at <= now) {
    throw new ContractError('quote_expired', 'accepted quote has expired');
  }
  const terms = rootResult.root.content.terms;
  if (storedQuote.quote.amount.value !== terms.bitcoin.amount
    || storedQuote.quote.network !== terms.bitcoin.network
    || storedQuote.quote.direction !== terms.direction
    || storedQuote.quote.profile !== rootResult.root.content.profile) {
    throw new ContractError('quote_expired', 'accepted quote does not match the coordination terms');
  }
  if (envelopeDigest(storedQuote.envelope_bytes) !== quoteCommit.digest) {
    throw new ContractError('quote_expired', 'accepted quote digest does not match stored envelope bytes');
  }

  const eEscrow = rootEvent.tags.find((t) => t[0] === 'e' && t[3] === 'escrow-version');
  const aEscrow = rootEvent.tags.find((t) => t[0] === 'a' && t[3] === 'escrow');
  await coordination.storeRoot(rootEvent, {
    content: rootResult.root.content,
    escrowDescriptorId: eEscrow[1],
    escrowDescriptorAddr: aEscrow[1],
  });
  await contractStore.saveCustody({
    ...custody.emptyCustody(rootEvent.id, storedQuote),
    quote_digest: storedQuote.digest,
    funding_capability: storedQuote.quote.funding_capability,
    payout_capability: storedQuote.quote.payout_capability,
  });

  const status = await statusObject(rootEvent.id);
  return res.json(status);
}

async function handleStatus(req, res) {
  await loadAuthorized(req.params.coordination_id, req.authPubkey);
  const status = await statusObject(req.params.coordination_id);
  return res.json(status);
}

async function appendClientAction(coordinationId, event) {
  const loaded = await custody.loadChain(coordinationId);
  if (!loaded) throw new ContractError('not_found', 'coordination not found', coordinationId);
  if (loaded.rootRow.forked) {
    throw new ContractError('conflict', 'coordination is forked', coordinationId);
  }

  const existingActions = await coordination.listActions(coordinationId);
  if (existingActions.some((a) => a.action_id === event.id)) {
    return statusObject(coordinationId);
  }

  const rootParsed = pip02.validateRoot(loaded.rootRow.raw_event, swapProfile);
  const prevRef = (event.tags || []).find((t) => t[0] === 'e' && t[3] === 'prev');
  const prevId = prevRef?.[1];
  if (!prevId) throw new ContractError('invalid_request', 'action must contain a prev reference', coordinationId);

  const structural = pip02.validateAction(event, rootParsed.root, prevId);
  if (!structural.valid) {
    throw new ContractError('invalid_request', 'action validation failed', coordinationId);
  }

  const actionType = structural.action.actionType;
  if (['core/secure', 'core/settle', 'core/refund'].includes(actionType)
    && event.pubkey !== custody.operatorPubkey()) {
    throw new ContractError('forbidden', 'only the bound escrow may publish this action', coordinationId);
  }
  if (actionType === 'core/secure') {
    const row = await contractStore.getCustody(coordinationId);
    await custody.observeFunding(row || {});
    const fresh = await contractStore.getCustody(coordinationId);
    if (!fresh?.funded) {
      throw new ContractError('conflict', 'security condition is not yet satisfied', coordinationId);
    }
  }
  if (actionType === 'core/settle') {
    const row = await contractStore.getCustody(coordinationId);
    if (!row?.payout_target) {
      throw new ContractError('conflict', 'payout target is required before settlement', coordinationId);
    }
  }

  const expectedPrev = loaded.rootRow.chain_tip || coordinationId;
  const knownIds = new Set([coordinationId, ...existingActions.map((a) => a.action_id)]);
  if (!knownIds.has(prevId)) {
    throw new ContractError('invalid_request', 'action prev reference is out of order', coordinationId);
  }

  if (prevId !== expectedPrev) {
    const appended = await coordination.appendAction(event, {
      coordinationId,
      actionType,
      prevId,
      content: structural.action.content,
      data: structural.action.data,
    });
    if (appended.status === 'duplicate') return statusObject(coordinationId);
    throw new ContractError('conflict', 'coordination forked', coordinationId);
  }

  const actionEvents = loaded.chain.actions.map((a) => a.raw_event).concat([event]);
  const stateResult = pip02.validateChain(loaded.rootRow.raw_event, actionEvents, swapProfile);
  if (!stateResult.valid) {
    throw new ContractError('conflict', 'action rejected by kernel invariants or authorization', coordinationId);
  }

  const appended = await coordination.appendAction(event, {
    coordinationId,
    actionType,
    prevId,
    content: structural.action.content,
    data: structural.action.data,
  });
  if (appended.status === 'duplicate') return statusObject(coordinationId);
  if (appended.status === 'fork' || appended.status === 'forked') {
    throw new ContractError('conflict', 'coordination forked', coordinationId);
  }
  if (appended.status === 'not_found') {
    throw new ContractError('not_found', 'coordination not found', coordinationId);
  }

  await coordination.updateState(coordinationId, stateResult.state);
  return statusObject(coordinationId);
}

async function handleAction(req, res) {
  const coordinationId = req.params.coordination_id;
  await loadAuthorized(coordinationId, req.authPubkey);
  const event = req.body?.event;
  if (!event || typeof event !== 'object') {
    throw new ContractError('invalid_request', 'body must contain a signed action event', coordinationId);
  }
  const status = await appendClientAction(coordinationId, event);
  return res.json(status);
}

async function handleFundingInstructions(req, res) {
  const coordinationId = req.params.coordination_id;
  const loaded = await loadAuthorized(coordinationId, req.authPubkey, {
    roles: null,
  });
  const roles = swapRoles(loaded.root);
  if (req.authPubkey !== roles.funder) {
    throw new ContractError('forbidden', 'caller is not the funding participant', coordinationId);
  }

  await custody.progress(coordinationId);
  const fresh = await custody.loadChain(coordinationId);
  const state = fresh.stateResult.state;
  if (fresh.rootRow.forked || state === 'disputed') {
    throw new ContractError('conflict', 'funding instructions are frozen', coordinationId);
  }
  if (state === 'proposed' || state === 'bound') {
    throw new ContractError('conflict', 'funding instructions are available after acceptance', coordinationId);
  }
  if (['declined', 'cancelled', 'expired', 'settled', 'refunded'].includes(state) || fresh.stateResult.terminal) {
    throw new ContractError('conflict', 'coordination is no longer fundable', coordinationId);
  }

  const deadline = fresh.root.content.terms.deadlines.fiat_pay_by;
  const now = Math.floor(Date.now() / 1000);
  if (now >= deadline) {
    throw new ContractError('conflict', 'funding deadline has elapsed', coordinationId);
  }

  let row = await contractStore.getCustody(coordinationId);
  const quote = row?.quote_digest ? await contractStore.getQuote(row.quote_digest) : null;
  if (!quote) throw new ContractError('unavailable', 'bound quote is missing', coordinationId);

  if (!row.invoice) {
    const invoice = await blink.createLightningInvoice({
      amountSats: Number(quote.quote.gross.value),
      memo: `pontmore ${coordinationId.slice(0, 12)}`,
    });
    row.invoice = invoice.paymentRequest;
    row.payment_hash = invoice.paymentHash;
    row.invoice_expires_at = deadline;
    await contractStore.saveCustody(row);
  }

  return res.json({
    coordination_id: coordinationId,
    capability: FUNDING_BOLT11,
    expires_at: row.invoice_expires_at || deadline,
    amount: quote.quote.gross,
    instruction: {
      invoice: row.invoice,
      payment_hash: row.payment_hash,
    },
  });
}

async function handleFundingSubmit(req, res) {
  const coordinationId = req.params.coordination_id;
  const loaded = await loadAuthorized(coordinationId, req.authPubkey);
  const roles = swapRoles(loaded.root);
  if (req.authPubkey !== roles.funder) {
    throw new ContractError('forbidden', 'caller is not the funding participant', coordinationId);
  }
  const capability = req.body?.capability;
  if (capability && capability !== FUNDING_BOLT11) {
    throw new ContractError('unsupported_capability', 'funding capability is not advertised', coordinationId);
  }
  // BOLT11 funding is observed by the service; a submit call returns current status.
  const status = await statusObject(coordinationId);
  return res.json(status);
}

async function handlePayout(req, res) {
  const coordinationId = req.params.coordination_id;
  const loaded = await loadAuthorized(coordinationId, req.authPubkey);
  if (loaded.rootRow.forked || loaded.stateResult.state === 'disputed') {
    throw new ContractError('conflict', 'payout target cannot be set while frozen', coordinationId);
  }
  const roles = swapRoles(loaded.root);
  const capability = req.body?.capability;
  if (!PAYOUT_CAPABILITIES.has(capability) || !isAdvertised(capability)) {
    throw new ContractError('unsupported_capability', 'payout capability is not advertised', coordinationId);
  }
  const accepted = custody.validatePayoutTarget(capability, req.body?.target);

  let row = await contractStore.getCustody(coordinationId);
  if (!row) {
    row = custody.emptyCustody(coordinationId, null);
  }

  if (req.authPubkey === roles.settlementRecipient) {
    if (row.payout_target) {
      if (custody.sameTarget(row.payout_target, accepted)) {
        return res.status(204).end();
      }
      throw new ContractError('conflict', 'payout target is immutable', coordinationId);
    }
    row.payout_target = accepted;
    await contractStore.saveCustody(row);
    await custody.progress(coordinationId);
    return res.status(204).end();
  }

  // Backward compatible: earlier revisions of this service accepted a refund
  // destination on PUT .../payout from the Bitcoin provider. Keep that path
  // working for clients already using it. New clients use PUT .../refund-target.
  if (req.authPubkey === roles.refundRecipient) {
    return acceptRefundTarget(res, coordinationId, row, accepted);
  }

  throw new ContractError('forbidden', 'caller is not the settlement recipient', coordinationId);
}

async function acceptRefundTarget(res, coordinationId, row, accepted) {
  if (row.refund_target) {
    if (custody.sameTarget(row.refund_target, accepted)) {
      return res.status(204).end();
    }
    throw new ContractError('conflict', 'refund target is immutable', coordinationId);
  }
  row.refund_target = accepted;
  await contractStore.saveCustody(row);
  await custody.progress(coordinationId);
  return res.status(204).end();
}

async function handleRefundTarget(req, res) {
  const coordinationId = req.params.coordination_id;
  const loaded = await loadAuthorized(coordinationId, req.authPubkey);
  if (loaded.rootRow.forked || loaded.stateResult.state === 'disputed') {
    throw new ContractError('conflict', 'refund target cannot be set while frozen', coordinationId);
  }
  const roles = swapRoles(loaded.root);
  if (req.authPubkey !== roles.refundRecipient) {
    throw new ContractError('forbidden', 'caller is not the refund participant', coordinationId);
  }
  const capability = req.body?.capability;
  if (!PAYOUT_CAPABILITIES.has(capability) || !isAdvertised(capability)) {
    throw new ContractError('unsupported_capability', 'payout capability is not advertised', coordinationId);
  }
  const accepted = custody.validatePayoutTarget(capability, req.body?.target);
  let row = await contractStore.getCustody(coordinationId);
  if (!row) row = custody.emptyCustody(coordinationId, null);
  return acceptRefundTarget(res, coordinationId, row, accepted);
}

async function handleRecovery(req, res) {
  const coordinationId = req.params.coordination_id;
  const loaded = await loadAuthorized(coordinationId, req.authPubkey);
  const roles = swapRoles(loaded.root);
  if (req.authPubkey !== roles.refundRecipient) {
    throw new ContractError('forbidden', 'caller is not the recovery participant', coordinationId);
  }

  await custody.progress(coordinationId);
  const fresh = await custody.loadChain(coordinationId);
  const row = await contractStore.getCustody(coordinationId);
  const state = fresh.stateResult.state;

  if (fresh.rootRow.forked || state === 'disputed') {
    throw new ContractError('conflict', 'recovery material is withheld while frozen', coordinationId);
  }

  const expiredOrCancelled = ['cancelled', 'expired', 'declined'].includes(state);
  const kind = expiredOrCancelled ? 'expiry_recovery' : 'authorized_refund';

  if (state === 'refunded' || row?.refund_status === 'sent') {
    return res.json({
      coordination_id: coordinationId,
      kind: expiredOrCancelled ? 'expiry_recovery' : 'authorized_refund',
      status: 'delivered',
      capability: row?.refund_target?.capability || PAYOUT_CAPABILITIES.values().next().value,
    });
  }

  if (state === 'refund_authorized' || (expiredOrCancelled && row?.funded)) {
    return res.json({
      coordination_id: coordinationId,
      kind,
      status: 'pending',
    });
  }

  return res.json({
    coordination_id: coordinationId,
    kind: expiredOrCancelled ? 'expiry_recovery' : 'authorized_refund',
    status: 'pending',
  });
}

function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      sendContractError(res, err);
    }
  };
}

function mount(app, prefix) {
  app.get(`${prefix}/interface`, wrap(async (_req, res) => {
    res.json(interfaceDocument());
  }));
  app.get(`${prefix}/openapi.json`, (_req, res) => {
    res.json(openApiDocument());
  });
  app.get(`${prefix}/descriptor`, (_req, res) => {
    res.json(descriptorDocument());
  });

  app.post(`${prefix}/quotes`, requireContractStore, contractAuth, wrap(handleQuote));
  app.get(`${prefix}/quotes/:digest`, requireContractStore, contractAuth, wrap(handleGetQuote));
  app.post(`${prefix}/coordinations`, requireContractStore, contractAuth, wrap(handleBind));
  app.get(`${prefix}/coordinations/:coordination_id`, requireContractStore, contractAuth, wrap(handleStatus));
  app.post(`${prefix}/coordinations/:coordination_id/actions`, requireContractStore, contractAuth, wrap(handleAction));
  app.get(`${prefix}/coordinations/:coordination_id/funding-instructions`, requireContractStore, requireLightning, contractAuth, wrap(handleFundingInstructions));
  app.post(`${prefix}/coordinations/:coordination_id/funding`, requireContractStore, contractAuth, wrap(handleFundingSubmit));
  app.put(`${prefix}/coordinations/:coordination_id/payout`, requireContractStore, contractAuth, wrap(handlePayout));
  app.put(`${prefix}/coordinations/:coordination_id/refund-target`, requireContractStore, contractAuth, wrap(handleRefundTarget));
  app.get(`${prefix}/coordinations/:coordination_id/recovery`, requireContractStore, contractAuth, wrap(handleRecovery));
}

module.exports = {
  mount,
  descriptorDocument,
  interfaceDocument,
  openApiDocument,
};
