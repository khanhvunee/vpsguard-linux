const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULT_SETTINGS = {
  port: Number(process.env.PORT) || 3080,
  host: process.env.HOST || '0.0.0.0',
  panelName: 'VPSGUARD',
  panelModel: 'LINUX-NX',
  defaultLang: 'vi',
  sessionTtlHours: 12,
  maxLoginAttempts: 5,
  lockoutMinutes: 15,
  ipAllowlist: [],
  alerts: {
    cpuThreshold: 90,
    ramThreshold: 90,
    diskThreshold: 90,
    netMbpsThreshold: 5000,
  },
  allowDangerousActions: true,
  allowQuickShell: true,
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadSettings() {
  ensureDataDir();
  if (!fs.existsSync(SETTINGS_FILE)) {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf8');
    return { ...DEFAULT_SETTINGS, alerts: { ...DEFAULT_SETTINGS.alerts } };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      alerts: { ...DEFAULT_SETTINGS.alerts, ...(raw.alerts || {}) },
      ipAllowlist: Array.isArray(raw.ipAllowlist) ? raw.ipAllowlist : [],
    };
  } catch {
    return { ...DEFAULT_SETTINGS, alerts: { ...DEFAULT_SETTINGS.alerts } };
  }
}

function saveSettings(nextSettings) {
  ensureDataDir();
  const current = loadSettings();
  const merged = {
    ...current,
    ...nextSettings,
    alerts: { ...current.alerts, ...(nextSettings.alerts || {}) },
  };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

module.exports = {
  ROOT_DIR,
  DATA_DIR,
  SETTINGS_FILE,
  DEFAULT_SETTINGS,
  ensureDataDir,
  loadSettings,
  saveSettings,
};
