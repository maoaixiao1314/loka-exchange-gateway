#!/bin/sh
# Saves the engine database, the gateway database and the keys into backups/. Copy that folder to another machine.
set -eu
cd "$(dirname "$0")"
umask 077
to="backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$to"
docker compose exec -T db pg_dump -U postgres -Fc loka > "$to/engine.dump"
docker compose exec -T gateway node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/data/gateway.db');
db.exec(\"VACUUM INTO '/data/backup.db'\");
db.close();
process.stdout.write(require('node:fs').readFileSync('/data/backup.db'), () => require('node:fs').rmSync('/data/backup.db'));" > "$to/gateway.db"
cp .env "$to/env"
test -s "$to/engine.dump" && test -s "$to/gateway.db"
# Keep the newest 14.
ls -1d backups/*/ | sort -r | tail -n +15 | while read -r old; do rm -r "$old"; done
echo "Saved $to"
