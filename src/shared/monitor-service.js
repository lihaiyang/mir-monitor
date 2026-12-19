/**
 * MonitorService: polling scheduler + alert dispatch for mir-monitor.
 *
 * One single setInterval tick drives every monitor (each one becomes due on its own
 * `intervalMin`); nothing is timer-per-monitor. `fetchImpl` / `emit` / `now` are injected so
 * the whole loop is unit-testable without network or Electron.
 */

import { runCheck } from './checks.js';
import { applyCheckResult, monitorIntervalMs, selectDueMonitors } from './scheduler.js';
import { sanitizeMonitorForClient } from './store.js';

export const DEFAULT_TICK_MS = 15 * 1000;

export class MonitorService {
  constructor({ store, emit, fetchImpl, timeoutMs, tickMs, now, logger } = {}) {
    this.store = store;
    this.emit = typeof emit === 'function' ? emit : async () => ({ ok: true });
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.tickMs = Number.isFinite(Number(tickMs)) && Number(tickMs) > 0 ? Number(tickMs) : DEFAULT_TICK_MS;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.logger = logger || console;
    this.timer = null;
    this.inFlight = new Set();
  }

  /** Run one tick immediately, then keep ticking on a single interval. */
  async start() {
    if (this.timer) return;
    await this.tick();
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.logger?.warn?.(`[mir-monitor] tick 失败：${err?.message || err}`));
    }, this.tickMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Check every monitor that is due at `now`. Returns the per-monitor outcomes. */
  async tick() {
    await this.store.ensureLoaded();
    const now = this.now();
    const due = selectDueMonitors(this.store.monitors, now, this.store.settings.defaultIntervalMin);
    const outcomes = [];
    for (const monitor of due) {
      outcomes.push(await this.check(monitor.id));
    }
    return outcomes;
  }

  /**
   * Probe one monitor, persist the result and deliver the alert when the state changed.
   * Concurrent calls for the same monitor are skipped (never double-probe).
   */
  async check(id) {
    await this.store.ensureLoaded();
    const monitor = this.store.getMonitor(id);
    if (!monitor) throw new Error(`监控项不存在：${id}`);
    if (this.inFlight.has(id)) return { skipped: true, id };
    this.inFlight.add(id);
    try {
      const result = await runCheck(monitor, {
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
        now: this.now
      });
      const { monitor: updated, event, changed } = applyCheckResult(monitor, result, this.now());
      await this.store.applyResult(id, updated);
      if (event) await this.deliver(event);
      return {
        ok: true,
        id,
        changed,
        event: event || null,
        monitor: sanitizeMonitorForClient(updated, this.store.settings),
        result
      };
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** Force-check a monitor (used by the panel's 立即检查 button). */
  async checkNow(id) {
    return this.check(id);
  }

  async deliver(event) {
    try {
      const res = await this.emit(event);
      if (res && res.ok === false) {
        this.logger?.warn?.(
          `[mir-monitor] 告警未被接受 ${event.dedupeKey}：${res.error || res.decision || 'unknown'}`
        );
      }
      return res;
    } catch (err) {
      this.logger?.warn?.(`[mir-monitor] 告警投递失败 ${event.dedupeKey}：${err?.message || err}`);
      return null;
    }
  }

  /** Full state snapshot for the panel. */
  getState() {
    const state = this.store.state;
    return {
      dataDir: this.store.directory,
      settings: { ...state.settings },
      monitors: state.monitors.map((m) => sanitizeMonitorForClient(m, state.settings))
    };
  }
}

export { monitorIntervalMs };
