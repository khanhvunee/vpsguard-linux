#!/usr/bin/env bash
set -euo pipefail

URL="https://github.com/khanhvunee/vpsguard-linux/releases/latest/download/vpsguard-linux-setup.sh"
TMP="/tmp/vpsguard-linux-setup.sh"

echo "Downloading VPSGUARD LINUX-NX installer..."
curl -fsSL "$URL" -o "$TMP"
chmod +x "$TMP"
bash "$TMP" "$@"
rm -f "$TMP"
