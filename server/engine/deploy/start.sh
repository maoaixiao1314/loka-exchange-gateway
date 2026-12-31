#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
dc() { docker compose --env-file .env.docker "$@"; }
docker compose version
if [ ! -e .env.docker ]; then
  docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:/app" -w /app node:24-bookworm-slim node scripts/init-env.mjs
fi
dc up -d --build --wait
if [ "${1:-}" = "--demo" ]; then
  dc exec -T engine node scripts/set-mode.mjs simulated
  dc exec -T engine node scripts/seed-market.mjs
fi
dc ps
