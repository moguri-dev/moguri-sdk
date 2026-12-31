#!/bin/sh
# Unlocks a keyring for Moguri's data key and credentials, then serves. Nothing is ever stored in plain text.
set -eu
password="${MOGURI_KEYRING_PASSWORD_FILE:-/run/secrets/moguri-keyring}"
if [ ! -s "$password" ]; then
  echo "Moguri needs a password for its keyring. Mount a file with one at $password (see docs/headless-host.md). Nothing was started." >&2
  exit 1
fi
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/moguri-runtime}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
dbus-uuidgen --ensure=/tmp/moguri-machine-id
DBUS_SESSION_BUS_ADDRESS="$(dbus-daemon --session --fork --nopidfile --print-address)"
export DBUS_SESSION_BUS_ADDRESS
tr -d '\r\n' < "$password" | gnome-keyring-daemon --unlock --components=secrets > /dev/null
exec moguri-serve "$@"
