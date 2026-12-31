'use strict';

/**
 * Persistence for quotes, custody overlay, and NIP-98 replay ids.
 * Uses Supabase when configured; otherwise an in-memory map.
 */

const { config, hasDb } = require('../config/env');

const memory = {
  quotes: new Map(),
  custody: new Map(),
  authIds: new Map(),
};

function useMemory() {
  return config.ESCROW_STORE === 'memory' || !hasDb();
}

function supabase() {
  return require('./supabase').supabase();
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

async function saveQuote(record) {
  if (useMemory()) {
    memory.quotes.set(record.digest, clone(record));
    return;
  }
  const db = supabase();
  const { error } = await db.from('escrow_quotes').upsert({
    digest: record.digest,
    envelope_bytes: record.envelope_bytes,
    quote: record.quote,
    pubkey: record.pubkey,
    signature: record.signature,
    expires_at: record.expires_at,
  });
  if (error) throw new Error(`[contract-store] saveQuote failed: ${error.message}`);
}

async function getQuote(digest) {
  if (useMemory()) return clone(memory.quotes.get(digest) || null);
  const db = supabase();
  const { data, error } = await db.from('escrow_quotes')
    .select('*')
    .eq('digest', digest)
    .maybeSingle();
  if (error) throw new Error(`[contract-store] getQuote failed: ${error.message}`);
  return data;
}

async function saveCustody(row) {
  const next = { ...row, updated_at: new Date().toISOString() };
  if (useMemory()) {
    memory.custody.set(row.coordination_id, clone(next));
    return clone(next);
  }
  const db = supabase();
  const { data, error } = await db.from('coordination_custody')
    .upsert(next)
    .select('*')
    .maybeSingle();
  if (error) throw new Error(`[contract-store] saveCustody failed: ${error.message}`);
  return data;
}

async function getCustody(coordinationId) {
  if (useMemory()) return clone(memory.custody.get(coordinationId) || null);
  const db = supabase();
  const { data, error } = await db.from('coordination_custody')
    .select('*')
    .eq('coordination_id', coordinationId)
    .maybeSingle();
  if (error) throw new Error(`[contract-store] getCustody failed: ${error.message}`);
  return data;
}

async function rememberAuthEvent(eventId, expiresAt) {
  const now = Math.floor(Date.now() / 1000);
  if (useMemory()) {
    for (const [id, exp] of memory.authIds) {
      if (exp <= now) memory.authIds.delete(id);
    }
    if (memory.authIds.has(eventId)) return false;
    memory.authIds.set(eventId, expiresAt);
    return true;
  }

  const db = supabase();
  await db.from('nip98_replay').delete().lt('expires_at', now);
  const { error } = await db.from('nip98_replay').insert({
    event_id: eventId,
    expires_at: expiresAt,
  });
  if (error?.code === '23505') return false;
  if (error) {
    // If the table is missing, fall back to process memory so a partial
    // migration cannot disable authentication entirely.
    if (/nip98_replay/i.test(error.message)) {
      if (memory.authIds.has(eventId)) return false;
      memory.authIds.set(eventId, expiresAt);
      return true;
    }
    throw new Error(`[contract-store] rememberAuthEvent failed: ${error.message}`);
  }
  return true;
}

function resetContractStore() {
  memory.quotes.clear();
  memory.custody.clear();
  memory.authIds.clear();
}

module.exports = {
  saveQuote,
  getQuote,
  saveCustody,
  getCustody,
  rememberAuthEvent,
  resetContractStore,
  useMemory,
};
