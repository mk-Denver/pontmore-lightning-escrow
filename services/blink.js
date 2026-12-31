'use strict';

/**
 * services/blink.js
 *
 * Lightning custody backend. Production uses Blink GraphQL.
 * LIGHTNING_BACKEND=mock selects the in-memory backend used by tests.
 */

const { config } = require('../config/env');

if (config.LIGHTNING_BACKEND === 'mock') {
  module.exports = require('./blink-mock');
} else {
  module.exports = require('./blink-real');
}
