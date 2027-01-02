#!/usr/bin/env bash
# Pull-based upgrades for a server that runs a pinned Open Envelope image. A systemd timer runs `run`.
#
#   openenvelope-autoupdate [run]          release main's newest commit, if its CI passed and nothing holds it
#   openenvelope-autoupdate check          say what `run` would do; releases nothing
#   openenvelope-autoupdate status         the last outcome
#   openenvelope-autoupdate approve SHA    let one held (or earlier failed) commit through; CI must still pass
#   openenvelope-autoupdate pause|resume
#
# A release is held, not applied, when it changes the backup program (the backup gate pins its hash) or
# docker-compose.yml (a new image alone would not apply it), or when someone put the live version back by hand.
# A release that is not healthy is rolled back to the previous image. The database is never restored or
# deleted here: release-on-server.sh copies it before every release, and a release that touches the database
# code keeps one more copy, /data/pre-migration-*.db, that nothing deletes.
set -euo pipefail

state=${OE_STATE_DIR:-/var/lib/openenvelope-autoupdate}
# The folder the installer was given, so commands typed by hand look where the timer does.
conf=${OE_CONF:-/etc/openenvelope-autoupdate.env}
dir=${OE_DIR:-$(sed -n 's/^OE_DIR=//p' "$conf" 2>/dev/null || true)}
dir=${dir:-$HOME/openenvelope}
NOTIFY_CMD=${NOTIFY_CMD:-$(sed -n 's/^NOTIFY_CMD=//p' "$conf" 2>/dev/null | sed -E 's/^"(.*)"$/\1/' || true)}
name=${OE_CONTAINER:-openenvelope}
slug=${OE_SLUG:-seahyc/open-envelope}
repo=${OE_REPO:-https://github.com/$slug.git}
api=${OE_API:-https://api.github.com}
wait_seconds=${OE_HEALTH_SECONDS:-180}
release=${OE_RELEASE_SCRIPT:-$(dirname "$(readlink -f "$0")")/release-on-server.sh}
override=$dir/docker-compose.override.yml
mirror=$state/repo.git

say() { echo "openenvelope-autoupdate: $*"; }
status() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >"$state/status"; say "$*"; }
read_state() { cat "$state/$1" 2>/dev/null || true; }

# Tells the owner once per key; every run still logs. NOTIFY_CMD gets the message as its argument.
report() {
  local key=$1 message=$2
  status "$message"
  [[ $verb != check ]] || return 0
  grep -qxF -- "$key" "$state/reported" 2>/dev/null && return 0
  [[ -n $NOTIFY_CMD ]] || return 0 # not told, so not marked as told
  sh -c "$NOTIFY_CMD \"\$1\"" notify "Open Envelope auto-update: $message" || { say "the notify command failed"; return 0; }
  echo "$key" >>"$state/reported"
}
hold() {
  local down=
  healthy "$(live_tag)" || down="THE APP IS NOT HEALTHY. "
  report "hold $1 $down$2" "${down}HELD $1: $2. To release it anyway: openenvelope-autoupdate approve $1"
  exit 0
}
# For the waits that are normal for a while: tells the owner once the same one has lasted six hours.
stuck() {
  local since key
  read -r since key <<<"$(read_state waiting)"
  [[ $key == "$1" ]] || { since=$(date +%s); echo "$since $1" >"$state/waiting"; }
  if (($(date +%s) - since >= ${OE_STUCK_SECONDS:-21600})); then report "stuck $1" "$2"; else status "$2"; fi
}

live_tag() { sed -nE 's/^ +image: openenvelope:([^ ]+).*/\1/p' "$override"; }
healthy() { [[ $(docker inspect -f '{{.Config.Image}} {{.State.Health.Status}}' "$name" 2>/dev/null) == "openenvelope:$1 healthy" ]]; }
wait_healthy() {
  local waited
  for ((waited = 0; ; waited += 3)); do
    healthy "$1" && return 0
    ((waited >= wait_seconds)) && return 1
    sleep 3
  done
}

# Back to the image that ran before. The database is left as it is.
roll_back() {
  local tag=$1
  (
    flock -w 60 9 || exit 1
    sed -i -E "s|^( +image: openenvelope:).*|\1$tag|" "$override"
    cd "$dir" && docker compose up -d "$name" </dev/null
  ) 9>"$dir/.release.lock" || return 1
  wait_healthy "$tag"
}

undo_release() {
  local sha=$1 before=$2
  echo "$sha" >>"$state/bad"
  rm -f "$state/approved" # an approval covers one try
  if roll_back "$before"; then
    rm -f "$state/pending"
    report "failed $sha" "release ${sha:0:7} FAILED its health check and was rolled back to $before. The database was not restored"
  else
    report "down $sha" "release ${sha:0:7} FAILED and the rollback to $before is NOT healthy. Needs a person: see the journal, and the database copies in /data"
  fi
  exit 1
}

# success, pending, failed or unknown, from the push runs for exactly this commit.
ci_state() {
  local json
  json=$(curl -fsS --max-time 30 -H 'Accept: application/vnd.github+json' -H 'User-Agent: openenvelope-autoupdate' \
    "$api/repos/$slug/actions/runs?head_sha=$1&branch=main&event=push&per_page=100") || { echo unknown; return; }
  printf '%s' "$json" | python3 -I -c '
import json, sys
sha = sys.argv[1]
runs = [r for r in json.load(sys.stdin)["workflow_runs"]
        if r["head_sha"] == sha and r["head_branch"] == "main" and r["event"] == "push"]
ci = [r for r in runs if r["path"].split("@")[0] == ".github/workflows/ci.yml"]
if any(r["status"] == "completed" and r["conclusion"] not in ("success", "skipped", "neutral") for r in runs):
    print("failed")
elif not ci or any(r["status"] != "completed" for r in runs) or any(r["conclusion"] != "success" for r in ci):
    print("pending")
else:
    print("success")
' "$1" 2>/dev/null || echo unknown
}

verb=${1:-run}
mkdir -p "$state"
case $verb in
  status) cat "$state/status" 2>/dev/null || echo "no run yet"; [[ -e $state/paused ]] && echo paused; exit 0 ;;
  pause) touch "$state/paused"; say "paused"; exit 0 ;;
  resume) rm -f "$state/paused"; say "resumed"; exit 0 ;;
  approve)
    [[ ${2:-} =~ ^[0-9a-f]{40}$ ]] || { say "approve needs the full 40 character commit id" >&2; exit 2; }
    echo "$2" >"$state/approved"
    [[ ! -f $state/reported ]] || sed -i "/$2/d" "$state/reported" # a second failure is news
    say "approved $2"; exit 0 ;;
  run | check) ((EUID != 0)) || { say "run this as the user that runs the app, not as root" >&2; exit 2; } ;;
  *) say "unknown command $verb" >&2; exit 2 ;;
esac

exec 8>"$state/lock"
flock -n 8 || { say "another run is in progress"; exit 0; }

[[ -f $override && $(grep -cE "^ +image: openenvelope:" "$override") == 1 ]] ||
  { report "setup override" "$override must have one 'image: openenvelope:' line. Nothing was changed"; exit 1; }
trap 'report "error $(date +%F)" "stopped on an unexpected error at line $LINENO; see the journal"' ERR

# A run that was killed half way: if its image is live but not healthy, undo it.
if [[ $verb == run && -f $state/pending ]]; then
  read -r was_sha was_before <"$state/pending"
  if [[ $(live_tag) == "${was_sha:0:7}" ]] && ! wait_healthy "${was_sha:0:7}"; then
    undo_release "$was_sha" "$was_before"
  fi
  rm -f "$state/pending"
fi

[[ -d $mirror ]] || git clone -q --bare "$repo" "$mirror"
git -C "$mirror" fetch -q --prune "$repo" '+refs/heads/main:refs/heads/main' ||
  { stuck fetch "could not fetch the repository; will try again"; exit 1; }
[[ ! -f $state/reported ]] || sed -i '/^stuck fetch$/d' "$state/reported"
[[ $(read_state waiting) != *" fetch" ]] || rm -f "$state/waiting"
target=$(git -C "$mirror" rev-parse refs/heads/main)
tag=$(live_tag)
current=$(git -C "$mirror" rev-parse --verify -q "$tag^{commit}") ||
  { report "setup tag $tag" "the live image tag '$tag' is not a commit of the repository. Nothing was changed"; exit 1; }
[[ ! -f $state/reported ]] || sed -i '/^setup /d' "$state/reported"
# The newest commit ever seen live, however it got there: going back from it was a person's choice.
last=$(read_state last)
if [[ -z $last ]] || git -C "$mirror" merge-base --is-ancestor "$last" "$current" 2>/dev/null; then
  last=$current
  echo "$current" >"$state/last"
fi

[[ $target != "$current" ]] || { status "up to date at ${current:0:7}"; exit 0; }
[[ ! -e $state/paused ]] || { status "paused; live is ${current:0:7}, main is ${target:0:7}"; exit 0; }

if [[ $(read_state approved) != "$target" ]]; then
  ! grep -qxF "$target" "$state/bad" 2>/dev/null || hold "$target" "it failed to release before"
  git -C "$mirror" merge-base --is-ancestor "$current" "$target" ||
    hold "$target" "main does not contain the live commit ${current:0:7}"
  if [[ $last != "$current" ]] && git -C "$mirror" merge-base --is-ancestor "$current" "$last" 2>/dev/null; then
    hold "$target" "the live version was put back to the older ${current:0:7} by hand"
  fi
  git -C "$mirror" diff --quiet "$current" "$target" -- scripts/offsite-backup.py ||
    hold "$target" "it changes the backup program; update the backup gate first, or backups will be refused"
  git -C "$mirror" diff --quiet "$current" "$target" -- docker-compose.yml ||
    hold "$target" "it changes docker-compose.yml; update the server's copy by hand"
fi

ci=$(ci_state "$target")
case $ci in
  success) ;;
  failed) report "ci $target" "not releasing ${target:0:7}: its CI failed"; exit 0 ;;
  *) stuck "ci $target" "waiting for CI on ${target:0:7} ($ci)"; exit 0 ;;
esac

# Paths, not contents: any change under the database code counts as a possible migration.
migration=$(git -C "$mirror" diff --name-only "$current" "$target" -- src/server | grep -E '(^|/)db/|migration|schema' || true)

if [[ $verb == check ]]; then
  say "would release ${target:0:7} over $tag${migration:+ (touches the database code)}"
  exit 0
fi

# release-on-server.sh deletes its own copies after a later healthy release, so a database change gets one it leaves.
if [[ -n $migration ]]; then
  copy=pre-migration-$(date -u +%Y%m%dT%H%M%SZ)-${target:0:7}.db
  docker exec -i "$name" sh -c 'set -eu; umask 077
    trap '\''[ $? = 0 ] || rm -f "/data/$1"'\'' EXIT # a copy that does not check out is not kept
    sqlite3 -bail /data/openenvelope.db ".backup '\''/data/$1'\''"
    [ "$(sqlite3 "/data/$1" "PRAGMA journal_mode=DELETE; PRAGMA integrity_check;" | tail -n 1)" = ok ]' sh "$copy" </dev/null ||
    { stuck "copy $target" "could not copy the database before the change in ${target:0:7}; not releasing it"; exit 1; }
  say "copied the database to /data/$copy before the database change"
fi

echo "$target $tag" >"$state/pending"
status "releasing ${target:0:7} over $tag"
code=0
output=$(OE_DIR=$dir OE_CONTAINER=$name OE_REPO=$repo OE_HEALTH_SECONDS=$wait_seconds bash "$release" "$target" 2>&1) || code=$?
printf '%s\n' "$output"

# A healthy new image is a release, even if the script failed at tidying up afterwards.
if ((code == 0)) || { [[ $(live_tag) == "${target:0:7}" ]] && healthy "${target:0:7}"; }; then
  ((code == 0)) || say "the release script reported an error, but ${target:0:7} is live and healthy"
  echo "$target" >"$state/last"
  rm -f "$state/pending" "$state/approved" "$state/attempts" "$state/waiting"
  status "released ${target:0:7}; healthy"
  exit 0
fi

# Only undo what this run switched; a release run by hand at the same time is left alone.
if [[ $output != *"Another release is running"* && $(live_tag) == "${target:0:7}" ]]; then
  undo_release "$target" "$tag"
fi
rm -f "$state/pending"
[[ $output != *"Another release is running"* ]] || { status "a release by hand is running; will try again"; exit 0; }

# Failed before the switch (build or database copy). Often passing, so try three times.
read -r tried count <<<"$(read_state attempts)"
[[ $tried == "$target" ]] || count=0
echo "$target $((count + 1))" >"$state/attempts"
if ((count + 1 >= 3)); then
  echo "$target" >>"$state/bad"
  rm -f "$state/approved"
  report "failed $target" "release ${target:0:7} FAILED three times before switching; $tag is still live"
else
  status "release ${target:0:7} failed before switching (try $((count + 1)) of 3); $tag is still live"
fi
exit 1
