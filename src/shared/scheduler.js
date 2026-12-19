/**
 * Scheduling + state machine for mir-monitor (pure functions, no I/O).
 *
 * Rules:
 *  - One monitor is due when `now - lastCheckedAt >= intervalMin` (never checked => due).
 *  - Alerts fire ONLY on a state change: unknown/ok -> fail emits `monitor.alert`,
 *    fail -> ok emits `monitor.recovered`. Staying in the same state never re-alerts.
 */

import { DEFAULT_INTERVAL_MIN } from './checks.js';

export const SOURCE = 'plugin:mir-monitor';
export const EVENT_ALERT = 'monitor.alert';
export const EVENT_RECOVERED = 'monitor.recovered';
export const STATUSES = ['unknown', 'ok', 'fail'];

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Effective polling interval (ms) for a monitor. */
export function monitorIntervalMs(monitor, defaultIntervalMin = DEFAULT_INTERVAL_MIN) {
  const minutes = positiveNumber(monitor?.intervalMin, positiveNumber(defaultIntervalMin, DEFAULT_INTERVAL_MIN));
  return Math.round(minutes * 60_000);
}

/** Is this monitor due for a check at `now`? */
export function isDue(monitor, now, defaultIntervalMin = DEFAULT_INTERVAL_MIN) {
  if (!monitor || monitor.enabled === false) return false;
  const last = Date.parse(monitor.lastCheckedAt || '');
  if (!Number.isFinite(last)) return true; // never checked
  return Number(now) - last >= monitorIntervalMs(monitor, defaultIntervalMin);
}

/** All monitors due at `now`, preserving list order. */
export function selectDueMonitors(monitors, now, defaultIntervalMin = DEFAULT_INTERVAL_MIN) {
  return (monitors || []).filter((monitor) => isDue(monitor, now, defaultIntervalMin));
}

/**
 * Build the Mirai event payload for a state change.
 * dedupeKey = `<id>:<state>:<lastChangeISO>` — one key per transition.
 */
export function buildMonitorEvent(monitor, { previousStatus, status, reason = '', httpStatus = null, checkedAt }) {
  const fail = status === 'fail';
  const eventType = fail ? EVENT_ALERT : EVENT_RECOVERED;
  const state = fail ? 'fail' : 'ok';
  const title = fail
    ? `监控异常：${monitor.name || monitor.url}`
    : `监控恢复：${monitor.name || monitor.url}`;
  const body = fail
    ? `【${monitor.name || monitor.url}】\n地址：${monitor.url}\n原因：${reason || '未知'}\n时间：${checkedAt}`
    : `【${monitor.name || monitor.url}】\n地址：${monitor.url}\n已恢复（HTTP ${httpStatus ?? '—'}）\n时间：${checkedAt}`;

  return {
    source: SOURCE,
    eventType,
    title,
    body,
    dedupeKey: `${monitor.id}:${state}:${checkedAt}`,
    priority: fail ? 'high' : 'normal',
    payload: {
      monitorId: monitor.id,
      name: monitor.name || '',
      url: monitor.url,
      status: state,
      previousStatus: previousStatus || 'unknown',
      reason: fail ? reason || '未知' : '',
      httpStatus: httpStatus ?? null,
      checkedAt
    }
  };
}

/**
 * Apply a probe result to a monitor: update its runtime fields and, on a state change,
 * return the event to deliver.
 *
 * @returns {{monitor: object, event: object|null, changed: boolean}}
 */
export function applyCheckResult(monitor, result, now = Date.now()) {
  const previousStatus = STATUSES.includes(monitor?.lastStatus) ? monitor.lastStatus : 'unknown';
  const status = result?.status === 'ok' ? 'ok' : 'fail';
  const checkedAt = result?.checkedAt || new Date(now).toISOString();
  const changed = previousStatus !== status;

  const updated = {
    ...monitor,
    lastStatus: status,
    lastReason: status === 'fail' ? result?.reason || '未知' : '',
    lastCheckedAt: checkedAt,
    lastChangeAt: changed ? checkedAt : monitor?.lastChangeAt || null,
    lastHttpStatus: result?.httpStatus ?? null,
    lastDurationMs: Number.isFinite(Number(result?.durationMs)) ? Number(result.durationMs) : null
  };

  let event = null;
  if (changed) {
    // unknown -> ok is a silent first sighting; everything else that changes state alerts.
    if (status === 'fail') {
      event = buildMonitorEvent(updated, {
        previousStatus,
        status,
        reason: updated.lastReason,
        httpStatus: updated.lastHttpStatus,
        checkedAt
      });
    } else if (previousStatus === 'fail') {
      event = buildMonitorEvent(updated, {
        previousStatus,
        status,
        httpStatus: updated.lastHttpStatus,
        checkedAt
      });
    }
  }

  return { monitor: updated, event, changed };
}
