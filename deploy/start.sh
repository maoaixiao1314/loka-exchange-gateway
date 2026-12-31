#!/bin/sh
# First start and every later update. Running it again is safe.
set -eu
cd "$(dirname "$0")"
umask 077
docker compose version >/dev/null
if [ ! -e .env ]; then
  cp env.example .env
  for name in PG_ADMIN_PASSWORD APP_DB_PASSWORD GATEWAY_SECRET TWIN_SERVICE_KEY \
    POOL_ENGINE_OPERATOR_KEY POOL_ENGINE_RISK_KEY POOL_ENGINE_TRADER_KEY POOL_ENGINE_FEED_KEY POOL_ENGINE_TWIN_KEY; do
    printf '%s=%s\n' "$name" "$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')" >> .env
  done
  echo "Created .env with new keys."
fi
docker compose build
if [ ! -e .seeded ]; then
  # The engine sets the first price before its daily schedule is switched on.
  POOL_ENGINE_CUTOFF_UTC= docker compose up -d --wait engine
  docker compose exec -T engine node scripts/set-mode.mjs simulated
  docker compose run --rm -T --no-deps -e SEED_ONLY=on gateway
  touch .seeded
fi
docker compose up -d --wait
docker compose ps
