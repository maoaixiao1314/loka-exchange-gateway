#!/bin/sh
# First start and every later update. Running it again is safe.
set -eu
cd "$(dirname "$0")"
umask 077
docker compose version >/dev/null
if [ ! -e .env ]; then
  cp env.example .env
  echo "Created .env."
fi
# Add only the keys that are missing, so an update can bring a new one without touching the rest.
for name in PG_ADMIN_PASSWORD APP_DB_PASSWORD GATEWAY_SECRET TWIN_SERVICE_KEY EDGE_KEY COMPANY_KEY \
  POOL_ENGINE_OPERATOR_KEY POOL_ENGINE_RISK_KEY POOL_ENGINE_TRADER_KEY POOL_ENGINE_FEED_KEY POOL_ENGINE_TWIN_KEY; do
  grep -q "^$name=." .env && continue
  # A new database password would lock us out of data that already exists.
  if [ -e .seeded ]; then case $name in PG_ADMIN_PASSWORD|APP_DB_PASSWORD|GATEWAY_SECRET) echo "$name is missing from .env. Restore it from a backup." >&2; exit 1;; esac; fi
  [ -z "$(tail -c 1 .env)" ] || echo >> .env
  printf '%s=%s\n' "$name" "$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')" >> .env
  echo "Added $name to .env."
done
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
