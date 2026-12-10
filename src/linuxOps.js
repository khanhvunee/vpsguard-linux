const { execFile, exec } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

function commandExists(bin) {
  const dirs = (process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').split(':');
  for (const d of dirs) {
    if (!d) continue;
    try {
      const p = path.join(d, bin);
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return '';
  }
}

function runCmd(cmd, args = [], timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || err.message || 'Command failed').trim()));
      }
      resolve(stdout || '');
    });
  });
}

async function tryCmd(cmd, args = [], timeout = 8000) {
  try {
    return await runCmd(cmd, args, timeout);
  } catch {
    return '';
  }
}

function parseOsRelease() {
  const raw = readText('/etc/os-release');
  const map = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    map[k] = v;
  }
  return map;
}

class LinuxOpsService {
  constructor() {
    this.azCache = null;
    this.azAt = 0;
  }

  async getSystemAZ(force = false) {
    const now = Date.now();
    if (!force && this.azCache && now - this.azAt < 60_000) {
      return this.azCache;
    }

    const osRel = parseOsRelease();
    const [unameR, unameM, uptimeSince, virt, lscpuOut, lsblkOut, routesOut, tzOut, sysctlOut] = await Promise.all([
      tryCmd('uname', ['-r']),
      tryCmd('uname', ['-m']),
      tryCmd('uptime', ['-s']),
      tryCmd('systemd-detect-virt'),
      tryCmd('lscpu', ['-J']),
      tryCmd('lsblk', ['-J', '-b', '-o', 'NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,MODEL,ROTA,TRAN']),
      tryCmd('ip', ['-j', 'route']),
      tryCmd('timedatectl', ['show', '--property=Timezone', '--value']),
      tryCmd('sysctl', ['net.ipv4.tcp_congestion_control', 'net.ipv4.ip_forward', 'net.core.somaxconn', 'vm.swappiness']),
    ]);

    const cpuList = os.cpus();
    let lscpuMap = {};
    try {
      const parsed = JSON.parse(lscpuOut);
      for (const item of parsed.lscpu || []) {
        lscpuMap[item.field.replace(/:$/, '')] = item.data;
      }
    } catch {
      const plainCpu = await tryCmd('lscpu', []);
      for (const line of plainCpu.split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) lscpuMap[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
    }

    let blockDevices = [];
    try {
      const parsed = JSON.parse(lsblkOut);
      const flatten = (arr) => {
        for (const d of arr || []) {
          blockDevices.push({
            name: d.name,
            size: Number(d.size) || 0,
            type: d.type,
            fs: d.fstype || '',
            mount: d.mountpoint || '',
            model: d.model || '',
            rotational: Boolean(d.rota),
            tran: d.tran || '',
          });
          if (d.children) flatten(d.children);
        }
      };
      flatten(parsed.blockdevices);
    } catch {}

    let routes = [];
    try {
      const parsed = JSON.parse(routesOut);
      routes = (parsed || []).slice(0, 30).map((r) => ({
        dest: r.dst || '',
        nextHop: r.gateway || 'on-link',
        iface: r.dev || '',
        metric: r.metric || 0,
      }));
    } catch {}

    const sshdCfg = readText('/etc/ssh/sshd_config');
    const sshPortMatch = sshdCfg.match(/^\s*Port\s+(\d+)/m);
    const sshRootMatch = sshdCfg.match(/^\s*PermitRootLogin\s+(\S+)/m);
    const sshPassMatch = sshdCfg.match(/^\s*PasswordAuthentication\s+(\S+)/m);

    const ufwOut = await tryCmd('ufw', ['status']);
    const fail2banOut = await tryCmd('systemctl', ['is-active', 'fail2ban']);
    const apparmorOut = await tryCmd('aa-enabled');

    const envVars = Object.keys(process.env)
      .sort()
      .map((k) => ({
        name: k,
        value: /PASS|SECRET|TOKEN|KEY|AUTH|CRED|PWD/i.test(k) ? '********' : String(process.env[k]),
      }));

    const data = {
      os: {
        caption: osRel.PRETTY_NAME || `${os.type()} ${os.release()}`,
        version: osRel.VERSION_ID || os.release(),
        kernel: unameR.trim() || os.release(),
        arch: unameM.trim() || os.arch(),
        hostname: os.hostname(),
        lastBoot: uptimeSince.trim() || new Date(Date.now() - os.uptime() * 1000).toISOString(),
        tz: tzOut.trim() || readText('/etc/timezone') || Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: process.env.LANG || 'en_US.UTF-8',
      },
      hardware: {
        manufacturer: readText('/sys/class/dmi/id/sys_vendor') || 'Unknown',
        model: readText('/sys/class/dmi/id/product_name') || 'Linux System',
        biosVendor: readText('/sys/class/dmi/id/bios_vendor') || '—',
        biosVersion: readText('/sys/class/dmi/id/bios_version') || '—',
        biosDate: readText('/sys/class/dmi/id/bios_date') || '—',
        boardVendor: readText('/sys/class/dmi/id/board_vendor') || '—',
        boardProduct: readText('/sys/class/dmi/id/board_name') || '—',
        virtualization: virt.trim() || 'none',
        totalRam: os.totalmem(),
        logicalCpus: cpuList.length,
      },
      cpus: [
        {
          name: lscpuMap['Model name'] || cpuList[0]?.model?.trim() || 'Unknown CPU',
          vendor: lscpuMap['Vendor ID'] || '',
          arch: lscpuMap['Architecture'] || unameM.trim(),
          sockets: lscpuMap['Socket(s)'] || 1,
          coresPerSocket: lscpuMap['Core(s) per socket'] || cpuList.length,
          logical: cpuList.length,
          maxClockMhz: lscpuMap['CPU max MHz'] || cpuList[0]?.speed || '—',
          l1dCache: lscpuMap['L1d cache'] || '—',
          l2Cache: lscpuMap['L2 cache'] || '—',
          l3Cache: lscpuMap['L3 cache'] || '—',
          virtFlags: lscpuMap['Virtualization'] || '—',
        },
      ],
      blockDevices,
      routes,
      sysctl: sysctlOut
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const [k, v] = l.split('=').map((x) => x.trim());
          return { key: k, value: v };
        }),
      security: {
        sshPort: sshPortMatch ? sshPortMatch[1] : '22',
        permitRoot: sshRootMatch ? sshRootMatch[1] : 'default',
        passwordAuth: sshPassMatch ? sshPassMatch[1] : 'default',
        ufwStatus: ufwOut ? (ufwOut.split('\n')[0] || 'unknown') : 'not installed',
        fail2ban: fail2banOut.trim() || 'inactive',
        apparmor: apparmorOut.trim() || 'unknown',
      },
      env: envVars,
    };

    this.azCache = data;
    this.azAt = now;
    return data;
  }

  async getProcesses() {
    const out = await runCmd('ps', [
      '-eo',
      'pid,ppid,user:20,%cpu,%mem,rss,nlwp,stat,etime,comm,args',
      '--sort=-rss',
    ]);
    const list = [];
    for (const line of out.split('\n').slice(1)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/);
      if (!m) continue;
      list.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        user: m[3],
        cpuPct: Number(m[4]),
        memPct: Number(m[5]),
        memBytes: Number(m[6]) * 1024,
        threads: Number(m[7]),
        stat: m[8],
        elapsed: m[9],
        name: m[10],
        cmd: m[11]?.slice(0, 220) || m[10],
      });
    }
    return list;
  }

  async killProcess(pid, signal = 'SIGTERM') {
    const numPid = Number(pid);
    if (!Number.isInteger(numPid) || numPid <= 1 || numPid === process.pid) {
      throw new Error('Protected or invalid PID');
    }
    const sig = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
    process.kill(numPid, sig);
    return { ok: true, message: `Sent ${sig} to PID ${numPid}` };
  }

  async getServices() {
    const out = await runCmd('systemctl', [
      'list-units',
      '--type=service',
      '--all',
      '--no-pager',
      '--no-legend',
      '--plain',
    ]);
    const list = [];
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^(\S+\.service)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const unit = m[1].replace(/\.service$/, '');
      list.push({
        name: unit,
        load: m[2],
        state: m[3], // active / inactive / failed
        sub: m[4],   // running / exited / dead
        description: m[5],
      });
    }
    return list;
  }

  async serviceAction(name, op) {
    if (!name || !/^[a-zA-Z0-9_.@\-]+$/.test(name)) {
      throw new Error('Invalid service name');
    }
    const allowed = ['start', 'stop', 'restart', 'enable', 'disable', 'reload'];
    if (!allowed.includes(op)) throw new Error('Unsupported service operation');
    await runCmd('systemctl', [op, `${name}.service`]);
    const state = (await tryCmd('systemctl', ['is-active', `${name}.service`])).trim() || 'unknown';
    return { ok: true, state };
  }

  async getConnections() {
    const out = await tryCmd('ss', ['-tunap']);
    const rows = [];
    for (const line of out.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5) continue;
      const proto = parts[0].toUpperCase();
      const rawState = parts[1];
      const local = parts[4];
      const remote = parts[5] || '*:*';
      const procPart = parts.slice(6).join(' ');
      let processName = '';
      let pid = 0;
      const pm = procPart.match(/"([^"]+)",pid=(\d+)/);
      if (pm) {
        processName = pm[1];
        pid = Number(pm[2]);
      }
      const splitAddr = (s) => {
        const idx = s.lastIndexOf(':');
        if (idx <= 0) return [s, '*'];
        return [s.slice(0, idx).replace(/^\[|\]$/g, ''), s.slice(idx + 1)];
      };
      const [localAddr, localPort] = splitAddr(local);
      const [remoteAddr, remotePort] = splitAddr(remote);
      const state = rawState === 'ESTAB' ? 'Established' : rawState === 'LISTEN' ? 'Listen' : rawState === 'TIME-WAIT' ? 'TimeWait' : rawState;
      rows.push({ proto, localAddr, localPort, remoteAddr, remotePort, state, pid, process: processName || 'kernel' });
    }
    return rows;
  }

  async detectFirewallBackend() {
    if (commandExists('ufw')) return 'ufw';
    if (commandExists('firewall-cmd')) {
      const st = await tryCmd('firewall-cmd', ['--state']);
      if (/running/i.test(st)) return 'firewalld';
    }
    if (commandExists('iptables')) return 'iptables';
    return 'none';
  }

  async getFirewall() {
    const backend = await this.detectFirewallBackend();
    if (backend === 'ufw') {
      const out = await tryCmd('ufw', ['status', 'numbered']);
      const active = /Status:\s*active/i.test(out);
      const rules = [];
      for (const line of out.split('\n')) {
        const m = line.match(/^\[\s*(\d+)\]\s+(.+?)\s+(ALLOW|DENY|REJECT|LIMIT)\s+(IN|OUT)?\s*(.+)$/i);
        if (m) {
          rules.push({
            id: m[1],
            name: m[1],
            displayName: `${m[2].trim()} (${m[5].trim()})`,
            direction: (m[4] || 'IN').toUpperCase() === 'OUT' ? 'Outbound' : 'Inbound',
            action: m[3].toUpperCase() === 'ALLOW' ? 'Allow' : 'Block',
            target: m[2].trim(),
            source: m[5].trim(),
          });
        }
      }
      return { backend: 'ufw', active, rules };
    }

    if (backend === 'firewalld') {
      const portsOut = await tryCmd('firewall-cmd', ['--list-ports']);
      const svcsOut = await tryCmd('firewall-cmd', ['--list-services']);
      const rules = [];
      for (const p of portsOut.split(/\s+/).filter(Boolean)) {
        rules.push({ id: `port:${p}`, name: p, displayName: `Port ${p}`, direction: 'Inbound', action: 'Allow', target: p, source: 'Any' });
      }
      for (const s of svcsOut.split(/\s+/).filter(Boolean)) {
        rules.push({ id: `svc:${s}`, name: s, displayName: `Service ${s}`, direction: 'Inbound', action: 'Allow', target: s, source: 'Any' });
      }
      return { backend: 'firewalld', active: true, rules };
    }

    if (backend === 'iptables') {
      const out = await tryCmd('iptables', ['-L', 'INPUT', '-n', '--line-numbers']);
      const rules = [];
      for (const line of out.split('\n').slice(2)) {
        const p = line.trim().split(/\s+/);
        if (p.length < 6) continue;
        rules.push({
          id: p[0],
          name: p[0],
          displayName: `${p[2].toUpperCase()} ${p[4]} -> ${p[5]} ${p.slice(6).join(' ')}`,
          direction: 'Inbound',
          action: p[1] === 'ACCEPT' ? 'Allow' : 'Block',
          target: p[2],
          source: p[4],
        });
      }
      return { backend: 'iptables', active: true, rules };
    }

    return { backend, active: false, rules: [] };
  }

  async toggleFirewall(enabled) {
    const backend = await this.detectFirewallBackend();
    if (backend === 'ufw') {
      if (enabled) await runCmd('ufw', ['--force', 'enable']);
      else await runCmd('ufw', ['disable']);
      return { ok: true };
    }
    if (backend === 'firewalld') {
      await runCmd('systemctl', [enabled ? 'start' : 'stop', 'firewalld']);
      return { ok: true };
    }
    throw new Error(`Firewall toggle not supported on backend: ${backend}`);
  }

  async addFirewallRule({ action, protocol, port, remoteIp }) {
    const backend = await this.detectFirewallBackend();
    const act = action === 'Block' ? 'deny' : 'allow';
    const proto = ['tcp', 'udp'].includes(String(protocol).toLowerCase()) ? String(protocol).toLowerCase() : '';
    const cleanPort = String(port || '').trim();
    const cleanIp = String(remoteIp || '').trim();

    if (cleanPort && !/^\d+(:\d+)?$/.test(cleanPort)) throw new Error('Invalid port (use 80 or 3000:3010)');
    if (cleanIp && cleanIp !== 'Any' && !/^[0-9a-fA-F.:/]+$/.test(cleanIp)) throw new Error('Invalid IP/CIDR');

    if (backend === 'ufw') {
      const args = [act];
      if (cleanIp && cleanIp !== 'Any') {
        args.push('from', cleanIp);
        if (cleanPort) args.push('to', 'any', 'port', cleanPort);
      } else if (cleanPort) {
        args.push(proto ? `${cleanPort}/${proto}` : cleanPort);
      } else {
        throw new Error('Specify a port or remote IP');
      }
      await runCmd('ufw', args);
      return { ok: true };
    }

    if (backend === 'firewalld') {
      if (cleanPort && action === 'Allow' && (!cleanIp || cleanIp === 'Any')) {
        const pSpec = `${cleanPort.replace(':', '-')}/${proto || 'tcp'}`;
        await runCmd('firewall-cmd', ['--permanent', `--add-port=${pSpec}`]);
        await runCmd('firewall-cmd', ['--reload']);
        return { ok: true };
      }
      if (cleanIp && cleanIp !== 'Any') {
        const rich = `rule family="ipv4" source address="${cleanIp}" ${action === 'Block' ? 'reject' : 'accept'}`;
        await runCmd('firewall-cmd', ['--permanent', `--add-rich-rule=${rich}`]);
        await runCmd('firewall-cmd', ['--reload']);
        return { ok: true };
      }
      throw new Error('Specify port or remote IP for firewalld');
    }

    if (backend === 'iptables') {
      const target = action === 'Block' ? 'DROP' : 'ACCEPT';
      const args = ['-I', 'INPUT'];
      if (proto) args.push('-p', proto);
      else if (cleanPort) args.push('-p', 'tcp');
      if (cleanIp && cleanIp !== 'Any') args.push('-s', cleanIp);
      if (cleanPort) args.push('--dport', cleanPort);
      args.push('-j', target);
      await runCmd('iptables', args);
      return { ok: true };
    }
    throw new Error('No supported firewall (ufw/firewalld/iptables) found');
  }

  async deleteFirewallRule(id) {
    const cleanId = String(id || '').trim();
    const backend = await this.detectFirewallBackend();
    if (backend === 'firewalld' && cleanId.startsWith('port:')) {
      const pSpec = cleanId.slice(5);
      await runCmd('firewall-cmd', ['--permanent', `--remove-port=${pSpec}`]);
      await runCmd('firewall-cmd', ['--reload']);
      return { ok: true };
    }
    if (!/^\d+$/.test(cleanId)) throw new Error('Invalid rule number');
    if (backend === 'ufw') {
      await runCmd('ufw', ['--force', 'delete', cleanId]);
      return { ok: true };
    }
    if (backend === 'iptables') {
      await runCmd('iptables', ['-D', 'INPUT', cleanId]);
      return { ok: true };
    }
    throw new Error('Unsupported firewall backend');
  }

  async toggleNic(name, enabled) {
    if (!name || !/^[a-zA-Z0-9_.\-]+$/.test(name) || name === 'lo') {
      throw new Error('Invalid or protected interface');
    }
    await runCmd('ip', ['link', 'set', 'dev', name, enabled ? 'up' : 'down']);
    return { ok: true };
  }

  async setDns(dnsList) {
    const clean = (dnsList || []).filter((d) => /^[0-9a-fA-F.:]+$/.test(d));
    if (clean.length === 0) throw new Error('Provide at least one valid DNS IP');
    const content = clean.map((d) => `nameserver ${d}`).join('\n') + '\n';
    fs.writeFileSync('/etc/resolv.conf', content, 'utf8');
    return { ok: true };
  }

  async flushDns() {
    const out = await tryCmd('resolvectl', ['flush-caches']);
    if (!out) await tryCmd('systemd-resolve', ['--flush-caches']);
    return { ok: true, message: 'DNS cache flushed' };
  }

  async netDiag(tool, target, port = 80) {
    if (!target || !/^[a-zA-Z0-9.\-:]+$/.test(target)) throw new Error('Invalid host or IP');
    if (tool === 'ping') {
      return { ok: true, output: await runCmd('ping', ['-c', '4', target], 15000) };
    }
    if (tool === 'tracert') {
      if (commandExists('traceroute')) return { ok: true, output: await runCmd('traceroute', ['-n', '-m', '15', target], 25000) };
      return { ok: true, output: await runCmd('tracepath', ['-n', target], 25000) };
    }
    if (tool === 'dns') {
      if (commandExists('dig')) return { ok: true, output: await runCmd('dig', ['+noall', '+answer', target]) };
      return { ok: true, output: await runCmd('getent', ['ahosts', target]) };
    }
    if (tool === 'port') {
      const p = Number(port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Invalid TCP port');
      const result = await new Promise((resolve) => {
        const start = Date.now();
        const sock = new net.Socket();
        sock.setTimeout(4000);
        sock.connect(p, target, () => {
          const ms = Date.now() - start;
          sock.destroy();
          resolve(`TCP ${target}:${p} -> OPEN (${ms}ms)`);
        });
        sock.on('timeout', () => {
          sock.destroy();
          resolve(`TCP ${target}:${p} -> TIMEOUT`);
        });
        sock.on('error', (e) => {
          resolve(`TCP ${target}:${p} -> CLOSED (${e.message})`);
        });
      });
      return { ok: true, output: result };
    }
    throw new Error('Unsupported diagnostic tool');
  }

  async getUsersAndSsh() {
    const passwd = readText('/etc/passwd');
    const users = [];
    for (const line of passwd.split('\n')) {
      const p = line.split(':');
      if (p.length < 7) continue;
      const uid = Number(p[2]);
      const shell = p[6];
      if (uid === 0 || (uid >= 1000 && uid < 65000) || !/nologin|false|sync/.test(shell)) {
        const stOut = await tryCmd('passwd', ['-S', p[0]]);
        const locked = /\sL\s/.test(stOut);
        users.push({ name: p[0], uid, home: p[5], shell, enabled: !locked });
      }
    }

    const whoOut = await tryCmd('who', []);
    const sessions = [];
    for (const line of whoOut.split('\n')) {
      const m = line.trim().match(/^(\S+)\s+(\S+)\s+(\S+\s+\S+)(?:\s+\(([^)]+)\))?/);
      if (m) {
        sessions.push({
          username: m[1],
          tty: m[2],
          loginTime: m[3],
          remoteIp: m[4] || 'local',
        });
      }
    }
    return { users, sessions };
  }

  async userSshAction({ op, username, tty }) {
    if (op === 'kick-tty') {
      if (!tty || !/^[a-zA-Z0-9/]+$/.test(tty)) throw new Error('Invalid TTY');
      await runCmd('pkill', ['-KILL', '-t', tty]);
      return { ok: true };
    }
    if (op === 'lock-user' || op === 'unlock-user') {
      if (!username || !/^[a-zA-Z0-9_.\-]+$/.test(username) || username === 'root') {
        throw new Error('Invalid or protected username');
      }
      await runCmd('usermod', [op === 'lock-user' ? '-L' : '-U', username]);
      return { ok: true };
    }
    throw new Error('Unsupported operation');
  }

  async getLogs(source = 'journal', limit = 70) {
    const n = Math.max(10, Math.min(150, Number(limit) || 70));
    if (source === 'auth') {
      const p = fs.existsSync('/var/log/auth.log') ? '/var/log/auth.log' : '/var/log/secure';
      if (fs.existsSync(p)) {
        const out = await tryCmd('tail', ['-n', String(n), p]);
        return out.split('\n').filter(Boolean).reverse().map((l) => ({ time: '', unit: 'auth', level: /fail|invalid|error/i.test(l) ? 'Error' : 'Info', message: l }));
      }
      const j = await tryCmd('journalctl', ['-u', 'ssh', '-u', 'sshd', '-n', String(n), '--no-pager', '--reverse']);
      return j.split('\n').filter(Boolean).map((l) => ({ time: '', unit: 'sshd', level: /fail|invalid|error/i.test(l) ? 'Error' : 'Info', message: l }));
    }
    if (source === 'dmesg') {
      const out = await tryCmd('dmesg', ['--time-format=iso']);
      return out.split('\n').filter(Boolean).slice(-n).reverse().map((l) => ({ time: '', unit: 'kernel', level: /error|fail|warn/i.test(l) ? 'Warning' : 'Info', message: l }));
    }
    const jOut = await tryCmd('journalctl', ['-n', String(n), '--no-pager', '--reverse', '-o', 'short-iso']);
    return jOut.split('\n').filter(Boolean).map((l) => ({
      time: l.slice(0, 24),
      unit: 'systemd',
      level: /error|crit|emerg|fail/i.test(l) ? 'Error' : /warn/i.test(l) ? 'Warning' : 'Info',
      message: l,
    }));
  }

  async powerAction(op) {
    if (op === 'drop-caches') {
      await runCmd('/bin/sh', ['-c', 'sync && echo 3 > /proc/sys/vm/drop_caches']);
      return { ok: true, message: 'Linux page cache & dentries cleared' };
    }
    if (op === 'clean-journal') {
      const out = await tryCmd('journalctl', ['--vacuum-time=2d']);
      return { ok: true, message: out || 'Cleaned old journal logs' };
    }
    if (op === 'restart') {
      exec('sleep 2 && reboot');
      return { ok: true, message: 'VPS rebooting in 2 seconds' };
    }
    if (op === 'shutdown') {
      exec('sleep 2 && shutdown -h now');
      return { ok: true, message: 'VPS shutting down in 2 seconds' };
    }
    throw new Error('Unsupported power action');
  }

  async quickShell(command) {
    if (!command || typeof command !== 'string') throw new Error('Empty command');
    return new Promise((resolve) => {
      exec(command, { shell: '/bin/bash', timeout: 25000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        const out = [stdout, stderr].filter(Boolean).join('\n');
        resolve({ ok: !err, output: out || (err ? err.message : '(no output)') });
      });
    });
  }
}

module.exports = LinuxOpsService;
