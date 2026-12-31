'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { getPubkey, signEvent } = require('../lib/nostr-event');
const pip01 = require('../lib/pip01');

const PRIV = '11'.repeat(32);
const PUB = getPubkey(PRIV);

function descriptorEvent(content, extraTags = []) {
  return signEvent({
    kind: 30361,
    pubkey: PUB,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['d', 'escrow'],
      ['t', 'pontmore-network:lightning'],
      ...extraTags,
    ],
    content: JSON.stringify(content),
  }, PRIV);
}

describe('PIP-01 backward compatibility', () => {
  it('still validates a schema-only descriptor', () => {
    const event = descriptorEvent({
      version: 1,
      escrow_type: 'custodial_escrow',
      networks: ['lightning'],
      service: {
        schema: {
          type: 'openapi',
          url: 'https://escrow.example.com/pontmore/v1/openapi/v1.0.0.json',
        },
      },
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    });
    const result = pip01.validateDescriptorEvent(event);
    assert.equal(result.valid, true, result.errors.join('; '));
    assert.equal(pip01.advertisesContract(event, result.descriptor), false);
  });

  it('validates an upstream-shaped descriptor that advertises the contract tag', () => {
    const event = descriptorEvent({
      version: 1,
      escrow_type: 'custodial_escrow',
      networks: ['lightning'],
      service: {
        schema: {
          type: 'openapi',
          url: 'http://127.0.0.1:3000/pontmore/escrow-http/v1/openapi.json',
        },
      },
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }, [['t', 'pontmore-contract:pontmore/escrow-http@1']]);
    const result = pip01.validateDescriptorEvent(event);
    assert.equal(result.valid, true, result.errors.join('; '));
    assert.equal(pip01.advertisesContract(event, result.descriptor), true);
  });

  it('still validates the previous contract-in-content descriptor shape', () => {
    const event = descriptorEvent({
      version: 1,
      escrow_type: 'custodial_escrow',
      networks: ['lightning'],
      service: {
        contract: 'pontmore/escrow-http@1',
        base_url: 'http://127.0.0.1:3000/pontmore/escrow-http/v1',
        auth: 'nip98',
        required_capabilities: [
          'pontmore/escrow-http@1',
          'pontmore/quote@1',
          'pontmore/funding-bolt11@1',
          'pontmore/payout-lightning-address@1',
        ],
        optional_capabilities: [],
        schema: {
          type: 'openapi',
          url: 'http://127.0.0.1:3000/pontmore/escrow-http/v1/openapi.json',
        },
      },
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }, [['t', 'pontmore-contract:pontmore/escrow-http@1']]);
    const result = pip01.validateDescriptorEvent(event);
    assert.equal(result.valid, true, result.errors.join('; '));
    assert.equal(pip01.advertisesContract(event, result.descriptor), true);
  });

  it('rejects non-loopback http schema urls', () => {
    assert.equal(pip01.isAllowedServiceUrl('http://escrow.example.com/pontmore/escrow-http/v1'), false);
    assert.equal(pip01.isAllowedServiceUrl('https://escrow.example.com/pontmore/escrow-http/v1'), true);
    assert.equal(pip01.isAllowedServiceUrl('http://localhost:3000/pontmore/escrow-http/v1'), true);
  });
});
