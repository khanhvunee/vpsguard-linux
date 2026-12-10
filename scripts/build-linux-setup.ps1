$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$distDir = Join-Path $root "dist"
$stageDir = Join-Path $distDir "stage"
$tarPath = Join-Path $distDir "payload.tar.gz"
$outSh = Join-Path $distDir "vpsguard-linux-setup.sh"

Write-Host "[1/3] Preparing Linux staging directory..."
if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
if (Test-Path $tarPath) { Remove-Item $tarPath -Force }
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

Copy-Item (Join-Path $root "server.js") $stageDir
Copy-Item (Join-Path $root "package.json") $stageDir
Copy-Item (Join-Path $root "README.md") $stageDir
Copy-Item (Join-Path $root "LICENSE") $stageDir
Copy-Item (Join-Path $root "src") (Join-Path $stageDir "src") -Recurse
Copy-Item (Join-Path $root "public") (Join-Path $stageDir "public") -Recurse

$runtimeModules = @(
  "ws","qrcode","dijkstrajs","encode-utf8","pngjs","yargs","yargs-parser","camelcase",
  "cliui","decamelize","emoji-regex","find-up","get-caller-file","is-fullwidth-code-point",
  "locate-path","p-limit","p-locate","p-try","path-exists","require-directory",
  "require-main-filename","set-blocking","string-width","strip-ansi","which-module",
  "wrap-ansi","y18n","ansi-regex","ansi-styles","color-convert","color-name"
)
$nmDest = Join-Path $stageDir "node_modules"
New-Item -ItemType Directory -Force -Path $nmDest | Out-Null
foreach ($m in $runtimeModules) {
  $srcMod = Join-Path $root "node_modules\$m"
  if (Test-Path $srcMod) {
    Copy-Item $srcMod (Join-Path $nmDest $m) -Recurse
  }
}

Write-Host "[2/3] Creating tar.gz archive..."
Push-Location $stageDir
try {
  tar.exe -czf "$tarPath" .
  if ($LASTEXITCODE -ne 0) { throw "tar.exe failed" }
} finally {
  Pop-Location
}

Write-Host "[3/3] Building self-extracting vpsguard-linux-setup.sh..."
$header = @'
#!/usr/bin/env bash
set -euo pipefail

# VPSGUARD LINUX-NX — Single-File Self-Extracting Installer
PORT="${PORT:-3080}"
INSTALL_DIR="${INSTALL_DIR:-/opt/vpsguard}"
AUTO_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    -y|--yes) AUTO_YES=1; shift ;;
    *) shift ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "[ERROR] Please run as root: sudo bash $0"
  exit 1
fi

echo "=========================================="
echo "  VPSGUARD LINUX-NX — Setup Installer"
echo "=========================================="

if [[ $AUTO_YES -eq 0 && -t 0 ]]; then
  read -r -p "Install directory [$INSTALL_DIR]: " inp_dir || true
  [[ -n "${inp_dir:-}" ]] && INSTALL_DIR="$inp_dir"
  read -r -p "Web UI Port [$PORT]: " inp_port || true
  [[ -n "${inp_port:-}" ]] && PORT="$inp_port"
fi

install_node() {
  echo "[1/5] Checking Node.js runtime..."
  if command -v node >/dev/null 2>&1; then
    VER=$(node -v | sed 's/^v//' | cut -d. -f1)
    if [[ "${VER:-0}" -ge 18 ]]; then
      echo "      Found Node.js $(node -v)"
      return 0
    fi
  fi
  echo "      Installing Node.js 22 LTS..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates gnupg
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y -qq nodejs
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q curl ca-certificates
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    dnf install -y -q nodejs
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q curl ca-certificates
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    yum install -y -q nodejs
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache nodejs npm bash curl
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm nodejs npm
  else
    echo "[ERROR] Unsupported package manager. Please install Node.js >= 18 manually."
    exit 1
  fi
}

install_node
NODE_BIN=$(command -v node)

echo "[2/5] Extracting application to $INSTALL_DIR..."
systemctl stop vpsguard >/dev/null 2>&1 || true
mkdir -p "$INSTALL_DIR" "$INSTALL_DIR/data"

PAYLOAD_LINE=$(awk '/^__ARCHIVE_BELOW__$/ {print NR + 1; exit 0;}' "$0")
tail -n +"$PAYLOAD_LINE" "$0" | base64 -d | tar -xz -C "$INSTALL_DIR"

echo "[3/5] Configuring settings (port $PORT)..."
"$NODE_BIN" -e "
const fs = require('fs');
const p = '$INSTALL_DIR/data/settings.json';
let cfg = { port: $PORT, host: '0.0.0.0', panelName: 'VPSGUARD', panelModel: 'LINUX-NX', defaultLang: 'vi' };
if (fs.existsSync(p)) {
  try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(p, 'utf8')), port: $PORT }; } catch {}
}
fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
"

echo "[4/5] Configuring systemd service & uninstaller..."
cat >/etc/systemd/system/vpsguard.service <<EOF
[Unit]
Description=VPSGUARD LINUX-NX Monitor & Control Panel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$NODE_BIN $INSTALL_DIR/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

cat >/usr/local/bin/vpsguard-uninstall <<EOF
#!/usr/bin/env bash
set -e
systemctl stop vpsguard || true
systemctl disable vpsguard || true
rm -f /etc/systemd/system/vpsguard.service
systemctl daemon-reload || true
rm -rf "$INSTALL_DIR"
rm -f /usr/local/bin/vpsguard-uninstall
echo "VPSGUARD uninstalled."
EOF
chmod +x /usr/local/bin/vpsguard-uninstall

systemctl daemon-reload
systemctl enable --now vpsguard

echo "[5/5] Opening firewall port $PORT (if active)..."
if command -v ufw >/dev/null 2>&1 && ufw status | grep -qi "active"; then
  ufw allow "$PORT"/tcp >/dev/null || true
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd --permanent --add-port="$PORT"/tcp >/dev/null || true
  firewall-cmd --reload >/dev/null || true
fi

IP=$(hostname -I 2>/dev/null | awk '{print $1}' || echo "YOUR_VPS_IP")
echo ""
echo "=========================================="
echo "  VPSGUARD LINUX-NX INSTALLED!"
echo "  Local : http://127.0.0.1:$PORT"
echo "  Remote: http://$IP:$PORT"
echo "  Status: systemctl status vpsguard"
echo "  Remove: vpsguard-uninstall"
echo "=========================================="
exit 0
__ARCHIVE_BELOW__
'@

# Normalize header to LF (\n) and ensure trailing newline after __ARCHIVE_BELOW__
$headerLf = ($header -replace "`r`n", "`n").TrimEnd("`n") + "`n"
$tarBytes = [System.IO.File]::ReadAllBytes($tarPath)
$b64 = [Convert]::ToBase64String($tarBytes, [Base64FormattingOptions]::InsertLineBreaks) -replace "`r`n", "`n"

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($outSh, $headerLf + $b64 + "`n", $utf8NoBom)

Remove-Item $stageDir -Recurse -Force
Remove-Item $tarPath -Force

$kb = [math]::Round((Get-Item $outSh).Length / 1KB, 1)
Write-Host "SUCCESS! Built $outSh ($kb KB)"
