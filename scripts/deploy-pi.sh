#!/usr/bin/env bash
# Build, pack, copy and install the plugin on a Pi running the Homebridge apt/image install.
# Usage: scripts/deploy-pi.sh [user@host]   (or set HB_HOST)
set -euo pipefail

HOST="${1:-${HB_HOST:?usage: $0 user@host (or set HB_HOST)}}"
HB_DIR="${HB_DIR:-/var/lib/homebridge}"          # Homebridge storage + plugin dir
HB_NODE_BIN="${HB_NODE_BIN:-/opt/homebridge/bin}" # Node/npm bundled with Homebridge
# Stable name inside HB_DIR so package.json's file: reference survives later plugin installs from the UI.
REMOTE_TGZ="$HB_DIR/homebridge-homemanager-link-dev.tgz"

cd "$(dirname "$0")/.."

npm run build
TGZ="$(npm pack --silent | tail -n1)"
trap 'rm -f "$TGZ"' EXIT

scp "$TGZ" "$HOST:/tmp/$TGZ"

ssh -t "$HOST" "set -e
  sudo install -o homebridge -g homebridge -m 644 '/tmp/$TGZ' '$REMOTE_TGZ'
  rm -f '/tmp/$TGZ'
  sudo -u homebridge env PATH='$HB_NODE_BIN':\"\$PATH\" npm --prefix '$HB_DIR' install '$REMOTE_TGZ'
  sudo hb-service restart"

echo "Deployed $TGZ to $HOST"