'use strict';

/**
 * lib/pip01.js
 *
 * PIP-01: Escrow Descriptor validation.
 *
 * Validates Nostr kind 30361 addressable descriptor events per the current
 * Pontmore PIP-01 specification. A descriptor is a compatibility/discovery
 * object: version, escrow_type, networks, expires_at, and an optional
 * service.schema pointer. Service behavior is owned by the referenced
 * schema, NOT by the descriptor.
 */

const { computeEventId, verifyEvent: verifyEventSignature } = require('./nostr-event');

const KIND_ESCROW_DESCRIPTOR = 30361;

const VALID_ESCROW_TYPES = new Set([
  'lightning_hold_invoice',
  'custodial_escrow',
  'cashu_escrow',
]);

/**
 * Validate a kind 30361 escrow descriptor event.
 *
 * @param {object} event - Nostr event (kind 30361)
 * @param {object} [opts] - { now: <unix seconds>, allowExpired: bool }
 * @returns {{ valid: boolean, errors: string[], descriptor: object|null }}
 */
function validateDescriptorEvent(event, opts = {}) {
  const errors = [];
  const now = opts.now ?? Math.floor(Date.now() / 1000);

  if (!event || typeof event !== 'object') {
    return { valid: false, errors: ['event is not an object'], descriptor: null };
  }

  if (event.kind !== KIND_ESCROW_DESCRIPTOR) {
    errors.push(`event kind must be ${KIND_ESCROW_DESCRIPTOR}, got ${event.kind}`);
  }

  if (!event.pubkey || !/^[0-9a-f]{64}$/.test(event.pubkey)) {
    errors.push('event.pubkey must be a 64-char hex string');
  }

  if (!verifyEventSignature(event)) {
    errors.push('event signature verification failed');
  }

  // d tag (addressable)
  const dTags = (event.tags || []).filter((t) => t[0] === 'd');
  if (dTags.length !== 1) {
    errors.push('event must contain exactly one "d" tag');
  } else if (!dTags[0][1] || typeof dTags[0][1] !== 'string') {
    errors.push('"d" tag value must be a non-empty string');
  }

  // Parse content
  let content;
  try {
    content = JSON.parse(event.content);
  } catch {
    errors.push('event.content is not valid JSON');
    return { valid: false, errors, descriptor: null };
  }

  if (typeof content !== 'object' || content === null) {
    errors.push('event.content must be a JSON object');
    return { valid: false, errors, descriptor: null };
  }

  // version (integer)
  if (!Number.isInteger(content.version)) {
    errors.push('content.version must be an integer');
  }

  // escrow_type (non-empty, lowercase)
  if (typeof content.escrow_type !== 'string' || content.escrow_type.length === 0 || content.escrow_type !== content.escrow_type.toLowerCase()) {
    errors.push('content.escrow_type must be a non-empty lowercase string');
  }

  // networks (non-empty array of lowercase strings)
  if (!Array.isArray(content.networks) || content.networks.length === 0) {
    errors.push('content.networks must be a non-empty array');
  } else {
    for (const net of content.networks) {
      if (typeof net !== 'string' || net.length === 0 || net !== net.toLowerCase()) {
        errors.push(`content.networks entry "${net}" must be a non-empty lowercase string`);
      }
    }
  }

  // expires_at (Unix timestamp, integer)
  if (!Number.isInteger(content.expires_at) || content.expires_at <= 0) {
    errors.push('content.expires_at must be a positive Unix timestamp integer');
  } else if (!opts.allowExpired && content.expires_at <= now) {
    errors.push('descriptor has expired (expires_at is not later than validation time)');
  }

  // t tags MUST match content.networks
  const tTags = (event.tags || [])
    .filter((t) => t[0] === 't' && typeof t[1] === 'string' && t[1].startsWith('pontmore-network:'))
    .map((t) => t[1].slice('pontmore-network:'.length));

  if (content.networks && Array.isArray(content.networks)) {
    // content.networks is canonical. A "t" tag MUST NOT claim a network that
    // is absent from content.networks. Each network SHOULD also appear as a
    // "t" tag, but that is not required, so a missing tag is not an error.
    for (const net of tTags) {
      if (!content.networks.includes(net)) {
        errors.push(`"t" tag pontmore-network:${net} claims a network absent from content.networks`);
      }
    }
  }

  // service (optional). Upstream PIP-01: when present, service contains only schema.
  // Older contract-in-content descriptors from the previous revision of this
  // service are still accepted so pinned coordinations remain valid.
  if (content.service !== undefined) {
    validateServiceObject(content.service, event, errors);
  }

  const contractTags = contractTagsFromEvent(event);
  const contentContract = content.service && content.service.contract;
  if (contentContract) {
    for (const claimed of contractTags) {
      if (claimed !== contentContract) {
        errors.push(`"t" tag pontmore-contract:${claimed} does not match content.service.contract`);
      }
    }
  } else {
    for (const claimed of contractTags) {
      if (claimed !== 'pontmore/escrow-http@1') {
        errors.push(`unsupported pontmore-contract tag "${claimed}"`);
      }
    }
  }

  // Reject disallowed top-level fields (spec says content MUST have the
  // listed fields; funding_rules, dispute_rules, reference_format, updated_at
  // etc. are NOT part of the current descriptor and belong in the schema).
  const allowedFields = new Set(['version', 'escrow_type', 'networks', 'expires_at', 'service']);
  for (const key of Object.keys(content)) {
    if (!allowedFields.has(key)) {
      errors.push(`content contains disallowed field "${key}" (service behavior belongs in the referenced schema)`);
    }
  }

  return { valid: errors.length === 0, errors, descriptor: content };
}

const CAPABILITY_RE = /^[a-z0-9]+\/[a-z0-9-]+@[1-9][0-9]*$/;
const CONTRACT_SERVICE_KEYS = new Set([
  'contract', 'base_url', 'auth', 'required_capabilities', 'optional_capabilities', 'schema',
]);

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function isAllowedServiceUrl(url, { trailingSlashForbidden = false } = {}) {
  if (typeof url !== 'string' || url.length === 0) return false;
  if (trailingSlashForbidden && url.endsWith('/')) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

function validateSchemaPointer(schema, errors, { openapiOnly = false } = {}) {
  if (!schema || typeof schema !== 'object') {
    errors.push('content.service.schema must be an object');
    return;
  }
  if (openapiOnly) {
    if (schema.type !== 'openapi') {
      errors.push('content.service.schema.type must be "openapi" when a contract is advertised');
    }
  } else if (schema.type !== 'openapi' && schema.type !== 'asyncapi') {
    errors.push('content.service.schema.type must be "openapi" or "asyncapi"');
  }
  if (!isAllowedServiceUrl(schema.url)) {
    errors.push('content.service.schema.url must be https://, or http:// on localhost/127.0.0.1/::1');
  }
}

function validateCapabilityList(list, field, errors, { minItems = 0 } = {}) {
  if (!Array.isArray(list)) {
    errors.push(`content.service.${field} must be an array`);
    return [];
  }
  if (list.length < minItems) {
    errors.push(`content.service.${field} must contain at least ${minItems} identifier(s)`);
  }
  const seen = new Set();
  for (const id of list) {
    if (typeof id !== 'string' || !CAPABILITY_RE.test(id)) {
      errors.push(`content.service.${field} entry "${id}" is not a capability identifier`);
    }
    if (seen.has(id)) errors.push(`content.service.${field} contains duplicate "${id}"`);
    seen.add(id);
  }
  return list;
}

function contractTagsFromEvent(event) {
  return (event.tags || [])
    .filter((t) => t[0] === 't' && typeof t[1] === 'string' && t[1].startsWith('pontmore-contract:'))
    .map((t) => t[1].slice('pontmore-contract:'.length));
}

function advertisesContract(event, descriptor) {
  if (contractTagsFromEvent(event).includes('pontmore/escrow-http@1')) return true;
  return Boolean(descriptor && descriptor.service && descriptor.service.contract === 'pontmore/escrow-http@1');
}

function validateServiceObject(service, event, errors) {
  if (typeof service !== 'object' || service === null) {
    errors.push('content.service must be an object');
    return;
  }

  if (service.contract === undefined) {
    const serviceKeys = Object.keys(service);
    if (serviceKeys.length !== 1 || serviceKeys[0] !== 'schema') {
      errors.push('content.service must contain only "schema"');
    }
    validateSchemaPointer(service.schema, errors);
    return;
  }

  for (const key of Object.keys(service)) {
    if (!CONTRACT_SERVICE_KEYS.has(key)) {
      errors.push(`content.service contains disallowed field "${key}"`);
    }
  }
  if (service.contract !== 'pontmore/escrow-http@1') {
    errors.push('content.service.contract must be pontmore/escrow-http@1');
  }
  if (!isAllowedServiceUrl(service.base_url, { trailingSlashForbidden: true })) {
    errors.push('content.service.base_url must be https://, or http:// on localhost/127.0.0.1/::1, with no trailing slash');
  }
  if (service.auth !== 'nip98') {
    errors.push('content.service.auth must be "nip98"');
  }
  const required = validateCapabilityList(service.required_capabilities, 'required_capabilities', errors, { minItems: 4 });
  const optional = validateCapabilityList(service.optional_capabilities, 'optional_capabilities', errors);
  if (!required.includes('pontmore/escrow-http@1')) {
    errors.push('required_capabilities must include pontmore/escrow-http@1');
  }
  if (!required.includes('pontmore/quote@1')) {
    errors.push('required_capabilities must include pontmore/quote@1');
  }
  for (const id of required) {
    if (optional.includes(id)) {
      errors.push(`capability "${id}" cannot appear in both required_capabilities and optional_capabilities`);
    }
  }
  validateSchemaPointer(service.schema, errors, { openapiOnly: true });
}

/**
 * Check whether a descriptor is selectable for a new coordination.
 *
 * @param {object} descriptor - parsed content of the descriptor event
 * @param {number} now - current unix time
 * @returns {boolean}
 */
function isSelectable(descriptor, now = Math.floor(Date.now() / 1000)) {
  if (!descriptor || !Number.isInteger(descriptor.expires_at)) return false;
  return descriptor.expires_at > now;
}

module.exports = {
  KIND_ESCROW_DESCRIPTOR,
  computeEventId,
  verifyEventSignature,
  validateDescriptorEvent,
  isSelectable,
  VALID_ESCROW_TYPES,
  validateServiceObject,
  isAllowedServiceUrl,
  contractTagsFromEvent,
  advertisesContract,
};
