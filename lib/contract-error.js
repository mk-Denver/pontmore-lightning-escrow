'use strict';

/**
 * pontmore/escrow-http@1 error object.
 * Clients branch on `code`; `message` is diagnostic only.
 */

const ERRORS = Object.freeze({
  unauthorized:            { status: 401, retryable: false },
  forbidden:               { status: 403, retryable: false },
  not_found:               { status: 404, retryable: false },
  conflict:                { status: 409, retryable: false },
  idempotency_conflict:    { status: 409, retryable: false },
  quote_expired:           { status: 409, retryable: false },
  descriptor_unselectable: { status: 409, retryable: false },
  invalid_request:         { status: 422, retryable: false },
  unsupported_capability:  { status: 422, retryable: false },
  funding_invalid:         { status: 422, retryable: false },
  rate_limited:            { status: 429, retryable: true },
  unavailable:             { status: 503, retryable: true },
  internal:                { status: 500, retryable: true },
});

class ContractError extends Error {
  constructor(code, message, coordinationId = null) {
    const meta = ERRORS[code] || ERRORS.internal;
    super(message);
    this.name = 'ContractError';
    this.code = ERRORS[code] ? code : 'internal';
    this.status = meta.status;
    this.retryable = meta.retryable;
    this.coordinationId = coordinationId;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      coordination_id: this.coordinationId,
      retryable: this.retryable,
    };
  }
}

function sendContractError(res, err) {
  if (err instanceof ContractError) {
    return res.status(err.status).json(err.toJSON());
  }
  console.error('[escrow-http] unexpected error:', err && err.message);
  return res.status(500).json({
    code: 'internal',
    message: 'unexpected failure',
    coordination_id: null,
    retryable: true,
  });
}

module.exports = { ContractError, sendContractError, ERRORS };
