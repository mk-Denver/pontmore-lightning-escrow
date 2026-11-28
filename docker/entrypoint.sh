#!/bin/sh
# docker/entrypoint.sh — Ensure an operator Nostr identity, then start the
# escrow service.
#
# If OPERATOR_NSEC is unset/empty, a throwaway key is generated for this
# container so the local test environment has a working operator identity
# without committing any secret. Set OPERATOR_NSEC in .env.docker to pin one.

set -e

if [ -z "$OPERATOR_NSEC" ]; then
  echo "[entrypoint] No OPERATOR_NSEC set; generating an ephemeral test key..."
  OPERATOR_NSEC=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
  export OPERATOR_NSEC
fi

if [ -z "$OPERATOR_PUBKEY" ]; then
  echo "[entrypoint] Deriving OPERATOR_PUBKEY from OPERATOR_NSEC..."
  OPERATOR_PUBKEY=$(node -e "
    const { schnorr } = require('@noble/curves/secp256k1');
    const priv = Buffer.from(process.env.OPERATOR_NSEC, 'hex');
    const pub = schnorr.getPublicKey(priv);
    console.log(Buffer.from(pub).toString('hex').slice(2));
  ")
  export OPERATOR_PUBKEY
  echo "[entrypoint] OPERATOR_PUBKEY: $OPERATOR_PUBKEY"
  echo "[entrypoint] OPERATOR_NSEC (ephemeral test key): $OPERATOR_NSEC"
fi

echo "[entrypoint] Starting escrow service on port $PORT..."
exec node "$@"
