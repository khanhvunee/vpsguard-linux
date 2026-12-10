const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const HISTORY_LIMIT = 180;

function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

function execAsync(cmd, args = [], timeout = 6000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return resolve('');
      resolve(stdout || '');
    });
  });
}

class LinuxTelemetryService extends EventEmitter {
  constructor(getSettings) {
    super();
    this.getSettings = getSettings;
    this.timer = null;
    this.slowTick = 0;
    this.latest = null;
    this.history = [];
    this.alerts = [];
    this.lastAlertTimes = {};

    this.prevProcStat = null; // { total, cores, ctxt, ts }
    this.prevNet = {}; // iface -> { rx, tx }
    this.prevNetTs = Date.now();
    this.prevDisk = null; // { readSectors, writeSectors, ioMs, ts }

    // Cached slow metadata refreshed every 10s
    this.metaCache = {
      ipJson: [],
      routesJson: [],
      dns: [],
      volumes: [],
      firewall: [],
    };
  }

  start() {
    this.stop();
    this.#refreshSlowMeta().finally(() => {
      this.#collectTick();
      this.timer = setInterval(() => this.#collectTick(), 1000);
    });
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  #readCpuFromProc() {
    const raw = readText('/proc/stat');
    if (!raw) return null;
    const lines = raw.split('\n');
    let totalObj = null;
    const cores = {};
    let ctxt = 0;
    let procsRunning = 0;

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === 'cpu') {
        const nums = parts.slice(1).map(Number);
        const idle = (nums[3] || 0) + (nums[4] || 0);
        const total = nums.reduce((a, b) => a + (b || 0), 0);
        totalObj = { idle, total };
      } else if (/^cpu\d+$/.test(parts[0])) {
        const idx = Number(parts[0].slice(3));
        const nums = parts.slice(1).map(Number);
        const idle = (nums[3] || 0) + (nums[4] || 0);
        const total = nums.reduce((a, b) => a + (b || 0), 0);
        cores[idx] = { idle, total };
      } else if (parts[0] === 'ctxt') {
        ctxt = Number(parts[1]) || 0;
      } else if (parts[0] === 'procs_running') {
        procsRunning = Number(parts[1]) || 0;
      }
    }

    const now = Date.now();
    let cpuPct = 0;
    let ctxSwitches = 0;
    const corePcts = [];
    const osCpus = os.cpus();

    if (this.prevProcStat && totalObj) {
      const dTotal = Math.max(1, totalObj.total - this.prevProcStat.totalObj.total);
      const dIdle = Math.max(0, totalObj.idle - this.prevProcStat.totalObj.idle);
      cpuPct = Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10;

      const dt = Math.max(0.1, (now - this.prevProcStat.ts) / 1000);
      ctxSwitches = Math.max(0, Math.round((ctxt - this.prevProcStat.ctxt) / dt));

      for (const idxStr of Object.keys(cores).sort((a, b) => Number(a) - Number(b))) {
        const idx = Number(idxStr);
        const cur = cores[idx];
        const prev = this.prevProcStat.cores[idx];
        let pct = 0;
        if (prev) {
          const dtC = Math.max(1, cur.total - prev.total);
          const diC = Math.max(0, cur.idle - prev.idle);
          pct = Math.round(((dtC - diC) / dtC) * 1000) / 10;
        }
        corePcts.push({
          core: idx,
          speedMhz: osCpus[idx]?.speed || 0,
          pct: Math.max(0, Math.min(100, pct)),
        });
      }
    } else {
      for (let i = 0; i < osCpus.length; i++) {
        corePcts.push({ core: i, speedMhz: osCpus[i]?.speed || 0, pct: 0 });
      }
    }

    this.prevProcStat = { totalObj, cores, ctxt, ts: now };
    return {
      cpuPct: Math.max(0, Math.min(100, cpuPct)),
      cores: corePcts,
      ctxSwitches,
      procsRunning,
    };
  }

  #readMemFromProc() {
    const raw = readText('/proc/meminfo');
    const map = {};
    for (const line of raw.split('\n')) {
      const m = line.match(/^([^:]+):\s+(\d+)/);
      if (m) map[m[1]] = Number(m[2]) * 1024;
    }
    const total = map.MemTotal || os.totalmem();
    const free = map.MemFree || os.freemem();
    const avail = map.MemAvailable ?? free;
    const buffers = map.Buffers || 0;
    const cached = (map.Cached || 0) + (map.SReclaimable || 0);
    const used = Math.max(0, total - avail);
    const pct = total > 0 ? Math.round((used / total) * 1000) / 10 : 0;
    const swapTotal = map.SwapTotal || 0;
    const swapFree = map.SwapFree || 0;
    const swapUsed = Math.max(0, swapTotal - swapFree);

    return {
      total,
      used,
      free,
      avail,
      pct,
      cache: buffers + cached,
      commit: swapUsed, // Reused for Swap Used in Linux UI
      commitLimit: swapTotal, // Swap Total
    };
  }

  #readNetFromProc() {
    const raw = readText('/proc/net/dev');
    const now = Date.now();
    const dt = Math.max(0.1, (now - this.prevNetTs) / 1000);
    this.prevNetTs = now;

    const ipMap = {};
    for (const ifaceObj of this.metaCache.ipJson || []) {
      ipMap[ifaceObj.ifname] = ifaceObj;
    }
    const gwMap = {};
    for (const rt of this.metaCache.routesJson || []) {
      if (rt.dst === 'default' && rt.dev && rt.gateway) {
        if (!gwMap[rt.dev]) gwMap[rt.dev] = [];
        gwMap[rt.dev].push(rt.gateway);
      }
    }
    const osIfaces = os.networkInterfaces();

    const adapters = [];
    let totalRxBps = 0;
    let totalTxBps = 0;

    for (const line of raw.split('\n').slice(2)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const name = line.slice(0, idx).trim();
      const nums = line.slice(idx + 1).trim().split(/\s+/).map(Number);
      if (nums.length < 16) continue;

      const rxBytes = nums[0] || 0;
      const rxPackets = nums[1] || 0;
      const rxErrors = (nums[2] || 0) + (nums[3] || 0);
      const txBytes = nums[8] || 0;
      const txPackets = nums[9] || 0;
      const txErrors = (nums[10] || 0) + (nums[11] || 0);

      let rxBps = 0;
      let txBps = 0;
      if (this.prevNet[name]) {
        const dRx = rxBytes - this.prevNet[name].rx;
        const dTx = txBytes - this.prevNet[name].tx;
        if (dRx >= 0) rxBps = dRx / dt;
        if (dTx >= 0) txBps = dTx / dt;
      }
      this.prevNet[name] = { rx: rxBytes, tx: txBytes };

      const oper = readText(`/sys/class/net/${name}/operstate`).trim();
      const isLoop = name === 'lo';
      const status = isLoop || oper === 'up' || oper === 'unknown' ? (oper === 'down' ? 'Down' : 'Up') : 'Down';

      if (!isLoop && status === 'Up') {
        totalRxBps += rxBps;
        totalTxBps += txBps;
      }

      const speedMbps = Number(readText(`/sys/class/net/${name}/speed`).trim());
      const speed = !Number.isNaN(speedMbps) && speedMbps > 0 ? speedMbps * 1_000_000 : 0;
      const mtu = Number(readText(`/sys/class/net/${name}/mtu`).trim()) || 1500;
      const mac = readText(`/sys/class/net/${name}/address`).trim();
      const ifIndex = Number(readText(`/sys/class/net/${name}/ifindex`).trim()) || 0;

      const ipv4 = [];
      const ipv6 = [];
      const ipInfo = ipMap[name];
      if (ipInfo && Array.isArray(ipInfo.addr_info)) {
        for (const a of ipInfo.addr_info) {
          if (a.family === 'inet') ipv4.push({ ip: a.local, prefix: a.prefixlen });
          else if (a.family === 'inet6' && a.scope === 'global') ipv6.push({ ip: a.local, prefix: a.prefixlen });
        }
      } else if (osIfaces[name]) {
        for (const a of osIfaces[name]) {
          if (a.family === 'IPv4') {
            const prefix = a.cidr ? Number(a.cidr.split('/')[1]) : 24;
            ipv4.push({ ip: a.address, prefix });
          } else if (a.family === 'IPv6' && !a.internal) {
            ipv6.push({ ip: a.address, prefix: 64 });
          }
        }
      }

      adapters.push({
        id: name,
        name,
        desc: isLoop ? 'Linux Loopback Interface' : `Linux Network Interface (${name})`,
        type: isLoop ? 'Loopback' : 'Ethernet',
        status,
        speed,
        mac: mac === '00:00:00:00:00:00' ? '' : mac,
        mtu,
        rxBytes,
        txBytes,
        rxBps: Math.round(rxBps * 10) / 10,
        txBps: Math.round(txBps * 10) / 10,
        rxPkts: rxPackets,
        txPkts: txPackets,
        errors: rxErrors + txErrors,
        ifIndex,
        ipv4,
        ipv6,
        gateway: gwMap[name] || [],
        dns: isLoop ? [] : this.metaCache.dns,
      });
    }

    return {
      rxBps: Math.round(totalRxBps * 10) / 10,
      txBps: Math.round(totalTxBps * 10) / 10,
      adapters,
    };
  }

  #readDiskIoFromProc() {
    const raw = readText('/proc/diskstats');
    const now = Date.now();
    let readSectors = 0;
    let writeSectors = 0;
    let ioMs = 0;
    let devCount = 0;

    for (const line of raw.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 14) continue;
      const dev = parts[2];
      // Count whole disks (sda, vda, nvme0n1, xvda) and skip partitions/loop/ram
      if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(dev)) continue;
      readSectors += Number(parts[5]) || 0;
      writeSectors += Number(parts[9]) || 0;
      ioMs += Number(parts[12]) || 0;
      devCount++;
    }

    let readBps = 0;
    let writeBps = 0;
    let activePct = 0;
    if (this.prevDisk) {
      const dt = Math.max(0.1, (now - this.prevDisk.ts) / 1000);
      readBps = Math.max(0, Math.round(((readSectors - this.prevDisk.readSectors) * 512) / dt));
      writeBps = Math.max(0, Math.round(((writeSectors - this.prevDisk.writeSectors) * 512) / dt));
      if (devCount > 0) {
        const dIo = Math.max(0, ioMs - this.prevDisk.ioMs);
        activePct = Math.min(100, Math.round((dIo / (dt * 1000 * devCount)) * 1000) / 10);
      }
    }
    this.prevDisk = { readSectors, writeSectors, ioMs, ts: now };

    return {
      readBps,
      writeBps,
      activePct,
      volumes: this.metaCache.volumes,
    };
  }

  #readTcpCountsFromProc() {
    const counts = { established: 0, listen: 0, timeWait: 0, total: 0 };
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      const raw = readText(file);
      if (!raw) continue;
      for (const line of raw.split('\n').slice(1)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) continue;
        const st = parts[3];
        counts.total++;
        if (st === '01') counts.established++;
        else if (st === '0A') counts.listen++;
        else if (st === '06') counts.timeWait++;
      }
    }
    return counts;
  }

  #readProcessAndFdCounts() {
    let procCount = 0;
    try {
      const entries = fs.readdirSync('/proc');
      for (const e of entries) {
        if (/^\d+$/.test(e)) procCount++;
      }
    } catch {}
    let openFds = 0;
    const fileNr = readText('/proc/sys/fs/file-nr').trim().split(/\s+/);
    if (fileNr.length >= 1) openFds = Number(fileNr[0]) || 0;

    const loadParts = readText('/proc/loadavg').trim().split(/\s+/);
    const loadAvg = loadParts.slice(0, 3).map(Number);
    let threadCount = procCount;
    if (loadParts[3] && loadParts[3].includes('/')) {
      threadCount = Number(loadParts[3].split('/')[1]) || procCount;
    }
    return { procCount, threadCount, openFds, loadAvg };
  }

  async #refreshSlowMeta() {
    try {
      const [ipOut, rtOut, dfOut] = await Promise.all([
        execAsync('ip', ['-j', 'addr']),
        execAsync('ip', ['-j', 'route']),
        execAsync('df', ['-B1', '-P', '-T']),
      ]);

      try { if (ipOut) this.metaCache.ipJson = JSON.parse(ipOut); } catch {}
      try { if (rtOut) this.metaCache.routesJson = JSON.parse(rtOut); } catch {}
      if (!this.metaCache.routesJson || this.metaCache.routesJson.length === 0) {
        const procRt = readText('/proc/net/route');
        const fallbackRoutes = [];
        for (const line of procRt.split('\n').slice(1)) {
          const p = line.trim().split(/\s+/);
          if (p.length >= 3 && p[1] === '00000000') {
            const hex = p[2];
            if (/^[0-9A-Fa-f]{8}$/.test(hex)) {
              const gw = [
                parseInt(hex.slice(6, 8), 16),
                parseInt(hex.slice(4, 6), 16),
                parseInt(hex.slice(2, 4), 16),
                parseInt(hex.slice(0, 2), 16),
              ].join('.');
              fallbackRoutes.push({ dst: 'default', dev: p[0], gateway: gw });
            }
          }
        }
        if (fallbackRoutes.length > 0) this.metaCache.routesJson = fallbackRoutes;
      }

      const resolv = readText('/etc/resolv.conf');
      const dns = [];
      for (const line of resolv.split('\n')) {
        const m = line.trim().match(/^nameserver\s+(\S+)/);
        if (m) dns.push(m[1]);
      }
      this.metaCache.dns = dns;

      if (dfOut) {
        const vols = [];
        const seenMount = new Set();
        for (const line of dfOut.split('\n').slice(1)) {
          const p = line.trim().split(/\s+/);
          if (p.length < 7) continue;
          const fsType = p[1];
          if (/^(tmpfs|devtmpfs|squashfs|overlay|efivarfs|udev)$/.test(fsType)) continue;
          const mount = p[6];
          if (seenMount.has(mount)) continue;
          seenMount.add(mount);
          const size = Number(p[2]) || 0;
          const used = Number(p[3]) || 0;
          const free = Number(p[4]) || 0;
          vols.push({
            device: mount,
            label: p[0],
            fs: fsType,
            size,
            used,
            free,
            pct: size > 0 ? Math.round((used / size) * 1000) / 10 : 0,
          });
        }
        this.metaCache.volumes = vols;
      }

      // Firewall quick status
      const fw = [];
      const ufwOut = await execAsync('ufw', ['status']);
      if (ufwOut) {
        fw.push({ name: 'UFW', enabled: /Status:\s*active/i.test(ufwOut) });
      } else {
        const fwdOut = await execAsync('firewall-cmd', ['--state']);
        if (fwdOut) {
          fw.push({ name: 'firewalld', enabled: /running/i.test(fwdOut) });
        } else {
          const iptOut = await execAsync('iptables', ['-S']);
          if (iptOut) {
            const hasDropOrRules = iptOut.split('\n').length > 4 || /-P INPUT DROP/i.test(iptOut);
            fw.push({ name: 'iptables', enabled: hasDropOrRules });
          }
        }
      }
      this.metaCache.firewall = fw;
    } catch {}
  }

  #collectTick() {
    this.slowTick++;
    if (this.slowTick % 10 === 0) {
      this.#refreshSlowMeta();
    }

    const cpu = this.#readCpuFromProc() || { cpuPct: 0, cores: [], ctxSwitches: 0 };
    const mem = this.#readMemFromProc();
    const net = this.#readNetFromProc();
    const disk = this.#readDiskIoFromProc();
    const tcp = this.#readTcpCountsFromProc();
    const procInfo = this.#readProcessAndFdCounts();

    const tick = {
      ts: Date.now(),
      hostname: os.hostname(),
      uptimeSec: Math.floor(os.uptime()),
      cpuPct: cpu.cpuPct,
      cores: cpu.cores,
      cpuModel: os.cpus()[0]?.model?.trim() || 'Linux CPU',
      ctxSwitches: cpu.ctxSwitches,
      loadAvg: procInfo.loadAvg,
      mem,
      disk,
      procCount: procInfo.procCount,
      threadCount: procInfo.threadCount,
      handleCount: procInfo.openFds,
      net,
      tcp,
      firewall: this.metaCache.firewall,
    };

    this.latest = tick;
    this.history.push({
      ts: tick.ts,
      cpuPct: tick.cpuPct,
      memPct: tick.mem.pct,
      rxBps: tick.net.rxBps,
      txBps: tick.net.txBps,
      diskReadBps: tick.disk.readBps,
      diskWriteBps: tick.disk.writeBps,
    });
    if (this.history.length > HISTORY_LIMIT) this.history.shift();

    this.#checkAlerts(tick);
    this.emit('tick', tick);
  }

  #checkAlerts(tick) {
    const settings = this.getSettings();
    const alertsCfg = settings.alerts || {};
    const now = Date.now();
    const pushAlert = (key, level, messageKey, value, threshold) => {
      if (now - (this.lastAlertTimes[key] || 0) < 60_000) return;
      this.lastAlertTimes[key] = now;
      const entry = { id: `${key}-${now}`, ts: now, level, key, messageKey, value, threshold };
      this.alerts.unshift(entry);
      if (this.alerts.length > 50) this.alerts.pop();
    };

    if (tick.cpuPct >= (alertsCfg.cpuThreshold || 90)) {
      pushAlert('cpu_high', 'warn', 'alert_cpu_high', tick.cpuPct, alertsCfg.cpuThreshold);
    }
    if (tick.mem.pct >= (alertsCfg.ramThreshold || 90)) {
      pushAlert('ram_high', 'warn', 'alert_ram_high', tick.mem.pct, alertsCfg.ramThreshold);
    }
    const netMbps = ((tick.net.rxBps + tick.net.txBps) * 8) / 1_000_000;
    if (netMbps >= (alertsCfg.netMbpsThreshold || 5000)) {
      pushAlert('net_high', 'info', 'alert_net_high', Math.round(netMbps), alertsCfg.netMbpsThreshold);
    }
    for (const v of tick.disk.volumes) {
      if (v.pct >= (alertsCfg.diskThreshold || 90)) {
        pushAlert(`disk_${v.device}`, 'crit', 'alert_disk_high', `${v.device} ${v.pct}%`, alertsCfg.diskThreshold);
      }
    }
  }
}

module.exports = LinuxTelemetryService;
