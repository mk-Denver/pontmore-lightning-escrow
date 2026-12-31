'use strict';

const CONTRACT = 'pontmore/escrow-http@1';
const QUOTE = 'pontmore/quote@1';
const FUNDING_BOLT11 = 'pontmore/funding-bolt11@1';
const PAYOUT_LN_ADDRESS = 'pontmore/payout-lightning-address@1';
const PAYOUT_BOLT11 = 'pontmore/payout-bolt11@1';
const RELEASE_DECISION = 'pontmore/release-decision@1';

const REQUIRED_CAPABILITIES = Object.freeze([
  CONTRACT,
  QUOTE,
  FUNDING_BOLT11,
  PAYOUT_LN_ADDRESS,
]);

const OPTIONAL_CAPABILITIES = Object.freeze([
  PAYOUT_BOLT11,
  RELEASE_DECISION,
]);

const FUNDING_CAPABILITIES = new Set([FUNDING_BOLT11]);
const PAYOUT_CAPABILITIES = new Set([PAYOUT_LN_ADDRESS, PAYOUT_BOLT11]);

const NETWORKS = Object.freeze(['lightning']);
const PROFILE = 'pontmore/swap@1';

function advertisedCapabilities() {
  return new Set([...REQUIRED_CAPABILITIES, ...OPTIONAL_CAPABILITIES]);
}

function isAdvertised(capability) {
  return advertisedCapabilities().has(capability);
}

module.exports = {
  CONTRACT,
  QUOTE,
  FUNDING_BOLT11,
  PAYOUT_LN_ADDRESS,
  PAYOUT_BOLT11,
  RELEASE_DECISION,
  REQUIRED_CAPABILITIES,
  OPTIONAL_CAPABILITIES,
  FUNDING_CAPABILITIES,
  PAYOUT_CAPABILITIES,
  NETWORKS,
  PROFILE,
  advertisedCapabilities,
  isAdvertised,
};
