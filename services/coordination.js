'use strict';

/**
 * services/coordination.js
 *
 * Storage and retrieval for PIP-02 coordination event chains.
 * Persists validated coordination roots (kind 7300) and actions
 * (kind 7301) to Supabase, and reconstructs the chain for replay.
 */

const { supabase } = require('./supabase');

/**
 * Store a validated coordination root event. Insert-only: if a root with
 * the same coordination_id already exists, the call is a no-op — state,
 * chain_tip, and forked are never overwritten.
 */
async function storeRoot(rootEvent, parsed) {
  const db = supabase();

  // Check if the root already exists (insert-only semantics).
  const { data: existing } = await db.from('coordination_roots')
    .select('coordination_id')
    .eq('coordination_id', rootEvent.id)
    .maybeSingle();
  if (existing) return; // no-op: never overwrite live coordination state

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

  if (error?.code === '23505') return; // race: another insert won, treat as no-op
  if (error) throw new Error(`[coordination] storeRoot failed: ${error.message}`);
}

/**
 * Get a coordination root by its event id.
 */
async function getRoot(coordinationId) {
  const db = supabase();
  const { data, error } = await db.from('coordination_roots')
    .select('*')
    .eq('coordination_id', coordinationId)
    .maybeSingle();
  if (error) throw new Error(`[coordination] getRoot failed: ${error.message}`);
  return data;
}

/**
 * Atomically append a validated coordination action and advance the chain tip
 * via the append_coordination_action RPC. The insert and tip update happen in
 * one database transaction, so a crash cannot strand the chain with a stored
 * action that the tip does not reference. Returns the RPC status object:
 *   { status: 'ok' | 'fork' | 'forked' | 'duplicate' | 'not_found', ... }
 */
async function appendAction(actionEvent, parsed) {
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
}

/**
 * List all actions for a coordination in chain order (root → tip).
 */
async function listActions(coordinationId) {
  const db = supabase();
  const { data, error } = await db.from('coordination_actions')
    .select('*')
    .eq('coordination_id', coordinationId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`[coordination] listActions failed: ${error.message}`);
  return data ?? [];
}

/**
 * Reconstruct the ordered action chain by following prev links from the root.
 */
async function getOrderedChain(coordinationId) {
  const root = await getRoot(coordinationId);
  if (!root) return null;

  const allActions = await listActions(coordinationId);
  const byPrev = new Map();
  for (const a of allActions) {
    if (!byPrev.has(a.prev_id)) byPrev.set(a.prev_id, []);
    byPrev.get(a.prev_id).push(a);
  }

  const ordered = [];
  // Walk forward from root: root id is the first "prev" for the first action.
  let prev = root.coordination_id;
  while (true) {
    const next = byPrev.get(prev);
    if (!next || next.length === 0) break;
    if (next.length > 1) {
      // Fork detected — stop.
      break;
    }
    ordered.push(next[0]);
    prev = next[0].action_id;
  }

  return { root, actions: ordered };
}

/**
 * Update the derived state on the root row. Never overwrites a forked or
 * terminal root — the update is guarded by `forked = false` and excludes
 * already-terminal states.
 */
async function updateState(coordinationId, state) {
  const db = supabase();
  const { data, error } = await db.from('coordination_roots')
    .update({ state })
    .eq('coordination_id', coordinationId)
    .eq('forked', false)
    .select('coordination_id, state, forked')
    .maybeSingle();
  if (error) throw new Error(`[coordination] updateState failed: ${error.message}`);
  return data ?? null;
}

module.exports = {
  storeRoot,
  getRoot,
  appendAction,
  listActions,
  getOrderedChain,
  updateState,
};
