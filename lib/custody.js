'use strict';

/**
 * Private custody overlay for pontmore/escrow-http@1.
 *
 * Observes BOLT11 funding, pays settlement/refund targets, and publishes
 * core/secure, core/settle, and core/refund as the bound escrow authority.
 * None of these internals appear on the public status object.
 */

const { config, calculatePlatformFee, getRoutingFeeSats, isLightningAddress } = require('../config/env');
const { decodeNsec } = require('./nostr-keys');
const { signEvent, getPubkey } = require('./nostr-event');
const pip02 = require('./pip02');
const swapProfile = require('./swap-profile');
const coordination = require('../services/coordination');
const contractStore = require('../services/contract-store');
const blink = require('../services/blink');
const { ContractError } = require('./contract-error');
const {
  FUNDING_BOLT11,
  PAYOUT_LN_ADDRESS,
  PAYOUT_BOLT11,
} = require('./capabilities');

function operatorPrivkey() {
  if (!config.OPERATOR_NSEC) {
    throw new ContractError('unavailable', 'escrow signing key is not configured');
  }
  return decodeNsec(config.OPERATOR_NSEC);
}

function operatorPubkey() {
  if (config.OPERATOR_PUBKEY) return config.OPERATOR_PUBKEY;
  if (!config.OPERATOR_NSEC) return '';
  return getPubkey(decodeNsec(config.OPERATOR_NSEC));
}

function emptyCustody(coordinationId, quoteRecord) {
  return {
    coordination_id: coordinationId,
    quote_digest: quoteRecord?.digest || null,
    funding_capability: quoteRecord?.quote?.funding_capability || FUNDING_BOLT11,
    payout_capability: quoteRecord?.quote?.payout_capability || PAYOUT_LN_ADDRESS,
    invoice: null,
    payment_hash: null,
    invoice_expires_at: null,
    funded: false,
    payout_target: null,
    refund_target: null,
    settlement_status: null,
    refund_status: null,
  };
}

async function loadChain(coordinationId) {
  const rootRow = await coordination.getRoot(coordinationId);
  if (!rootRow) return null;
  const chain = await coordination.getOrderedChain(coordinationId);
  const actionEvents = (chain?.actions || []).map((a) => a.raw_event);
  const stateResult = rootRow.forked
    ? { valid: false, state: 'forked', terminal: false, history: [], errors: ['forked'] }
    : pip02.validateChain(rootRow.raw_event, actionEvents, swapProfile);
  const rootParsed = pip02.validateRoot(rootRow.raw_event, swapProfile);
  return { rootRow, chain, stateResult, root: rootParsed.root };
}

function fundingView(custody, state) {
  if (state === 'secured' || ['fiat_sent', 'fiat_confirmed', 'settlement_authorized', 'settled', 'refund_authorized', 'refunded'].includes(state)) {
    return 'secured';
  }
  if (custody?.funded) return 'secured';
  if (custody?.invoice) return 'pending';
  return 'unfunded';
}

function publicState(stateResult) {
  if (!stateResult) return 'bound';
  if (stateResult.state === 'proposed') return 'bound';
  return stateResult.state;
}

async function observeFunding(custody) {
  if (!custody?.payment_hash || custody.funded) return custody;
  try {
    const { status } = await blink.getInvoiceStatus(custody.payment_hash);
    if (status === 'PAID') {
      custody.funded = true;
      await contractStore.saveCustody(custody);
    }
  } catch (err) {
    console.warn(`[custody] invoice status failed: ${err.message}`);
  }
  return custody;
}

async function appendEscrowAction(coordinationId, actionType) {
  const loaded = await loadChain(coordinationId);
  if (!loaded || loaded.rootRow.forked) return loaded;
  const already = (loaded.chain.actions || []).some((a) => a.action_type === actionType);
  if (already) return loaded;

  const privkey = operatorPrivkey();
  const pubkey = operatorPubkey();
  const tip = loaded.rootRow.chain_tip || coordinationId;
  const event = signEvent({
    kind: 7301,
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['e', coordinationId, '', 'root'],
      ['e', tip, '', 'prev'],
    ],
    content: JSON.stringify({ version: 2, action: actionType }),
  }, privkey);

  const rootParsed = pip02.validateRoot(loaded.rootRow.raw_event, swapProfile);
  const actResult = pip02.validateAction(event, rootParsed.root, tip);
  if (!actResult.valid) {
    console.warn(`[custody] refused to publish ${actionType}: ${actResult.errors.join('; ')}`);
    return loaded;
  }

  const actionEvents = loaded.chain.actions.map((a) => a.raw_event).concat([event]);
  const stateResult = pip02.validateChain(loaded.rootRow.raw_event, actionEvents, swapProfile);
  if (!stateResult.valid) {
    console.warn(`[custody] ${actionType} failed kernel validation: ${stateResult.errors.join('; ')}`);
    return loaded;
  }

  const appended = await coordination.appendAction(event, {
    coordinationId,
    actionType,
    prevId: tip,
    content: actResult.action.content,
    data: actResult.action.data,
  });
  if (appended.status === 'ok') {
    await coordination.updateState(coordinationId, stateResult.state);
  }
  return loadChain(coordinationId);
}

function payoutAmountSats(quote) {
  return Number(quote.payout.value);
}

function refundAmountSats(quote) {
  const principal = Number(quote.amount.value);
  const routing = Number(quote.network_fee.value);
  return Math.max(1, principal - routing);
}

async function executeTargetPayout(target, amountSats) {
  if (!target) throw new ContractError('conflict', 'payout target is not set');
  if (target.capability === PAYOUT_LN_ADDRESS) {
    await blink.payToLightningAddress({ lnAddress: target.target.address, amountSats });
    return;
  }
  if (target.capability === PAYOUT_BOLT11) {
    await blink.payBolt11Invoice({ paymentRequest: target.target.invoice });
    return;
  }
  throw new ContractError('unsupported_capability', 'payout capability is not supported');
}

async function progress(coordinationId) {
  let loaded = await loadChain(coordinationId);
  if (!loaded) return null;
  let custody = await contractStore.getCustody(coordinationId);
  if (!custody) {
    custody = emptyCustody(coordinationId, null);
    await contractStore.saveCustody(custody);
  }

  custody = await observeFunding(custody);
  const state = loaded.stateResult.state;

  if (loaded.rootRow.forked || state === 'disputed') {
    return { loaded, custody };
  }

  if (state === 'accepted' && custody.funded) {
    loaded = await appendEscrowAction(coordinationId, 'core/secure');
  }

  const afterSecure = loaded.stateResult.state;
  if (afterSecure === 'settlement_authorized' && custody.payout_target && custody.settlement_status !== 'sent') {
    const quote = custody.quote_digest ? await contractStore.getQuote(custody.quote_digest) : null;
    const amountSats = quote ? payoutAmountSats(quote.quote) : null;
    if (amountSats) {
      try {
        await executeTargetPayout(custody.payout_target, amountSats);
        custody.settlement_status = 'sent';
        await contractStore.saveCustody(custody);
      } catch (err) {
        custody.settlement_status = 'failed';
        await contractStore.saveCustody(custody);
        console.warn(`[custody] settlement payout failed: ${err.message}`);
        return { loaded, custody };
      }
    }
    if (custody.settlement_status === 'sent') {
      loaded = await appendEscrowAction(coordinationId, 'core/settle');
    }
  }

  const afterSettle = loaded.stateResult.state;
  if (afterSettle === 'refund_authorized' && custody.refund_target && custody.refund_status !== 'sent') {
    const quote = custody.quote_digest ? await contractStore.getQuote(custody.quote_digest) : null;
    const amountSats = quote ? refundAmountSats(quote.quote) : null;
    if (amountSats) {
      try {
        await executeTargetPayout(custody.refund_target, amountSats);
        custody.refund_status = 'sent';
        await contractStore.saveCustody(custody);
      } catch (err) {
        custody.refund_status = 'failed';
        await contractStore.saveCustody(custody);
        console.warn(`[custody] refund payout failed: ${err.message}`);
        return { loaded, custody };
      }
    }
    if (custody.refund_status === 'sent') {
      loaded = await appendEscrowAction(coordinationId, 'core/refund');
    }
  }

  // Cancel or expire before secure: refund any already-funded amount.
  const terminalBeforeSecure = ['cancelled', 'expired', 'declined'].includes(loaded.stateResult.state);
  if (terminalBeforeSecure && custody.funded && custody.refund_status !== 'sent' && custody.refund_target) {
    const quote = custody.quote_digest ? await contractStore.getQuote(custody.quote_digest) : null;
    const amountSats = quote ? refundAmountSats(quote.quote) : null;
    if (amountSats) {
      try {
        await executeTargetPayout(custody.refund_target, amountSats);
        custody.refund_status = 'sent';
        await contractStore.saveCustody(custody);
      } catch (err) {
        console.warn(`[custody] cancel refund failed: ${err.message}`);
      }
    }
  }

  return { loaded: await loadChain(coordinationId), custody: await contractStore.getCustody(coordinationId) };
}

function quoteEconomics(amountSats) {
  const operatorFee = calculatePlatformFee(amountSats);
  const networkFee = getRoutingFeeSats();
  const payout = amountSats - networkFee;
  if (payout < 1) {
    throw new ContractError('invalid_request', 'quoted payout would be less than 1 sat after fees');
  }
  return {
    gross: amountSats + operatorFee,
    operator_fee: operatorFee,
    network_fee: networkFee,
    payout,
    fee_bearer: 'funder',
  };
}

function validatePayoutTarget(capability, target) {
  if (capability === PAYOUT_LN_ADDRESS) {
    if (!target || !isLightningAddress(target.address)) {
      throw new ContractError('invalid_request', 'target.address must be a Lightning Address');
    }
    return { capability, target: { address: target.address } };
  }
  if (capability === PAYOUT_BOLT11) {
    if (!target || typeof target.invoice !== 'string' || target.invoice.length < 1) {
      throw new ContractError('invalid_request', 'target.invoice must be a BOLT11 invoice');
    }
    return { capability, target: { invoice: target.invoice } };
  }
  throw new ContractError('unsupported_capability', 'payout capability is not advertised');
}

function sameTarget(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

module.exports = {
  operatorPubkey,
  operatorPrivkey,
  emptyCustody,
  loadChain,
  fundingView,
  publicState,
  observeFunding,
  progress,
  quoteEconomics,
  validatePayoutTarget,
  sameTarget,
  payoutAmountSats,
  refundAmountSats,
};
