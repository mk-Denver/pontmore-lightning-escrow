'use strict';

/**
 * services/coordination.js
 *
 * Storage and retrieval for PIP-02 coordination event chains.
 * Persists validated coordination roots (kind 7300) and actions
 * (kind 7301), and reconstructs the chain for replay.
 *
 * Uses an in-memory backend when ESCROW_STORE=memory or the database
 * is not configured, so local tests can exercise the contract without
 * Supabase.
 */

const { config, hasDb } = require('../config/env');

function backend() {
  if (config.ESCROW_STORE === 'memory' || !hasDb()) {
    return require('./memory-coordination');
  }
  return supabaseBackend;
}

const supabaseBackend = {
  async storeRoot(rootEvent, parsed) {
    const { supabase } = require('./supabase');
    const db = supabase();

    const { data: existing } = await db.from('coordination_roots')
      .select('coordination_id')
      .eq('coordination_id', rootEvent.id)
      .maybeSingle();
    if (existing) return;

    const { error } = await db.from('coordination_roots').insert({
      coordination_id: rootEvent.id,
      event_pubkey: rootEvent.pubkey,
      created_at: new Date(rootEvent.created_at * 1000).toISOString(),
      profile: parsed.content.profile,
      content: parsed.content,
      raw_event: rootEvent,
      escrow_descriptor_id: parsed.escrowDescriptorId,
      escrow_descriptor_addr: parsed.escrowDescriptorAddr,
      state: 'proposed',
      chain_tip: rootEvent.id,
      forked: false,
    });

    if (error?.code === '23505') return;
    if (error) throw new Error(`[coordination] storeRoot failed: ${error.message}`);
  },

  async getRoot(coordinationId) {
    const { supabase } = require('./supabase');
    const db = supabase();
    const { data, error } = await db.from('coordination_roots')
      .select('*')
      .eq('coordination_id', coordinationId)
      .maybeSingle();
    if (error) throw new Error(`[coordination] getRoot failed: ${error.message}`);
    return data;
  },

  async appendAction(actionEvent, parsed) {
    const { supabase } = require('./supabase');
    const db = supabase();
    const { data, error } = await db.rpc('append_coordination_action', {
      p_coordination_id: parsed.coordinationId,
      p_action_id: actionEvent.id,
      p_event_pubkey: actionEvent.pubkey,
      p_created_at: new Date(actionEvent.created_at * 1000).toISOString(),
      p_action_type: parsed.actionType,
      p_prev_id: parsed.prevId,
      p_content: parsed.content,
      p_data: parsed.data || null,
      p_raw_event: actionEvent,
    });
    if (error) throw new Error(`[coordination] appendAction failed: ${error.message}`);
    return data || { status: 'not_found' };
  },

  async listActions(coordinationId) {
    const { supabase } = require('./supabase');
    const db = supabase();
    const { data, error } = await db.from('coordination_actions')
      .select('*')
      .eq('coordination_id', coordinationId)
      .order('created_at', { ascending: true });
    if (error) throw new Error(`[coordination] listActions failed: ${error.message}`);
    return data ?? [];
  },

  async getOrderedChain(coordinationId) {
    const root = await this.getRoot(coordinationId);
    if (!root) return null;

    const allActions = await this.listActions(coordinationId);
    const byPrev = new Map();
    for (const a of allActions) {
      if (!byPrev.has(a.prev_id)) byPrev.set(a.prev_id, []);
      byPrev.get(a.prev_id).push(a);
    }

    const ordered = [];
    let prev = root.coordination_id;
    while (true) {
      const next = byPrev.get(prev);
      if (!next || next.length === 0) break;
      if (next.length > 1) break;
      ordered.push(next[0]);
      prev = next[0].action_id;
    }

    return { root, actions: ordered };
  },

  async updateState(coordinationId, state) {
    const { supabase } = require('./supabase');
    const db = supabase();
    const { data, error } = await db.from('coordination_roots')
      .update({ state })
      .eq('coordination_id', coordinationId)
      .eq('forked', false)
      .select('coordination_id, state, forked')
      .maybeSingle();
    if (error) throw new Error(`[coordination] updateState failed: ${error.message}`);
    return data ?? null;
  },
};

async function storeRoot(rootEvent, parsed) {
  return backend().storeRoot(rootEvent, parsed);
}
async function getRoot(coordinationId) {
  return backend().getRoot(coordinationId);
}
async function appendAction(actionEvent, parsed) {
  return backend().appendAction(actionEvent, parsed);
}
async function listActions(coordinationId) {
  return backend().listActions(coordinationId);
}
async function getOrderedChain(coordinationId) {
  return backend().getOrderedChain(coordinationId);
}
async function updateState(coordinationId, state) {
  return backend().updateState(coordinationId, state);
}

module.exports = {
  storeRoot,
  getRoot,
  appendAction,
  listActions,
  getOrderedChain,
  updateState,
};
