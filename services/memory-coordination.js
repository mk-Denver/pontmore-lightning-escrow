'use strict';

/**
 * In-memory PIP-02 coordination store used when ESCROW_STORE=memory
 * or when the database is not configured.
 */

const roots = new Map();
const actions = new Map(); // coordination_id -> action rows

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

async function storeRoot(rootEvent, parsed) {
  if (roots.has(rootEvent.id)) return;
  roots.set(rootEvent.id, {
    coordination_id: rootEvent.id,
    event_pubkey: rootEvent.pubkey,
    created_at: new Date(rootEvent.created_at * 1000).toISOString(),
    profile: parsed.content.profile,
    content: clone(parsed.content),
    raw_event: clone(rootEvent),
    escrow_descriptor_id: parsed.escrowDescriptorId,
    escrow_descriptor_addr: parsed.escrowDescriptorAddr,
    state: 'proposed',
    chain_tip: rootEvent.id,
    forked: false,
  });
  actions.set(rootEvent.id, []);
}

async function getRoot(coordinationId) {
  return clone(roots.get(coordinationId) || null);
}

async function appendAction(actionEvent, parsed) {
  const root = roots.get(parsed.coordinationId);
  if (!root) return { status: 'not_found' };
  if (root.forked) return { status: 'forked' };

  const list = actions.get(parsed.coordinationId) || [];
  if (list.some((a) => a.action_id === actionEvent.id)) {
    return { status: 'duplicate' };
  }

  const row = {
    action_id: actionEvent.id,
    coordination_id: parsed.coordinationId,
    event_pubkey: actionEvent.pubkey,
    created_at: new Date(actionEvent.created_at * 1000).toISOString(),
    action_type: parsed.actionType,
    prev_id: parsed.prevId,
    content: clone(parsed.content),
    data: clone(parsed.data || null),
    raw_event: clone(actionEvent),
  };
  list.push(row);
  actions.set(parsed.coordinationId, list);

  const siblings = list.filter((a) => a.prev_id === parsed.prevId);
  if (siblings.length > 1) {
    root.forked = true;
    root.state = 'forked';
    return { status: 'fork' };
  }

  if (parsed.prevId === (root.chain_tip || parsed.coordinationId)) {
    root.chain_tip = actionEvent.id;
    return { status: 'ok', chain_tip: actionEvent.id };
  }

  root.forked = true;
  root.state = 'forked';
  return { status: 'fork' };
}

async function listActions(coordinationId) {
  return clone(actions.get(coordinationId) || []);
}

async function getOrderedChain(coordinationId) {
  const root = roots.get(coordinationId);
  if (!root) return null;

  const allActions = actions.get(coordinationId) || [];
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

  return { root: clone(root), actions: clone(ordered) };
}

async function updateState(coordinationId, state) {
  const root = roots.get(coordinationId);
  if (!root || root.forked) return null;
  root.state = state;
  return { coordination_id: coordinationId, state, forked: false };
}

function resetMemoryCoordination() {
  roots.clear();
  actions.clear();
}

module.exports = {
  storeRoot,
  getRoot,
  appendAction,
  listActions,
  getOrderedChain,
  updateState,
  resetMemoryCoordination,
};
