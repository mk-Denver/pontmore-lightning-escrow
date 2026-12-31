'use strict';

/**
 * Contract tests for pontmore/escrow-http@1.
 * Uses the in-memory store and mock Lightning backend.
 */

process.env.ESCROW_STORE = 'memory';
process.env.LIGHTNING_BACKEND = 'mock';
process.env.PLATFORM_FEE_PERCENTAGE = '0.02';
process.env.ROUTING_FEE_SATS = '14';
process.env.QUOTE_TTL_SECONDS = '900';
process.env.SERVICE_BASE_URL = 'http://127.0.0.1:34567';
process.env.PORT = '34567';
process.env.OPERATOR_NSEC = '11'.repeat(32);

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { schnorr } = require('@noble/curves/secp256k1');
const { sha256 } = require('@noble/hashes/sha256');

const { getPubkey, signEvent } = require('../lib/nostr-event');
const { verifySignedQuote, envelopeDigest } = require('../lib/quote');
const blinkMock = require('../services/blink-mock');

const OPERATOR_PRIV = process.env.OPERATOR_NSEC;
const OPERATOR_PUB = getPubkey(OPERATOR_PRIV);
process.env.OPERATOR_PUBKEY = OPERATOR_PUB;

const AGENT_PRIV = '22'.repeat(32);
const CUSTOMER_PRIV = '33'.repeat(32);
const RESOLVER_PRIV = '44'.repeat(32);
const AGENT_PUB = getPubkey(AGENT_PRIV);
const CUSTOMER_PUB = getPubkey(CUSTOMER_PRIV);
const RESOLVER_PUB = getPubkey(RESOLVER_PRIV);

const BASE = process.env.SERVICE_BASE_URL;
const PREFIX = '/pontmore/escrow-http/v1';

let server;

function hex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function nip98(priv, url, method, body) {
  const pubkey = getPubkey(priv);
  const tags = [
    ['u', url],
    ['method', method.toUpperCase()],
  ];
  if (body) tags.push(['payload', hex(sha256(Buffer.from(body)))]);
  const event = signEvent({
    kind: 27235,
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: `${Date.now()}-${Math.random()}`,
  }, priv);
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
}

async function request(method, path, { priv, body, headers } = {}) {
  const url = `${BASE}${path}`;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(url, {
    method,
    headers: {
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
      ...(priv ? { Authorization: nip98(priv, url, method, payload) } : {}),
      ...headers,
    },
    body: payload,
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = text; }
  }
  return { status: res.status, json, text, headers: res.headers };
}

function futureDeadlines() {
  const now = Math.floor(Date.now() / 1000);
  return {
    expires_at: now + 3600,
    fiat_pay_by: now + 7200,
    fiat_confirm_by: now + 10800,
  };
}

async function signedDescriptor() {
  const served = await request('GET', `${PREFIX}/descriptor`);
  assert.equal(served.status, 200);
  return signEvent({
    kind: 30361,
    pubkey: OPERATOR_PUB,
    created_at: Math.floor(Date.now() / 1000) - 5,
    tags: [
      ['d', 'escrow'],
      ['t', 'pontmore-network:lightning'],
      ['t', 'pontmore-contract:pontmore/escrow-http@1'],
    ],
    content: JSON.stringify(served.json),
  }, OPERATOR_PRIV);
}

async function createQuote(direction = 'fiat_to_btc') {
  const res = await request('POST', `${PREFIX}/quotes`, {
    priv: CUSTOMER_PRIV,
    body: {
      profile: 'pontmore/swap@1',
      network: 'lightning',
      amount: { value: '60000', unit: 'sat' },
      funding_capability: 'pontmore/funding-bolt11@1',
      payout_capability: 'pontmore/payout-lightning-address@1',
      direction,
    },
  });
  assert.equal(res.status, 200, res.text);
  return { envelope: res.json, bytes: res.text, digest: envelopeDigest(res.text) };
}

async function bindSwap({ direction = 'fiat_to_btc', proposerPriv = CUSTOMER_PRIV } = {}) {
  const quote = await createQuote(direction);
  const descriptor = await signedDescriptor();
  const deadlines = futureDeadlines();
  const proposerPub = getPubkey(proposerPriv);
  const root = signEvent({
    kind: 7300,
    pubkey: proposerPub,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['p', AGENT_PUB, '', 'swap/agent'],
      ['p', CUSTOMER_PUB, '', 'swap/customer'],
      ['p', OPERATOR_PUB, '', 'core/escrow'],
      ['p', RESOLVER_PUB, '', 'core/resolver'],
      ['e', descriptor.id, '', 'escrow-version'],
      ['a', `30361:${OPERATOR_PUB}:escrow`, '', 'escrow'],
    ],
    content: JSON.stringify({
      version: 2,
      profile: 'pontmore/swap@1',
      terms: {
        direction,
        fiat: { currency: 'KES', amount: '1000' },
        bitcoin: { amount: '60000', unit: 'sat', network: 'lightning' },
        payment_channel: 'mpesa-ke-kes@1',
        deadlines: {
          fiat_pay_by: deadlines.fiat_pay_by,
          fiat_confirm_by: deadlines.fiat_confirm_by,
        },
      },
      expires_at: deadlines.expires_at,
      commitments: {
        quote: { algorithm: 'sha256-bytes@1', digest: quote.digest },
      },
    }),
  }, proposerPriv);

  const bind = await request('POST', `${PREFIX}/coordinations`, {
    priv: proposerPriv,
    body: { root, descriptor_event: descriptor },
  });
  return { quote, descriptor, root, bind, deadlines };
}

function actionEvent({ priv, coordinationId, prevId, action, data }) {
  const content = { version: 2, action };
  if (data) content.data = data;
  return signEvent({
    kind: 7301,
    pubkey: getPubkey(priv),
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['e', coordinationId, '', 'root'],
      ['e', prevId, '', 'prev'],
    ],
    content: JSON.stringify(content),
  }, priv);
}

async function submitAction(priv, coordinationId, prevId, action, data) {
  const event = actionEvent({ priv, coordinationId, prevId, action, data });
  const res = await request('POST', `${PREFIX}/coordinations/${coordinationId}/actions`, {
    priv,
    body: { event },
  });
  return { event, res };
}

before(async () => {
  const { app, init } = require('../server');
  await init();
  await new Promise((resolve) => {
    server = app.listen(34567, '127.0.0.1', resolve);
  });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

describe('public discovery', () => {
  it('serves interface, openapi, and a contract descriptor without auth', async () => {
    const iface = await request('GET', `${PREFIX}/interface`);
    assert.equal(iface.status, 200);
    assert.equal(iface.json.contract, 'pontmore/escrow-http@1');
    assert.equal(iface.json.auth, 'nip98');
    assert.equal(iface.json.escrow_pubkey, OPERATOR_PUB);
    assert.equal(iface.json.base_url, `${BASE}${PREFIX}`);
    assert.ok(iface.json.required_capabilities.includes('pontmore/funding-bolt11@1'));
    assert.ok(iface.json.required_capabilities.includes('pontmore/payout-lightning-address@1'));

    const schema = await request('GET', `${PREFIX}/openapi.json`);
    assert.equal(schema.status, 200);
    assert.equal(schema.json.openapi, '3.1.0');
    assert.equal(schema.json.servers[0].url, `${BASE}${PREFIX}`);
    assert.equal(schema.json['x-pontmore-contract'], 'pontmore/escrow-http@1');
    for (const path of [
      '/interface', '/openapi.json', '/quotes', '/quotes/{digest}', '/coordinations',
      '/coordinations/{coordination_id}',
      '/coordinations/{coordination_id}/actions',
      '/coordinations/{coordination_id}/funding-instructions',
      '/coordinations/{coordination_id}/funding',
      '/coordinations/{coordination_id}/payout',
      '/coordinations/{coordination_id}/refund-target',
      '/coordinations/{coordination_id}/recovery',
    ]) {
      assert.ok(schema.json.paths[path], `missing path ${path}`);
    }

    const descriptor = await request('GET', `${PREFIX}/descriptor`);
    assert.equal(descriptor.json.version, 1);
    assert.equal(descriptor.json.escrow_type, 'custodial_escrow');
    assert.deepEqual(descriptor.json.networks, ['lightning']);
    assert.equal(typeof descriptor.json.expires_at, 'number');
    assert.deepEqual(Object.keys(descriptor.json.service), ['schema']);
    assert.equal(descriptor.json.service.schema.type, 'openapi');
    assert.equal(descriptor.json.service.schema.url, `${BASE}${PREFIX}/openapi.json`);
    assert.equal(descriptor.json.service.contract, undefined);
    assert.equal(iface.json.base_url, `${BASE}${PREFIX}`);
    assert.equal(iface.json.auth, 'nip98');
  });
});

describe('auth and quotes', () => {
  it('rejects quotes without NIP-98 using the contract error object', async () => {
    const res = await request('POST', `${PREFIX}/quotes`, {
      body: {
        profile: 'pontmore/swap@1',
        network: 'lightning',
        amount: { value: '60000', unit: 'sat' },
        funding_capability: 'pontmore/funding-bolt11@1',
        payout_capability: 'pontmore/payout-lightning-address@1',
        direction: 'fiat_to_btc',
      },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.code, 'unauthorized');
    assert.equal(res.json.retryable, false);
    assert.equal(res.json.coordination_id, null);
  });

  it('issues a signed exact quote and rejects an unadvertised capability', async () => {
    const quote = await createQuote();
    assert.equal(verifySignedQuote(quote.envelope), true);
    assert.equal(quote.envelope.pubkey, OPERATOR_PUB);
    assert.equal(quote.envelope.quote.gross.value, '61200');
    assert.equal(quote.envelope.quote.operator_fee.value, '1200');
    assert.equal(quote.envelope.quote.network_fee.value, '14');
    assert.equal(quote.envelope.quote.payout.value, '59986');
    assert.equal(quote.envelope.quote.fee_bearer, 'funder');

    const bad = await request('POST', `${PREFIX}/quotes`, {
      priv: CUSTOMER_PRIV,
      body: {
        profile: 'pontmore/swap@1',
        network: 'lightning',
        amount: { value: '60000', unit: 'sat' },
        funding_capability: 'pontmore/funding-cashu-p2pk@1',
        payout_capability: 'pontmore/payout-lightning-address@1',
        direction: 'fiat_to_btc',
      },
    });
    assert.equal(bad.status, 422);
    assert.equal(bad.json.code, 'unsupported_capability');
  });

  it('returns the exact signed quote envelope for GET /quotes/{digest}', async () => {
    const quote = await createQuote();
    const digest = quote.digest.slice('sha256:'.length);
    const fetched = await request('GET', `${PREFIX}/quotes/${digest}`, { priv: AGENT_PRIV });
    assert.equal(fetched.status, 200, fetched.text);
    assert.equal(fetched.text, quote.bytes);
    assert.equal(verifySignedQuote(fetched.json), true);

    const missing = await request('GET', `${PREFIX}/quotes/${'ab'.repeat(32)}`, { priv: AGENT_PRIV });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'not_found');
  });
});

describe('coordination lifecycle', () => {
  it('binds, funds, settles, and reports delivered recovery on refund', async () => {
    const { root, bind, descriptor } = await bindSwap();
    assert.equal(bind.status, 200, bind.text);
    assert.equal(bind.json.coordination_id, root.id);
    assert.equal(bind.json.state, 'bound');
    assert.equal(bind.json.funding, 'unfunded');
    assert.equal(bind.json.payout_set, false);
    assert.equal(bind.json.escrow_pubkey, OPERATOR_PUB);
    assert.equal(bind.json.invoice, undefined);

    const rebound = await request('POST', `${PREFIX}/coordinations`, {
      priv: AGENT_PRIV,
      body: { root, descriptor_event: descriptor },
    });
    assert.equal(rebound.status, 200, rebound.text);
    assert.equal(rebound.json.coordination_id, root.id);

    const stranger = await request('GET', `${PREFIX}/coordinations/${root.id}`, {
      priv: RESOLVER_PRIV,
    });
    // resolver is a bound authority, so status is allowed
    assert.equal(stranger.status, 200);

    const outsiderPriv = '55'.repeat(32);
    const forbidden = await request('GET', `${PREFIX}/coordinations/${root.id}`, {
      priv: outsiderPriv,
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json.code, 'forbidden');

    const earlyFund = await request('GET', `${PREFIX}/coordinations/${root.id}/funding-instructions`, {
      priv: AGENT_PRIV,
    });
    assert.equal(earlyFund.status, 409);

    const accept = await submitAction(AGENT_PRIV, root.id, root.id, 'core/accept');
    assert.equal(accept.res.status, 200, accept.res.text);
    assert.equal(accept.res.json.state, 'accepted');

    const retry = await request('POST', `${PREFIX}/coordinations/${root.id}/actions`, {
      priv: AGENT_PRIV,
      body: { event: accept.event },
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.state, 'accepted');

    const customerFund = await request('GET', `${PREFIX}/coordinations/${root.id}/funding-instructions`, {
      priv: CUSTOMER_PRIV,
    });
    assert.equal(customerFund.status, 403);

    const instructions = await request('GET', `${PREFIX}/coordinations/${root.id}/funding-instructions`, {
      priv: AGENT_PRIV,
    });
    assert.equal(instructions.status, 200, instructions.text);
    assert.equal(instructions.json.capability, 'pontmore/funding-bolt11@1');
    assert.equal(instructions.json.amount.value, '61200');
    assert.ok(instructions.json.instruction.invoice);
    assert.match(instructions.json.instruction.payment_hash, /^[0-9a-f]{64}$/);

    const pending = await request('GET', `${PREFIX}/coordinations/${root.id}`, { priv: CUSTOMER_PRIV });
    assert.equal(pending.json.funding, 'pending');
    assert.equal(pending.json.instruction, undefined);

    blinkMock.markPaid(instructions.json.instruction.payment_hash);

    const secured = await request('GET', `${PREFIX}/coordinations/${root.id}`, { priv: CUSTOMER_PRIV });
    assert.equal(secured.status, 200);
    assert.equal(secured.json.state, 'secured');
    assert.equal(secured.json.funding, 'secured');

    let tip = (await coordinationTip(root.id));
    const fiatSent = await submitAction(CUSTOMER_PRIV, root.id, tip, 'swap/fiat_sent', {
      payment_reference: 'pay-1',
    });
    assert.equal(fiatSent.res.status, 200, fiatSent.res.text);
    assert.equal(fiatSent.res.json.state, 'fiat_sent');

    tip = fiatSent.event.id;
    const fiatConfirmed = await submitAction(AGENT_PRIV, root.id, tip, 'swap/fiat_confirmed', {
      payment_reference: 'pay-1',
    });
    assert.equal(fiatConfirmed.res.status, 200, fiatConfirmed.res.text);

    tip = fiatConfirmed.event.id;
    const authSettle = await submitAction(AGENT_PRIV, root.id, tip, 'core/authorize_settlement');
    assert.equal(authSettle.res.status, 200, authSettle.res.text);
    assert.equal(authSettle.res.json.state, 'settlement_authorized');

    const payout = await request('PUT', `${PREFIX}/coordinations/${root.id}/payout`, {
      priv: CUSTOMER_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'customer@example.com' },
      },
    });
    assert.equal(payout.status, 204, payout.text);

    const payoutRetry = await request('PUT', `${PREFIX}/coordinations/${root.id}/payout`, {
      priv: CUSTOMER_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'customer@example.com' },
      },
    });
    assert.equal(payoutRetry.status, 204);

    const payoutConflict = await request('PUT', `${PREFIX}/coordinations/${root.id}/payout`, {
      priv: CUSTOMER_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'other@example.com' },
      },
    });
    assert.equal(payoutConflict.status, 409);
    assert.equal(payoutConflict.json.code, 'conflict');

    const settled = await request('GET', `${PREFIX}/coordinations/${root.id}`, { priv: CUSTOMER_PRIV });
    assert.equal(settled.json.state, 'settled');
    assert.equal(settled.json.terminal, true);
    assert.equal(settled.json.payout_set, true);
  });

  it('refunds after authorize_refund and reports delivered recovery', async () => {
    const { root, bind, deadlines } = await bindSwap();
    assert.equal(bind.status, 200, bind.text);
    const accept = await submitAction(AGENT_PRIV, root.id, root.id, 'core/accept');
    assert.equal(accept.res.status, 200, accept.res.text);

    const instructions = await request('GET', `${PREFIX}/coordinations/${root.id}/funding-instructions`, {
      priv: AGENT_PRIV,
    });
    blinkMock.markPaid(instructions.json.instruction.payment_hash);
    const secured = await request('GET', `${PREFIX}/coordinations/${root.id}`, { priv: AGENT_PRIV });
    assert.equal(secured.json.state, 'secured');

    const refundTarget = await request('PUT', `${PREFIX}/coordinations/${root.id}/refund-target`, {
      priv: AGENT_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'agent@example.com' },
      },
    });
    assert.equal(refundTarget.status, 204, refundTarget.text);

    const refundRetry = await request('PUT', `${PREFIX}/coordinations/${root.id}/refund-target`, {
      priv: AGENT_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'agent@example.com' },
      },
    });
    assert.equal(refundRetry.status, 204);

    const refundConflict = await request('PUT', `${PREFIX}/coordinations/${root.id}/refund-target`, {
      priv: AGENT_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'other-agent@example.com' },
      },
    });
    assert.equal(refundConflict.status, 409);
    assert.equal(refundConflict.json.code, 'conflict');

    const customerRefund = await request('PUT', `${PREFIX}/coordinations/${root.id}/refund-target`, {
      priv: CUSTOMER_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'customer@example.com' },
      },
    });
    assert.equal(customerRefund.status, 403);

    // authorize_refund requires fiat_pay_by to have elapsed. Build a second
    // coordination whose deadline is already in the past after funding.
    const past = await bindSwap();
    assert.equal(past.bind.status, 200, past.bind.text);
    const pastAccept = await submitAction(AGENT_PRIV, past.root.id, past.root.id, 'core/accept');
    assert.equal(pastAccept.res.status, 200, pastAccept.res.text);
    const pastInstr = await request('GET', `${PREFIX}/coordinations/${past.root.id}/funding-instructions`, {
      priv: AGENT_PRIV,
    });
    blinkMock.markPaid(pastInstr.json.instruction.payment_hash);
    await request('GET', `${PREFIX}/coordinations/${past.root.id}`, { priv: AGENT_PRIV });

    await request('PUT', `${PREFIX}/coordinations/${past.root.id}/refund-target`, {
      priv: AGENT_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'agent@example.com' },
      },
    });

    // Directly submit authorize_refund with a created_at after fiat_pay_by by
    // rewriting the stored root deadline through a fresh coordination is hard;
    // instead sign the action with created_at after the deadline.
    const tip = (await coordinationTip(past.root.id));
    const refundAuth = signEvent({
      kind: 7301,
      pubkey: AGENT_PUB,
      created_at: past.deadlines.fiat_pay_by + 1,
      tags: [
        ['e', past.root.id, '', 'root'],
        ['e', tip, '', 'prev'],
      ],
      content: JSON.stringify({ version: 2, action: 'core/authorize_refund' }),
    }, AGENT_PRIV);
    const refundRes = await request('POST', `${PREFIX}/coordinations/${past.root.id}/actions`, {
      priv: AGENT_PRIV,
      body: { event: refundAuth },
    });
    assert.equal(refundRes.status, 200, refundRes.text);
    assert.equal(refundRes.json.state, 'refunded');

    const recovery = await request('GET', `${PREFIX}/coordinations/${past.root.id}/recovery`, {
      priv: AGENT_PRIV,
    });
    assert.equal(recovery.status, 200, recovery.text);
    assert.equal(recovery.json.kind, 'authorized_refund');
    assert.equal(recovery.json.status, 'delivered');
    assert.equal(recovery.json.material, undefined);

    const customerRecovery = await request('GET', `${PREFIX}/coordinations/${past.root.id}/recovery`, {
      priv: CUSTOMER_PRIV,
    });
    assert.equal(customerRecovery.status, 403);
  });
});

async function coordinationTip(coordinationId) {
  const coordination = require('../services/coordination');
  const root = await coordination.getRoot(coordinationId);
  return root.chain_tip;
}

describe('legacy surface', () => {
  it('still serves the original descriptor path and health check', async () => {
    const health = await request('GET', '/health');
    assert.equal(health.status, 200);
    const descriptor = await request('GET', '/pontmore/v1/descriptor');
    assert.equal(descriptor.status, 200);
    assert.equal(descriptor.json.version, 1);
    assert.equal(descriptor.json.escrow_type, 'custodial_escrow');
    assert.deepEqual(descriptor.json.networks, ['lightning']);
    assert.equal(descriptor.json.service.schema.type, 'openapi');
    assert.equal(typeof descriptor.json.expires_at, 'number');
    assert.deepEqual(Object.keys(descriptor.json.service), ['schema']);
    assert.equal(descriptor.json.service.schema.url, `${BASE}${PREFIX}/openapi.json`);

    const legacySchema = await request('GET', '/pontmore/v1/openapi/v1.0.0.json');
    assert.equal(legacySchema.status, 200);
    assert.ok(legacySchema.json.paths['/create']);
  });

  it('accepts a refund target via PUT payout for clients already using that path', async () => {
    const past = await bindSwap();
    assert.equal(past.bind.status, 200, past.bind.text);
    const accept = await submitAction(AGENT_PRIV, past.root.id, past.root.id, 'core/accept');
    assert.equal(accept.res.status, 200, accept.res.text);
    const instr = await request('GET', `${PREFIX}/coordinations/${past.root.id}/funding-instructions`, {
      priv: AGENT_PRIV,
    });
    blinkMock.markPaid(instr.json.instruction.payment_hash);
    await request('GET', `${PREFIX}/coordinations/${past.root.id}`, { priv: AGENT_PRIV });

    const compat = await request('PUT', `${PREFIX}/coordinations/${past.root.id}/payout`, {
      priv: AGENT_PRIV,
      body: {
        capability: 'pontmore/payout-lightning-address@1',
        target: { address: 'agent@example.com' },
      },
    });
    assert.equal(compat.status, 204, compat.text);

    const tip = await coordinationTip(past.root.id);
    const refundAuth = signEvent({
      kind: 7301,
      pubkey: AGENT_PUB,
      created_at: past.deadlines.fiat_pay_by + 1,
      tags: [
        ['e', past.root.id, '', 'root'],
        ['e', tip, '', 'prev'],
      ],
      content: JSON.stringify({ version: 2, action: 'core/authorize_refund' }),
    }, AGENT_PRIV);
    const refundRes = await request('POST', `${PREFIX}/coordinations/${past.root.id}/actions`, {
      priv: AGENT_PRIV,
      body: { event: refundAuth },
    });
    assert.equal(refundRes.status, 200, refundRes.text);
    assert.equal(refundRes.json.state, 'refunded');
  });

  it('still accepts a schema-only descriptor on the legacy coordination root path', async () => {
    const schemaOnly = signEvent({
      kind: 30361,
      pubkey: OPERATOR_PUB,
      created_at: Math.floor(Date.now() / 1000) - 5,
      tags: [
        ['d', 'escrow'],
        ['t', 'pontmore-network:lightning'],
      ],
      content: JSON.stringify({
        version: 1,
        escrow_type: 'custodial_escrow',
        networks: ['lightning'],
        service: {
          schema: {
            type: 'openapi',
            url: 'https://escrow.example.com/pontmore/v1/openapi/v1.0.0.json',
          },
        },
        expires_at: Math.floor(Date.now() / 1000) + 86400,
      }),
    }, OPERATOR_PRIV);

    const deadlines = futureDeadlines();
    const root = signEvent({
      kind: 7300,
      pubkey: CUSTOMER_PUB,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['p', AGENT_PUB, '', 'swap/agent'],
        ['p', CUSTOMER_PUB, '', 'swap/customer'],
        ['p', OPERATOR_PUB, '', 'core/escrow'],
        ['p', RESOLVER_PUB, '', 'core/resolver'],
        ['e', schemaOnly.id, '', 'escrow-version'],
        ['a', `30361:${OPERATOR_PUB}:escrow`, '', 'escrow'],
      ],
      content: JSON.stringify({
        version: 2,
        profile: 'pontmore/swap@1',
        terms: {
          direction: 'fiat_to_btc',
          fiat: { currency: 'KES', amount: '1000' },
          bitcoin: { amount: '60000', unit: 'sat', network: 'lightning' },
          payment_channel: 'mpesa-ke-kes@1',
          deadlines: {
            fiat_pay_by: deadlines.fiat_pay_by,
            fiat_confirm_by: deadlines.fiat_confirm_by,
          },
        },
        expires_at: deadlines.expires_at,
      }),
    }, CUSTOMER_PRIV);

    const bound = await request('POST', '/pontmore/v1/coordination/root', {
      priv: CUSTOMER_PRIV,
      body: { event: root, descriptor_event: schemaOnly },
    });
    assert.equal(bound.status, 200, bound.text);
    assert.equal(bound.json.coordination_id, root.id);
    assert.equal(bound.json.valid, true);
  });
});
