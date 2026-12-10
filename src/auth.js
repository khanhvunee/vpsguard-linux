const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR, ensureDataDir } = require('./config');

const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SECRET_FILE = path.join(DATA_DIR, 'auth.secret');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.json');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function computeTotp(secretBase32, counter) {
  const key = base32Decode(secretBase32);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

function verifyTotp(secretBase32, token, window = 1) {
  const clean = String(token || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const step = Math.floor(Date.now() / 1000 / 30);
  for (let w = -window; w <= window; w++) {
    const expected = computeTotp(secretBase32, step + w);
    if (crypto.timingSafeEqual(Buffer.from(clean), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function getOrCreateSecret() {
  ensureDataDir();
  if (fs.existsSync(SECRET_FILE)) {
    const val = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (val.length >= 32) return val;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRET_FILE, secret, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

function ipMatchesCidr(ip, rule) {
  if (!rule) return false;
  const normIp = ip.replace(/^::ffff:/, '');
  const normRule = rule.trim().replace(/^::ffff:/, '');
  if (normIp === normRule) return true;
  if (!normRule.includes('/')) return false;
  const [subnet, bitsStr] = normRule.split('/');
  const bits = Number(bitsStr);
  if (Number.isNaN(bits) || bits < 0 || bits > 32) return false;
  const toInt = (addr) => {
    const p = addr.split('.').map(Number);
    if (p.length !== 4 || p.some((x) => Number.isNaN(x) || x < 0 || x > 255)) return null;
    return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  };
  const a = toInt(normIp);
  const b = toInt(subnet);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

class AuthService {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.secret = getOrCreateSecret();
    this.sessions = new Map(); // sessionId -> { id, userId, username, role, csrfToken, ip, userAgent, createdAt, expiresAt, lastSeenAt }
    this.loginFailures = new Map(); // key -> { count, lockedUntil }
    this.users = this.#loadUsers();
    this.auditLog = this.#loadAudit();

    // Optional env-based initial bootstrap
    if (this.users.length === 0 && process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
      this.createUser({
        username: process.env.ADMIN_USERNAME,
        password: process.env.ADMIN_PASSWORD,
        role: 'admin',
      });
    }
  }

  #loadUsers() {
    ensureDataDir();
    if (!fs.existsSync(USERS_FILE)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  #saveUsers() {
    ensureDataDir();
    fs.writeFileSync(USERS_FILE, JSON.stringify(this.users, null, 2), 'utf8');
  }

  #loadAudit() {
    ensureDataDir();
    if (!fs.existsSync(AUDIT_FILE)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  #saveAudit() {
    ensureDataDir();
    fs.writeFileSync(AUDIT_FILE, JSON.stringify(this.auditLog.slice(0, 500), null, 2), 'utf8');
  }

  recordAudit({ actor, ip, action, target = '', status = 'ok', details = '' }) {
    this.auditLog.unshift({
      id: crypto.randomUUID(),
      ts: Date.now(),
      actor: actor || 'system',
      ip: (ip || '').replace(/^::ffff:/, ''),
      action,
      target,
      status,
      details,
    });
    if (this.auditLog.length > 500) this.auditLog.length = 500;
    this.#saveAudit();
  }

  getAuditLogs(limit = 120) {
    return this.auditLog.slice(0, limit);
  }

  needsSetup() {
    return this.users.length === 0;
  }

  isIpAllowed(ip) {
    const list = this.getSettings().ipAllowlist || [];
    if (list.length === 0) return true;
    return list.some((rule) => ipMatchesCidr(ip, rule));
  }

  createUser({ username, password, role = 'viewer' }) {
    const cleanUser = String(username || '').trim();
    if (!/^[a-zA-Z0-9_.\-]{3,32}$/.test(cleanUser)) {
      throw new Error('Username must be 3-32 characters (letters, numbers, _, ., -)');
    }
    if (typeof password !== 'string' || password.length < 8) {
      throw new Error('Password must be at least 8 characters');
    }
    if (this.users.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
      throw new Error('Username already exists');
    }
    const user = {
      id: crypto.randomUUID(),
      username: cleanUser,
      role: role === 'admin' ? 'admin' : 'viewer',
      passwordHash: hashPassword(password),
      totpEnabled: false,
      totpSecret: null,
      createdAt: Date.now(),
      lastLoginAt: null,
    };
    this.users.push(user);
    this.#saveUsers();
    return this.sanitizeUser(user);
  }

  sanitizeUser(u) {
    return {
      id: u.id,
      username: u.username,
      role: u.role,
      totpEnabled: Boolean(u.totpEnabled),
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
    };
  }

  listUsers() {
    return this.users.map((u) => this.sanitizeUser(u));
  }

  deleteUser(userId, actorId) {
    if (userId === actorId) throw new Error('Cannot delete your own active account');
    const target = this.users.find((u) => u.id === userId);
    if (!target) throw new Error('User not found');
    const admins = this.users.filter((u) => u.role === 'admin');
    if (target.role === 'admin' && admins.length <= 1) {
      throw new Error('Cannot delete the last administrator account');
    }
    this.users = this.users.filter((u) => u.id !== userId);
    this.#saveUsers();
    for (const [sid, s] of this.sessions.entries()) {
      if (s.userId === userId) this.sessions.delete(sid);
    }
  }

  changePassword(userId, currentPassword, newPassword, skipCurrent = false) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error('User not found');
    if (!skipCurrent && !verifyPassword(currentPassword, user.passwordHash)) {
      throw new Error('Current password is incorrect');
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters');
    }
    user.passwordHash = hashPassword(newPassword);
    this.#saveUsers();
  }

  beginTotpSetup(userId) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error('User not found');
    const secret = generateTotpSecret();
    user.pendingTotpSecret = secret;
    const issuer = encodeURIComponent(this.getSettings().panelName || 'VPSGUARD');
    const account = encodeURIComponent(user.username);
    const otpauthUrl = `otpauth://totp/${issuer}:${account}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    return { secret, otpauthUrl };
  }

  enableTotp(userId, code) {
    const user = this.users.find((u) => u.id === userId);
    if (!user || !user.pendingTotpSecret) {
      throw new Error('No pending 2FA setup found');
    }
    if (!verifyTotp(user.pendingTotpSecret, code)) {
      throw new Error('Invalid 6-digit verification code');
    }
    user.totpSecret = user.pendingTotpSecret;
    user.totpEnabled = true;
    delete user.pendingTotpSecret;
    this.#saveUsers();
  }

  disableTotp(userId, password) {
    const user = this.users.find((u) => u.id === userId);
    if (!user) throw new Error('User not found');
    if (!verifyPassword(password, user.passwordHash)) {
      throw new Error('Password is incorrect');
    }
    user.totpEnabled = false;
    user.totpSecret = null;
    delete user.pendingTotpSecret;
    this.#saveUsers();
  }

  checkRateLimit(ip, username) {
    const settings = this.getSettings();
    const key = `${ip}|${String(username || '').toLowerCase()}`;
    const rec = this.loginFailures.get(key);
    if (rec && rec.lockedUntil && Date.now() < rec.lockedUntil) {
      const waitSec = Math.ceil((rec.lockedUntil - Date.now()) / 1000);
      return { blocked: true, waitSec };
    }
    if (rec && rec.lockedUntil && Date.now() >= rec.lockedUntil) {
      this.loginFailures.delete(key);
    }
    return { blocked: false, maxAttempts: settings.maxLoginAttempts || 5 };
  }

  recordFailure(ip, username) {
    const settings = this.getSettings();
    const maxAttempts = settings.maxLoginAttempts || 5;
    const lockMs = (settings.lockoutMinutes || 15) * 60 * 1000;
    const key = `${ip}|${String(username || '').toLowerCase()}`;
    const rec = this.loginFailures.get(key) || { count: 0, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= maxAttempts) {
      rec.lockedUntil = Date.now() + lockMs;
    }
    this.loginFailures.set(key, rec);
    return rec;
  }

  clearFailures(ip, username) {
    const key = `${ip}|${String(username || '').toLowerCase()}`;
    this.loginFailures.delete(key);
  }

  login({ username, password, totpCode, ip, userAgent }) {
    const rl = this.checkRateLimit(ip, username);
    if (rl.blocked) {
      this.recordAudit({
        actor: username,
        ip,
        action: 'AUTH_LOGIN',
        status: 'fail',
        details: `Rate limited (${rl.waitSec}s remaining)`,
      });
      return { ok: false, status: 429, error: `Too many failed attempts. Retry in ${rl.waitSec}s`, waitSec: rl.waitSec };
    }

    const user = this.users.find((u) => u.username.toLowerCase() === String(username || '').trim().toLowerCase());
    if (!user || !verifyPassword(password, user.passwordHash)) {
      this.recordFailure(ip, username);
      this.recordAudit({
        actor: username,
        ip,
        action: 'AUTH_LOGIN',
        status: 'fail',
        details: 'Invalid username or password',
      });
      return { ok: false, status: 401, error: 'Invalid username or password' };
    }

    if (user.totpEnabled && user.totpSecret) {
      if (!totpCode) {
        return { ok: false, status: 200, requireTotp: true };
      }
      if (!verifyTotp(user.totpSecret, totpCode)) {
        this.recordFailure(ip, username);
        this.recordAudit({
          actor: user.username,
          ip,
          action: 'AUTH_2FA',
          status: 'fail',
          details: 'Invalid TOTP code',
        });
        return { ok: false, status: 401, error: 'Invalid 2FA verification code', requireTotp: true };
      }
    }

    this.clearFailures(ip, username);
    user.lastLoginAt = Date.now();
    this.#saveUsers();

    const session = this.createSession(user, ip, userAgent);
    this.recordAudit({
      actor: user.username,
      ip,
      action: 'AUTH_LOGIN',
      status: 'ok',
      details: user.totpEnabled ? 'Authenticated with 2FA' : 'Authenticated',
    });

    return {
      ok: true,
      session,
      cookieValue: this.signSessionId(session.id),
      user: this.sanitizeUser(user),
    };
  }

  createSession(user, ip, userAgent) {
    const ttlHours = this.getSettings().sessionTtlHours || 12;
    const id = crypto.randomBytes(24).toString('hex');
    const csrfToken = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    const session = {
      id,
      userId: user.id,
      username: user.username,
      role: user.role,
      csrfToken,
      ip: (ip || '').replace(/^::ffff:/, ''),
      userAgent: String(userAgent || '').slice(0, 120),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + ttlHours * 3600 * 1000,
    };
    this.sessions.set(id, session);
    return session;
  }

  signSessionId(id) {
    const sig = crypto.createHmac('sha256', this.secret).update(id).digest('hex');
    return `${id}.${sig}`;
  }

  verifySignedCookie(cookieValue) {
    if (!cookieValue || typeof cookieValue !== 'string') return null;
    const idx = cookieValue.lastIndexOf('.');
    if (idx <= 0) return null;
    const id = cookieValue.slice(0, idx);
    const sig = cookieValue.slice(idx + 1);
    const expected = crypto.createHmac('sha256', this.secret).update(id).digest('hex');
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const sess = this.sessions.get(id);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      this.sessions.delete(id);
      return null;
    }
    sess.lastSeenAt = Date.now();
    return sess;
  }

  listSessions(currentSessionId) {
    const now = Date.now();
    const list = [];
    for (const [id, s] of this.sessions.entries()) {
      if (now > s.expiresAt) {
        this.sessions.delete(id);
        continue;
      }
      list.push({
        id,
        username: s.username,
        role: s.role,
        ip: s.ip,
        userAgent: s.userAgent,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        expiresAt: s.expiresAt,
        current: id === currentSessionId,
      });
    }
    return list;
  }

  revokeSession(id) {
    return this.sessions.delete(id);
  }
}

module.exports = AuthService;
