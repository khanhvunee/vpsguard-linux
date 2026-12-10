# VPSGUARD LINUX-NX — Linux VPS Monitor & Control Panel

A real-time, Keenetic NX31-inspired monitoring and full administration web panel for **Linux VPS** (Ubuntu, Debian, CentOS, AlmaLinux, Rocky Linux, Arch, Alpine) — bilingual **English / Tiếng Việt**, responsive on desktop & mobile.

> Looking for the Windows version? See **[vpsguard-windows](https://github.com/khanhvunee/vpsguard-windows)**.

## Key Features
- **Real-time 1-Second Native Telemetry (`/proc` & `/sys`)**:
  - **Network**: RX / TX (`bit/s`), total bytes, 3-minute traffic totals, IPv4/IPv6, Gateway, Subnet Mask, MAC, MTU, Link Speed, DNS (`/etc/resolv.conf`).
  - **CPU & Memory**: Total & per-core CPU %, Load Average (`1m / 5m / 15m`), Context Switches/s, Processes/Threads/Open FDs, Physical RAM, Buffers+Cache, Swap.
  - **Disk I/O & Mounts**: Real-time Read/Write throughput (`/proc/diskstats`) and mounted filesystems (`df -B1`).
  - **TCP Sockets & Alerts**: Live `ESTABLISHED`, `LISTEN`, `TIME_WAIT` counters from `/proc/net/tcp` and configurable alerts.
- **System Info (A–Z)**: OS Release, Kernel, DMI/BIOS/Motherboard, Virtualization (`systemd-detect-virt`), `lscpu`, `lsblk`, Routing Table, `sysctl`, SSH/UFW/Fail2ban/AppArmor status, Environment Variables (sensitive keys masked), JSON export.
- **Full VPS Management**:
  - Network Interfaces (`ip link up/down`, DNS config, Flush DNS)
  - Active Connections (`ss -tunap`) + 1-click IP Block / Kill Process
  - Network Diagnostics (`Ping`, `TCP Port Check`, `DNS Lookup`, `Traceroute`)
  - Processes Manager (`ps` + `SIGTERM` / `SIGKILL`)
  - Systemd Services Control (`Start`, `Stop`, `Restart`)
  - Linux Firewall (auto-detects **UFW**, **firewalld**, or **iptables**)
  - Users & SSH Sessions (`who`, `/etc/passwd` — kick TTY session, lock/unlock user)
  - Logs (`journalctl`, `auth.log`/`secure`, `dmesg`) + Admin Quick Bash Console
  - Maintenance & Power (Drop PageCache, Vacuum Journal, Reboot/Shutdown)
- **Security & Authentication**:
  - First-run Admin Setup Wizard (no hardcoded default passwords)
  - `scrypt` password hashing + `HttpOnly; SameSite=Strict` HMAC-SHA256 cookies + CSRF (`X-CSRF-Token`)
  - Optional **2FA / TOTP** (Google Authenticator / Authy compatible with QR code)
  - Brute-force rate limiting & lockout + CIDR IP Allowlist + Session Revocation + Audit Log

---

## One-Line Quick Install (Ubuntu / Debian / CentOS / Alma / Rocky / Arch)
```bash
curl -fsSL https://raw.githubusercontent.com/khanhvunee/vpsguard-linux/main/install.sh | sudo bash
```
Or download **`vpsguard-linux-setup.sh`** from **[Releases](https://github.com/khanhvunee/vpsguard-linux/releases/latest)** and run:
```bash
sudo bash vpsguard-linux-setup.sh --port 3080 --yes
```

The installer automatically:
1. Installs Node.js 22 LTS if not present (`>= 18`).
2. Installs VPSGUARD into `/opt/vpsguard` (preserving `/opt/vpsguard/data` on upgrades).
3. Registers & starts the `vpsguard` `systemd` service (`systemctl status vpsguard`).
4. Opens the Web UI port in `ufw` or `firewalld` if active.
5. Creates `vpsguard-uninstall` for clean removal.

## Run from Source
```bash
git clone https://github.com/khanhvunee/vpsguard-linux.git
cd vpsguard-linux
npm install
npm start
```

## License
MIT License — see [LICENSE](LICENSE).
