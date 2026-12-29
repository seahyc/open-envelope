#!/usr/bin/env bash
# Puts one commit of Open Envelope live on a server that runs a pinned image. Run it on that server, or from here:
#
#   ssh SERVER 'bash -s' -- FULL_40_CHARACTER_SHA < scripts/release-on-server.sh
#
# 1. Builds the image. 2. Copies the database to /data/release-<time>-<sha7>.db, readable only by its owner, and
# checks that the copy opens. 3. Changes `image:` in docker-compose.override.yml and restarts the app.
# 4. Once the app reports healthy, deletes the copies made for earlier releases. Until then nothing is deleted.
#
# Only files named by this script are ever deleted. The copy for the live release stays, to undo it.
set -euo pipefail

sha=${1:-}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "usage: release-on-server.sh FULL_40_CHARACTER_SHA" >&2; exit 2; }
tag=${sha:0:7}
name=${OE_CONTAINER:-openenvelope}
repo=${OE_REPO:-https://github.com/seahyc/open-envelope.git}
wait_seconds=${OE_HEALTH_SECONDS:-180}
cd "${OE_DIR:-$HOME/openenvelope}"

exec 9>.release.lock
flock -n 9 || { echo "Another release is running. Nothing was changed." >&2; exit 1; }

override=docker-compose.override.yml
[[ $(grep -cE "^ +image: openenvelope:" "$override") == 1 ]] || { echo "$override must have one 'image: openenvelope:' line. Nothing was changed." >&2; exit 1; }
before=$(sed -nE 's/^ +image: openenvelope:([^ ]+).*/\1/p' "$override")

docker build -q -t "openenvelope:$tag" "$repo#$sha" </dev/null

copy="release-$(date -u +%Y%m%dT%H%M%SZ)-$tag.db"
docker exec -i "$name" sh -s -- "$copy" <<'COPY'
set -eu
umask 077
sqlite3 -bail /data/openenvelope.db ".backup '/data/$1'"
[ "$(sqlite3 "/data/$1" 'PRAGMA journal_mode=DELETE; PRAGMA integrity_check;' | tail -n 1)" = ok ]
chmod 600 "/data/$1"
COPY
echo "Database copied to /data/$copy."

undo="To undo: put 'image: openenvelope:$before' back in $PWD/$override and run 'docker compose up -d $name'. If the old version cannot read the database, stop the app and restore /data/$copy first; that loses what was saved since."
sed -i -E "s|^( +image: openenvelope:).*|\1$tag|" "$override"
docker compose up -d "$name" </dev/null || {
  echo "Docker could not start openenvelope:$tag, and $override already names it. No copy was deleted. $undo" >&2
  exit 1
}

for ((waited = 0; ; waited += 3)); do
  state=$(docker inspect -f '{{.Config.Image}} {{.State.Health.Status}}' "$name" 2>/dev/null || true)
  [[ $state == "openenvelope:$tag healthy" ]] && break
  if ((waited >= wait_seconds)); then
    echo "openenvelope:$tag is not healthy after $wait_seconds seconds (${state:-not running}). No copy was deleted. $undo" >&2
    exit 1
  fi
  sleep 3
done

docker exec -i "$name" sh -s -- "$copy" <<'CLEAN'
set -eu
# Exactly the names made above: 8 digits, T, 6 digits, Z, 7 hexadecimal characters.
for file in /data/release-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].db; do
  [ -f "$file" ] && [ "$file" != "/data/$1" ] || continue
  rm -f -- "$file" "$file-wal" "$file-shm"
  echo "Deleted the copy for an earlier release: $file"
done
CLEAN
echo "openenvelope:$tag is live and healthy (was $before). $undo"
