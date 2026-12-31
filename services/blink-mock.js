'use strict';

/**
 * In-process Lightning backend for tests and descriptor-only local runs.
 * Invoices start unpaid; tests call markPaid(paymentHash).
 */

const crypto = require('crypto');

const invoices = new Map();
const payouts = [];

async function initBlink() {
  console.log('[blink-mock] Initialised in-memory Lightning backend');
}

async function createLightningInvoice({ amountSats, memo }) {
  const paymentHash = crypto.randomBytes(32).toString('hex');
  const paymentRequest = `lnbcmock1${paymentHash}`;
  invoices.set(paymentHash, {
    status: 'PENDING',
    amountSats,
    memo: memo || '',
    paymentRequest,
  });
  return { paymentHash, paymentRequest };
}

async function getInvoiceStatus(paymentHash) {
  const invoice = invoices.get(paymentHash);
  if (!invoice) throw new Error(`Invoice not found for hash: ${paymentHash}`);
  return { status: invoice.status };
}

async function payToLightningAddress({ lnAddress, amountSats }) {
  payouts.push({ kind: 'lightning-address', lnAddress, amountSats, at: Date.now() });
  return { status: 'SUCCESS', transactionId: `mock-lnaddr-${payouts.length}` };
}

async function payBolt11Invoice({ paymentRequest }) {
  payouts.push({ kind: 'bolt11', paymentRequest, at: Date.now() });
  return { status: 'SUCCESS', transactionId: `mock-bolt11-${payouts.length}` };
}

function markPaid(paymentHash) {
  const invoice = invoices.get(paymentHash);
  if (!invoice) throw new Error(`unknown mock invoice ${paymentHash}`);
  invoice.status = 'PAID';
}

function resetMock() {
  invoices.clear();
  payouts.length = 0;
}

function listPayouts() {
  return payouts.slice();
}

function getInvoice(paymentHash) {
  return invoices.get(paymentHash) || null;
}

module.exports = {
  initBlink,
  createLightningInvoice,
  getInvoiceStatus,
  payToLightningAddress,
  payBolt11Invoice,
  markPaid,
  resetMock,
  listPayouts,
  getInvoice,
};
