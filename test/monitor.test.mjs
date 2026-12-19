import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  evaluateExpect,
  normalizeExpect,
  runCheck,
  statusMatches,
  EXPECT_KINDS
} from '../src/shared/checks.js';
import {
  applyCheckResult,
  isDue,
  monitorIntervalMs,
  selectDueMonitors,
  EVENT_ALERT,
  EVENT_RECOVERED,
  SOURCE
} from '../src/shared/scheduler.js';
import { MonitorStore, normalizeMonitor } from '../src/shared/store.js';
import { MonitorService } from '../src/shared/monitor-service.js';
import { resolveMonitorDataDir, pluginDataDirFor } from '../src/shared/paths.js';

const MIN = 60_000;

// ------------------------------------------------------------------ helpers

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mir-monitor-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function response(status, body = '') {
  return { status, ok: status >= 200 && status < 300, text: async () => body };
}

/** Injected fetch: `handler(url, init)` returns a response-like object. */
function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  impl.calls = calls;
  return impl;
}

const okFetch = fakeFetch(() => response(200, 'hello world'));
const failFetch = fakeFetch(() => response(500, 'boom'));

function makeClock(startIso = '2026-12-20T10:00:00.000Z') {
  let current = Date.parse(startIso);
  const now = () => current;
  now.advance = (ms) => {
    current += ms;
  };
  now.iso = () => new Date(current).toISOString();
  return now;
}

// ------------------------------------------------------------------ expect kinds

test('expect: status kind matches exact codes, 2xx shorthand and ranges', () => {
  assert.equal(statusMatches('200', 200), true);
  assert.equal(statusMatches('200', 404), false);
  assert.equal(statusMatches('2xx', 204), true);
  assert.equal(statusMatches('2xx', 302), false);
  assert.equal(statusMatches('200-299', 250), true);
  assert.equal(statusMatches('200-299', 300), false);
  assert.equal(statusMatches('200,204', 204), true);
  assert.equal(statusMatches('200,204', 206), false);

  assert.deepEqual(evaluateExpect({ kind: 'status', value: '200' }, { status: 200, body: '' }), {
    ok: true,
    reason: ''
  });
  const miss = evaluateExpect({ kind: 'status', value: '2xx' }, { status: 503, body: '' });
  assert.equal(miss.ok, false);
  assert.match(miss.reason, /状态码不匹配：期望 2xx，实际 503/);
});

test('expect: contains kind passes on substring and fails with a reason', () => {
  const expect = { kind: 'contains', value: 'Service OK' };
  assert.equal(evaluateExpect(expect, { status: 200, body: 'status: Service OK' }).ok, true);
  const miss = evaluateExpect(expect, { status: 200, body: 'status: degraded' });
  assert.equal(miss.ok, false);
  assert.match(miss.reason, /文本不匹配：正文未包含「Service OK」/);
  // non-2xx always fails a text expectation
  const non2xx = evaluateExpect(expect, { status: 404, body: 'Service OK' });
  assert.equal(non2xx.ok, false);
  assert.match(non2xx.reason, /非 2xx：HTTP 404/);
});

test('expect: notContains kind fails only when the text shows up', () => {
  const expect = { kind: 'notContains', value: 'maintenance' };
  assert.equal(evaluateExpect(expect, { status: 200, body: 'all good' }).ok, true);
  const hit = evaluateExpect(expect, { status: 200, body: 'scheduled maintenance now' });
  assert.equal(hit.ok, false);
  assert.match(hit.reason, /文本不匹配：正文出现了「maintenance」/);
});

test('expect: regex kind matches, reports misses and rejects invalid patterns', () => {
  const expect = { kind: 'regex', value: 'ok-\\d+' };
  assert.equal(evaluateExpect(expect, { status: 200, body: 'value ok-42' }).ok, true);
  const miss = evaluateExpect(expect, { status: 200, body: 'value nope' });
  assert.equal(miss.ok, false);
  assert.match(miss.reason, /文本不匹配：正文未匹配/);
  const broken = evaluateExpect({ kind: 'regex', value: '([' }, { status: 200, body: 'x' });
  assert.equal(broken.ok, false);
  assert.match(broken.reason, /正则不合法/);
  assert.throws(() => normalizeExpect({ kind: 'regex', value: '([' }), /正则不合法/);
});

test('expect: normalizeExpect validates and defaults', () => {
  assert.deepEqual(normalizeExpect(undefined), { kind: 'status', value: '2xx' });
  assert.deepEqual(normalizeExpect({ kind: 'status' }), { kind: 'status', value: '2xx' });
  assert.throws(() => normalizeExpect({ kind: 'status', value: 'abc' }), /状态码判定值不合法/);
  assert.throws(() => normalizeExpect({ kind: 'contains', value: '' }), /判定值不能为空/);
  assert.equal(EXPECT_KINDS.length, 4);
});

// ------------------------------------------------------------------ runCheck (injected fetch)

test('runCheck: ok result on matching expectation, no real network', async () => {
  const monitor = { url: 'https://example.com/', method: 'GET', expect: { kind: 'status', value: '2xx' } };
  const res = await runCheck(monitor, { fetchImpl: okFetch });
  assert.equal(res.status, 'ok');
  assert.equal(res.reason, '');
  assert.equal(res.httpStatus, 200);
  assert.ok(res.durationMs >= 0);
  assert.equal(okFetch.calls.at(-1).url, 'https://example.com/');
  assert.equal(okFetch.calls.at(-1).init.method, 'GET');
  assert.ok(okFetch.calls.at(-1).init.signal, 'request must carry an abort signal for the timeout');
});

test('runCheck: non-2xx produces a fail with a readable reason', async () => {
  const monitor = { url: 'https://example.com/', expect: { kind: 'status', value: '2xx' } };
  const res = await runCheck(monitor, { fetchImpl: failFetch });
  assert.equal(res.status, 'fail');
  assert.equal(res.httpStatus, 500);
  assert.match(res.reason, /状态码不匹配：期望 2xx，实际 500/);
});

test('runCheck: timeout aborts the request and reports 超时', async () => {
  const hanging = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  const monitor = { url: 'https://example.com/', expect: { kind: 'status', value: '200' } };
  const res = await runCheck(monitor, { fetchImpl: hanging, timeoutMs: 20 });
  assert.equal(res.status, 'fail');
  assert.match(res.reason, /超时（20ms 未响应）/);
  assert.equal(res.httpStatus, null);
});

test('runCheck: network error and bad URL both fail with reasons', async () => {
  const throwing = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  const res = await runCheck(
    { url: 'https://example.com/', expect: { kind: 'status', value: '200' } },
    { fetchImpl: throwing }
  );
  assert.equal(res.status, 'fail');
  assert.match(res.reason, /请求失败：connect ECONNREFUSED/);

  const bad = await runCheck({ url: 'not-a-url', expect: { kind: 'status', value: '200' } }, { fetchImpl: okFetch });
  assert.equal(bad.status, 'fail');
  assert.match(bad.reason, /URL 不合法/);
});

test('runCheck: headers and method are forwarded', async () => {
  const seen = [];
  const impl = async (url, init) => {
    seen.push(init);
    return response(200, 'ok');
  };
  await runCheck(
    {
      url: 'https://example.com/health',
      method: 'post',
      headers: { 'X-Probe': '1' },
      expect: { kind: 'contains', value: 'ok' }
    },
    { fetchImpl: impl }
  );
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers['X-Probe'], '1');
});

// ------------------------------------------------------------------ interval scheduling

test('interval: monitorIntervalMs uses own intervalMin then default', () => {
  assert.equal(monitorIntervalMs({ intervalMin: 7 }, 5), 7 * MIN);
  assert.equal(monitorIntervalMs({}, 3), 3 * MIN);
  assert.equal(monitorIntervalMs({ intervalMin: 0 }, 2), 2 * MIN);
});

test('interval: isDue honours never-checked, elapsed window and enabled flag', () => {
  const now = Date.parse('2026-12-20T10:00:00.000Z');
  const base = { intervalMin: 5, enabled: true };

  assert.equal(isDue({ ...base, lastCheckedAt: null }, now, 5), true, 'never checked => due');
  assert.equal(
    isDue({ ...base, lastCheckedAt: new Date(now - 4 * MIN).toISOString() }, now, 5),
    false,
    '4min < 5min => not due'
  );
  assert.equal(
    isDue({ ...base, lastCheckedAt: new Date(now - 5 * MIN).toISOString() }, now, 5),
    true,
    'exactly 5min => due'
  );
  assert.equal(
    isDue({ ...base, intervalMin: 15, lastCheckedAt: new Date(now - 5 * MIN).toISOString() }, now, 5),
    false,
    'per-monitor interval wins over the default'
  );
  assert.equal(isDue({ ...base, enabled: false, lastCheckedAt: null }, now, 5), false, 'disabled => never due');
});

test('interval: selectDueMonitors picks only the monitors whose interval elapsed', () => {
  const now = Date.parse('2026-12-20T10:00:00.000Z');
  const monitors = [
    { id: 'a', intervalMin: 1, enabled: true, lastCheckedAt: new Date(now - 2 * MIN).toISOString() },
    { id: 'b', intervalMin: 10, enabled: true, lastCheckedAt: new Date(now - 2 * MIN).toISOString() },
    { id: 'c', intervalMin: 1, enabled: true, lastCheckedAt: null },
    { id: 'd', intervalMin: 1, enabled: false, lastCheckedAt: null }
  ];
  assert.deepEqual(
    selectDueMonitors(monitors, now, 5).map((m) => m.id),
    ['a', 'c']
  );
});

// ------------------------------------------------------------------ state machine

test('state machine: ok -> fail emits one alert, staying failed never re-alerts, recovery emits once', () => {
  const clock = makeClock();
  let monitor = { id: 'm-1', name: 'Example', url: 'https://example.com/', lastStatus: 'unknown' };

  // unknown -> ok : silent first sighting
  let step = applyCheckResult(monitor, { status: 'ok', reason: '', httpStatus: 200, checkedAt: clock.iso() });
  assert.equal(step.event, null);
  assert.equal(step.changed, true);
  assert.equal(step.monitor.lastStatus, 'ok');
  monitor = step.monitor;

  // ok -> fail : alert
  clock.advance(5 * MIN);
  step = applyCheckResult(monitor, {
    status: 'fail',
    reason: '状态码不匹配：期望 2xx，实际 503',
    httpStatus: 503,
    checkedAt: clock.iso()
  });
  assert.ok(step.event);
  assert.equal(step.event.source, SOURCE);
  assert.equal(step.event.eventType, EVENT_ALERT);
  assert.equal(step.event.priority, 'high');
  assert.equal(step.event.dedupeKey, `m-1:fail:${clock.iso()}`);
  assert.equal(step.monitor.lastChangeAt, clock.iso());
  monitor = step.monitor;

  // fail -> fail : nothing
  clock.advance(5 * MIN);
  step = applyCheckResult(monitor, {
    status: 'fail',
    reason: '超时（15000ms 未响应）',
    httpStatus: null,
    checkedAt: clock.iso()
  });
  assert.equal(step.event, null);
  assert.equal(step.changed, false);
  assert.equal(step.monitor.lastChangeAt, monitor.lastChangeAt, 'lastChangeAt only moves on a state change');
  assert.match(step.monitor.lastReason, /超时/);
  monitor = step.monitor;

  // fail -> ok : recovery
  clock.advance(5 * MIN);
  step = applyCheckResult(monitor, { status: 'ok', reason: '', httpStatus: 200, checkedAt: clock.iso() });
  assert.ok(step.event);
  assert.equal(step.event.eventType, EVENT_RECOVERED);
  assert.equal(step.event.priority, 'normal');
  assert.equal(step.event.dedupeKey, `m-1:ok:${clock.iso()}`);
  monitor = step.monitor;

  // ok -> ok : nothing
  clock.advance(5 * MIN);
  step = applyCheckResult(monitor, { status: 'ok', reason: '', httpStatus: 200, checkedAt: clock.iso() });
  assert.equal(step.event, null);
});

test('state machine: a brand new monitor failing right away alerts once', () => {
  const clock = makeClock();
  const step = applyCheckResult(
    { id: 'm-2', name: 'New', url: 'https://example.com/' },
    { status: 'fail', reason: '请求失败：ECONNREFUSED', httpStatus: null, checkedAt: clock.iso() }
  );
  assert.equal(step.monitor.lastStatus, 'fail');
  assert.equal(step.event.eventType, EVENT_ALERT);
  assert.equal(step.event.payload.previousStatus, 'unknown');
});

// ------------------------------------------------------------------ store

test('store: monitors persist atomically with 0600 and survive a reload', async () => {
  await withTempDir(async (dir) => {
    const store = new MonitorStore(dir);
    await store.load();
    const created = await store.addMonitor({
      name: 'Example',
      url: 'https://example.com/',
      expect: { kind: 'contains', value: 'hello' },
      intervalMin: 3
    });
    assert.match(created.id, /^m-[0-9a-f]{8}$/);
    assert.equal(created.enabled, true);
    assert.equal(created.lastStatus, 'unknown');

    const file = join(dir, 'monitors.json');
    const mode = (await stat(file)).mode & 0o777;
    assert.equal(mode, 0o600, 'monitors.json must be 0600');
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(parsed.monitors.length, 1);
    assert.equal(parsed.monitors[0].url, 'https://example.com/');

    const reopened = new MonitorStore(dir);
    await reopened.load();
    assert.equal(reopened.monitors.length, 1);
    assert.equal(reopened.monitors[0].name, 'Example');
    assert.deepEqual(reopened.monitors[0].expect, { kind: 'contains', value: 'hello' });

    await reopened.updateMonitor(created.id, { intervalMin: 9 });
    assert.equal(reopened.getMonitor(created.id).intervalMin, 9);
    await reopened.saveSettings({ defaultIntervalMin: 11 });
    assert.equal(reopened.settings.defaultIntervalMin, 11);

    await reopened.removeMonitor(created.id);
    assert.equal(reopened.monitors.length, 0);
    await assert.rejects(() => reopened.removeMonitor(created.id), /监控项不存在/);
  });
});

test('store: normalizeMonitor rejects bad input and keeps runtime state on update', async () => {
  assert.throws(() => normalizeMonitor({ url: 'ftp://example.com/' }), /只支持 http \/ https/);
  assert.throws(() => normalizeMonitor({ url: '' }), /URL 不能为空/);
  assert.throws(() => normalizeMonitor({ url: 'https://example.com/', method: 'TRACE' }), /不支持的请求方法/);
  assert.throws(
    () => normalizeMonitor({ url: 'https://example.com/', headers: { 'bad header': 'x' } }),
    /header 名称不合法/
  );

  await withTempDir(async (dir) => {
    const store = new MonitorStore(dir);
    await store.load();
    const created = await store.addMonitor({ url: 'https://example.com/status', intervalMin: 1 });
    assert.equal(created.name, 'example.com', 'name defaults to the host');
    assert.deepEqual(created.expect, { kind: 'status', value: '2xx' });

    await store.applyResult(created.id, {
      lastStatus: 'fail',
      lastReason: '状态码不匹配',
      lastCheckedAt: '2026-12-20T10:00:00.000Z',
      lastChangeAt: '2026-12-20T10:00:00.000Z',
      lastHttpStatus: 500,
      lastDurationMs: 42
    });
    const updated = await store.updateMonitor(created.id, { name: 'Status' });
    assert.equal(updated.lastStatus, 'fail', 'config updates must not wipe runtime state');
    assert.equal(updated.lastReason, '状态码不匹配');
  });
});

// ------------------------------------------------------------------ service loop

test('service: startup sweep alerts once, later ticks stay quiet, recovery alerts once', async () => {
  await withTempDir(async (dir) => {
    const clock = makeClock();
    const store = new MonitorStore(dir);
    await store.load();
    const monitor = await store.addMonitor({ name: 'Example', url: 'https://example.com/', intervalMin: 1 });

    const events = [];
    let healthy = false;
    const fetchImpl = fakeFetch(() => (healthy ? response(200, 'ok') : response(503, 'down')));
    const service = new MonitorService({
      store,
      emit: async (event) => {
        events.push(event);
        return { ok: true };
      },
      fetchImpl,
      now: clock,
      tickMs: 60 * MIN
    });

    // startup sweep: one probe, one alert
    await service.tick();
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, EVENT_ALERT);
    assert.equal(events[0].dedupeKey, `${monitor.id}:fail:${clock.iso()}`);
    assert.equal(store.getMonitor(monitor.id).lastStatus, 'fail');

    // still failing, still inside the interval => not due at all
    clock.advance(30_000);
    await service.tick();
    assert.equal(fetchImpl.calls.length, 1, 'not due yet');

    // interval elapsed, still failing => probe again, no second alert
    clock.advance(60_000);
    await service.tick();
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(events.length, 1, '持续 fail 不得重复告警');

    // recovery
    healthy = true;
    clock.advance(60_000);
    await service.tick();
    assert.equal(fetchImpl.calls.length, 3);
    assert.equal(events.length, 2);
    assert.equal(events[1].eventType, EVENT_RECOVERED);
    assert.equal(events[1].priority, 'normal');

    // healthy again on the next interval => silent
    clock.advance(60_000);
    await service.tick();
    assert.equal(events.length, 2);
    service.stop();
  });
});

test('service: start() sweeps immediately and checkNow() forces a probe', async () => {
  await withTempDir(async (dir) => {
    const clock = makeClock();
    const store = new MonitorStore(dir);
    await store.load();
    const monitor = await store.addMonitor({ name: 'Example', url: 'https://example.com/', intervalMin: 60 });

    const events = [];
    const fetchImpl = fakeFetch(() => response(200, 'ok'));
    const service = new MonitorService({
      store,
      emit: async (event) => {
        events.push(event);
        return { ok: true };
      },
      fetchImpl,
      now: clock,
      tickMs: 60 * MIN
    });

    await service.start();
    service.stop();
    assert.equal(fetchImpl.calls.length, 1, 'start() checks everything once');
    assert.equal(events.length, 0, 'unknown -> ok is silent');
    assert.equal(store.getMonitor(monitor.id).lastStatus, 'ok');

    // forced check ignores the 60min interval
    clock.advance(1000);
    const res = await service.checkNow(monitor.id);
    assert.equal(res.ok, true);
    assert.equal(res.result.status, 'ok');
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(service.getState().monitors.length, 1);
  });
});

test('service: emit failures are swallowed and the loop keeps going', async () => {
  await withTempDir(async (dir) => {
    const clock = makeClock();
    const store = new MonitorStore(dir);
    await store.load();
    await store.addMonitor({ name: 'Example', url: 'https://example.com/', intervalMin: 1 });

    const service = new MonitorService({
      store,
      emit: async () => {
        throw new Error('ingress down');
      },
      fetchImpl: fakeFetch(() => response(500, 'boom')),
      now: clock,
      tickMs: 60 * MIN
    });

    const res = await service.tick();
    assert.equal(res.length, 1);
    assert.equal(res[0].monitor.lastStatus, 'fail');
  });
});

// ------------------------------------------------------------------ data dir resolution

test('paths: MCP env override, --data-dir override and userData plugin dir', () => {
  assert.equal(pluginDataDirFor('/tmp/userData'), join('/tmp/userData', 'plugin-data', 'mir-monitor'));
  assert.equal(
    resolveMonitorDataDir({ env: { MIR_MONITOR_DATA_DIR: '/tmp/env-dir' }, home: '/tmp/fake-home' }),
    '/tmp/env-dir'
  );
  assert.equal(
    resolveMonitorDataDir({ env: { MIR_MONITOR_DATA_DIR: '/tmp/env-dir' }, home: '/tmp/fake-home', dataDir: '/tmp/arg' }),
    '/tmp/arg'
  );
  assert.equal(
    resolveMonitorDataDir({ env: {}, home: '/tmp/fake-home' }),
    join('/tmp/fake-home', '.mir', 'plugins-data', 'mir-monitor')
  );
});
