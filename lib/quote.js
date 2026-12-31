'use strict';

/**
 * Signed exact quotes for pontmore/escrow-http@1.
 *
 * Canonical quote bytes are UTF-8 JSON with the profile's key order and no
 * insignificant whitespace. The signature is BIP-340 Schnorr over SHA-256 of
 * those canonical quote bytes. The commitment digest is SHA-256 of the exact
 * signed-envelope bytes returned by the service.
 */

const { schnorr } = require('@noble/curves/secp256k1');
const { sha256 } = require('@noble/hashes/sha256');
const { CONTRACT } = require('./capabilities');

const QUOTE_KEY_ORDER = [
  'contract',
  'profile',
  'network',
  'amount',
  'funding_capability',
  'payout_capability',
  'gross',
  'operator_fee',
  'network_fee',
  'payout',
  'fee_bearer',
  'expires_at',
  'terms_digest',
  'direction',
];

function hexToBytes(hex) {
  return Buffer.from(hex, 'hex');
}

function bytesToHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function satAmount(value, { allowZero = false } = {}) {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (allowZero ? n < 0n : n <= 0n) {
    throw new Error('invalid satoshi amount');
  }
  return { value: n.toString(10), unit: 'sat' };
}

function orderedAmount(amount) {
  return { value: String(amount.value), unit: 'sat' };
}

/**
 * Build a quote object with canonical key insertion order.
 */
function buildQuote(fields) {
  const quote = {};
  for (const key of QUOTE_KEY_ORDER) {
    if (fields[key] === undefined) continue;
    if (key === 'amount' || key === 'gross' || key === 'operator_fee' || key === 'network_fee' || key === 'payout') {
      quote[key] = orderedAmount(fields[key]);
    } else {
      quote[key] = fields[key];
    }
  }
  return quote;
}

function canonicalQuoteBytes(quote) {
  return Buffer.from(JSON.stringify(buildQuote(quote)), 'utf8');
}

function signQuote(quote, privkeyHex, pubkeyHex) {
  const canonical = canonicalQuoteBytes(quote);
  const digest = sha256(canonical);
  const signature = bytesToHex(schnorr.sign(digest, hexToBytes(privkeyHex)));
  const envelope = {
    quote: buildQuote(quote),
    pubkey: pubkeyHex,
    signature,
  };
  const envelopeBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
  const commitment = `sha256:${bytesToHex(sha256(envelopeBytes))}`;
  return { envelope, envelopeBytes, commitment, canonical };
}

function verifySignedQuote(envelope) {
  if (!envelope || typeof envelope !== 'object') return false;
  if (!envelope.quote || typeof envelope.pubkey !== 'string' || typeof envelope.signature !== 'string') {
    return false;
  }
  try {
    const digest = sha256(canonicalQuoteBytes(envelope.quote));
    return schnorr.verify(hexToBytes(envelope.signature), digest, hexToBytes(envelope.pubkey));
  } catch {
    return false;
  }
}

function envelopeDigest(envelopeBytes) {
  const buf = Buffer.isBuffer(envelopeBytes) ? envelopeBytes : Buffer.from(envelopeBytes, 'utf8');
  return `sha256:${bytesToHex(sha256(buf))}`;
}

module.exports = {
  CONTRACT,
  QUOTE_KEY_ORDER,
  satAmount,
  buildQuote,
  canonicalQuoteBytes,
  signQuote,
  verifySignedQuote,
  envelopeDigest,
};
