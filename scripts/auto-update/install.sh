#!/usr/bin/env bash
# Installs the auto-update timer on the server that runs the app. Run as root from a checkout of the
# commit you trust: these are the copies that run from then on, so later changes to them need a re-install.
#
#   sudo scripts/auto-update/install.sh [--user NAME] [--dir PATH]
#   sudo scripts/auto-update/install.sh --uninstall
#
# NAME (default: who ran sudo) must be able to use Docker; PATH (default: ~NAME/openenvelope) is the
# folder with docker-compose.override.yml. Uninstall leaves the app, its data and the update state alone.
set -euo pipefail

unit=openenvelope-autoupdate
lib=/usr/local/lib/$unit
bin=/usr/local/bin/$unit
conf=/etc/$unit.env
user=${SUDO_USER:-}
dir=
uninstall=

die() { echo "error: $*" >&2; exit 1; }
while (($#)); do
  case $1 in
    --user) user=${2:?}; shift 2 ;;
    --dir) dir=${2:?}; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done
((EUID == 0)) || die "run as root"

if [[ -n $uninstall ]]; then
  systemctl disable --now "$unit.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/$unit.service" "/etc/systemd/system/$unit.timer" "$bin"
  rm -rf "$lib"
  systemctl daemon-reload
  echo "Removed. Kept: $conf, /var/lib/$unit, the app and its data."
  exit 0
fi

[[ -n $user && $user != root ]] || die "say which user runs the app: --user NAME"
home=$(getent passwd "$user" | cut -d: -f6)
[[ -n $home ]] || die "no such user: $user"
dir=${dir:-$home/openenvelope}
[[ -f $dir/docker-compose.override.yml ]] || die "$dir/docker-compose.override.yml not found (use --dir)"
[[ $(grep -cE "^ +image: openenvelope:" "$dir/docker-compose.override.yml") == 1 ]] ||
  die "the override file must have one 'image: openenvelope:' line"
for need in git curl flock python3 docker runuser; do command -v "$need" >/dev/null || die "$need is not installed"; done
runuser -u "$user" -- docker info >/dev/null 2>&1 || die "$user cannot use Docker"

here=$(cd "$(dirname "$0")" && pwd)
install -d -m 755 "$lib"
install -m 755 "$here/openenvelope-autoupdate.sh" "$lib/$unit"
install -m 755 "$here/../release-on-server.sh" "$lib/release-on-server.sh"
ln -sfn "$lib/$unit" "$bin"
install -d -m 700 -o "$user" "/var/lib/$unit"
[[ -f $conf ]] || install -m 640 -g "$(id -gn "$user")" /dev/stdin "$conf" <<CONF
OE_DIR=$dir
# A command that tells a person about failed and held releases; the message is added as its last argument.
NOTIFY_CMD=
CONF

sed "s|@USER@|$user|" "$here/$unit.service" >"/etc/systemd/system/$unit.service"
install -m 644 "$here/$unit.timer" "/etc/systemd/system/$unit.timer"
systemctl daemon-reload

echo "What the first run would do:"
runuser -u "$user" -- env HOME="$home" OE_DIR="$dir" "$bin" check
systemctl enable --now "$unit.timer"
echo "Installed. Logs: journalctl -u $unit    Undo: sudo $0 --uninstall"
