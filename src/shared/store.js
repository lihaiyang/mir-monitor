/**
 * Persistence for mir-monitor.
 *
 * Single JSON file inside the plugin data directory, written atomically with mode 0600:
 *   monitors.json  settings + monitor list (config + last known runtime state)
 */

import { mkdir, readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_INTERVAL_MIN, normalizeExpect } from './checks.js';
import { monitorIntervalMs, STATUSES } from './scheduler.js';

export const STATE_VERSION = 1;
export const DEFAULT_SETTINGS = { defaultIntervalMin: DEFAULT_INTERVAL_MIN };
const ALLOWED_METHODS = ['GET', 'HEAD', 'POST'];
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeSettings(input = {}, base = DEFAULT_SETTINGS) {
  const merged = { ...DEFAULT_SETTINGS, ...(base || {}), ...(input || {}) };
  return {
    defaultIntervalMin: clampInt(merged.defaultIntervalMin, 1, 1440, DEFAULT_SETTINGS.defaultIntervalMin)
  };
}

export function normalizeUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('URL 不能为空');
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error('URL 不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL 只支持 http / https');
  }
  return parsed.toString();
}

export function normalizeHeaders(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('headers 必须是键值对象');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const name = String(key || '').trim();
    if (!name) continue;
    if (!HEADER_NAME_RE.test(name)) throw new Error(`header 名称不合法：${name}`);
    const text = String(value ?? '').replace(/[\r\n]/g, ' ').trim();
    if (text) out[name] = text;
  }
  return out;
}

export function generateMonitorId() {
  return `m-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

/** Validate + normalize one monitor (merge on top of `base` when updating). */
export function normalizeMonitor(input = {}, { base = null, settings = DEFAULT_SETTINGS, now = Date.now() } = {}) {
  const merged = { ...(base || {}), ...(input || {}) };
  const url = normalizeUrl(merged.url);
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  const name = String(merged.name ?? '').trim() || host;
  const method = String(merged.method || 'GET').toUpperCase();
  if (!ALLOWED_METHODS.includes(method)) {
    throw new Error(`不支持的请求方法：${method}（可用 ${ALLOWED_METHODS.join(' / ')}）`);
  }
  const expect = normalizeExpect(input?.expect ?? base?.expect ?? { kind: 'status', value: '2xx' });
  const intervalMin = clampInt(
    merged.intervalMin,
    1,
    1440,
    base?.intervalMin ?? settings?.defaultIntervalMin ?? DEFAULT_INTERVAL_MIN
  );
  const iso = new Date(now).toISOString();

  return {
    id: base?.id || merged.id || generateMonitorId(),
    name,
    url,
    method,
    expect,
    intervalMin,
    enabled: merged.enabled !== false,
    headers: normalizeHeaders(input && 'headers' in input ? input.headers : base?.headers),
    lastStatus: STATUSES.includes(base?.lastStatus) ? base.lastStatus : 'unknown',
    lastReason: base?.lastReason || '',
    lastCheckedAt: base?.lastCheckedAt || null,
    lastChangeAt: base?.lastChangeAt || null,
    lastHttpStatus: base?.lastHttpStatus ?? null,
    lastDurationMs: base?.lastDurationMs ?? null,
    createdAt: base?.createdAt || iso,
    updatedAt: iso
  };
}

/** View of a monitor for the panel UI. */
export function sanitizeMonitorForClient(monitor, settings = DEFAULT_SETTINGS) {
  return {
    id: monitor.id,
    name: monitor.name,
    url: monitor.url,
    method: monitor.method,
    expect: { ...(monitor.expect || { kind: 'status', value: '2xx' }) },
    intervalMin: monitor.intervalMin,
    intervalMs: monitorIntervalMs(monitor, settings?.defaultIntervalMin),
    enabled: monitor.enabled !== false,
    headers: { ...(monitor.headers || {}) },
    lastStatus: STATUSES.includes(monitor.lastStatus) ? monitor.lastStatus : 'unknown',
    lastReason: monitor.lastReason || '',
    lastCheckedAt: monitor.lastCheckedAt || null,
    lastChangeAt: monitor.lastChangeAt || null,
    lastHttpStatus: monitor.lastHttpStatus ?? null,
    lastDurationMs: monitor.lastDurationMs ?? null
  };
}

/** View for MCP output: header VALUES are masked so tokens never enter the chat transcript. */
export function maskMonitorForMcp(monitor, settings = DEFAULT_SETTINGS) {
  const base = sanitizeMonitorForClient(monitor, settings);
  const headerNames = Object.keys(base.headers);
  return {
    ...base,
    headers: headerNames.length
      ? Object.fromEntries(headerNames.map((name) => [name, '***']))
      : {},
    headerNames
  };
}

export function defaultState() {
  return { version: STATE_VERSION, settings: { ...DEFAULT_SETTINGS }, monitors: [] };
}

function normalizeState(raw) {
  const state = defaultState();
  if (!raw || typeof raw !== 'object') return state;
  state.settings = normalizeSettings(raw.settings);
  const monitors = Array.isArray(raw.monitors) ? raw.monitors : [];
  for (const item of monitors) {
    try {
      const base = {
        id: item.id,
        lastStatus: item.lastStatus,
        lastReason: item.lastReason,
        lastCheckedAt: item.lastCheckedAt,
        lastChangeAt: item.lastChangeAt,
        lastHttpStatus: item.lastHttpStatus,
        lastDurationMs: item.lastDurationMs,
        createdAt: item.createdAt
      };
      const normalized = normalizeMonitor(item, { base, settings: state.settings });
      state.monitors.push(normalized);
    } catch {
      // skip corrupted entries instead of losing the whole file
    }
  }
  return state;
}

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => {});
  await rename(tmp, filePath);
  await chmod(filePath, 0o600).catch(() => {});
}

export class MonitorStore {
  constructor(directory) {
    this.directory = directory;
    this.file = join(directory, 'monitors.json');
    this.state = defaultState();
    this.loaded = false;
    this._queue = Promise.resolve();
  }

  get settings() {
    return this.state.settings;
  }

  get monitors() {
    return this.state.monitors;
  }

  async ensureLoaded() {
    if (this.loaded) return this.state;
    await this.load();
    return this.state;
  }

  /** Read the state file (missing / broken file => empty state, never throws). */
  async load() {
    try {
      const text = await readFile(this.file, 'utf8');
      this.state = normalizeState(JSON.parse(text));
    } catch {
      this.state = defaultState();
    }
    this.loaded = true;
    return this.state;
  }

  /** Force a reload from disk (used when another process may have written). */
  async reload() {
    this.loaded = false;
    return this.load();
  }

  async save() {
    await mkdir(this.directory, { recursive: true });
    await atomicWriteJson(this.file, this.state);
  }

  _serialize(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  getMonitor(id) {
    return this.state.monitors.find((m) => m.id === id) || null;
  }

  async addMonitor(input) {
    return this._serialize(async () => {
      await this.ensureLoaded();
      const monitor = normalizeMonitor(input, { settings: this.state.settings });
      this.state.monitors.unshift(monitor);
      await this.save();
      return monitor;
    });
  }

  async updateMonitor(id, patch) {
    return this._serialize(async () => {
      await this.ensureLoaded();
      const index = this.state.monitors.findIndex((m) => m.id === id);
      if (index < 0) throw new Error(`监控项不存在：${id}`);
      const monitor = normalizeMonitor(patch || {}, {
        base: this.state.monitors[index],
        settings: this.state.settings
      });
      this.state.monitors[index] = monitor;
      await this.save();
      return monitor;
    });
  }

  async removeMonitor(id) {
    return this._serialize(async () => {
      await this.ensureLoaded();
      const before = this.state.monitors.length;
      this.state.monitors = this.state.monitors.filter((m) => m.id !== id);
      if (this.state.monitors.length === before) throw new Error(`监控项不存在：${id}`);
      await this.save();
      return { removed: id };
    });
  }

  async saveSettings(patch = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded();
      this.state.settings = normalizeSettings(patch, this.state.settings);
      await this.save();
      return this.state.settings;
    });
  }

  /** Replace a monitor's runtime fields after a check (keeps config untouched). */
  async applyResult(id, updated) {
    return this._serialize(async () => {
      await this.ensureLoaded();
      const index = this.state.monitors.findIndex((m) => m.id === id);
      if (index < 0) return null;
      const current = this.state.monitors[index];
      this.state.monitors[index] = {
        ...current,
        lastStatus: updated.lastStatus,
        lastReason: updated.lastReason,
        lastCheckedAt: updated.lastCheckedAt,
        lastChangeAt: updated.lastChangeAt,
        lastHttpStatus: updated.lastHttpStatus,
        lastDurationMs: updated.lastDurationMs
      };
      await this.save();
      return this.state.monitors[index];
    });
  }
}
