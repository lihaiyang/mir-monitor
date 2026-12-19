/**
 * Probe + expectation judging for mir-monitor.
 *
 * Everything here is free of Electron / Node-network coupling: `runCheck` accepts an
 * injected `fetchImpl`, so unit tests never touch the network.
 */

export const EXPECT_KINDS = ['status', 'contains', 'notContains', 'regex'];
export const DEFAULT_INTERVAL_MIN = 5;
export const DEFAULT_TIMEOUT_MS = 15 * 1000;
export const MAX_BODY_CHARS = 200 * 1000;

function truncate(text, max = 60) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Is `value` a valid status expectation (`200`, `2xx`, `200-299`, comma list)? */
export function isValidStatusExpect(value) {
  const parts = String(value ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return false;
  return parts.every((part) => {
    if (/^[1-5]xx$/i.test(part)) return true;
    if (/^\d{3}$/.test(part)) return true;
    const range = /^(\d{3})-(\d{3})$/.exec(part);
    return Boolean(range) && Number(range[1]) <= Number(range[2]);
  });
}

/** Validate + normalize an `expect` object; throws on unusable input. */
export function normalizeExpect(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const kind = EXPECT_KINDS.includes(raw.kind) ? raw.kind : 'status';

  if (kind === 'status') {
    const value =
      raw.value === undefined || raw.value === null || String(raw.value).trim() === ''
        ? '2xx'
        : String(raw.value).trim();
    if (!isValidStatusExpect(value)) {
      throw new Error(`状态码判定值不合法：${value}（可用 200 / 2xx / 200-299 / 200,204）`);
    }
    return { kind, value };
  }

  const value = String(raw.value ?? '');
  if (!value) throw new Error(`${kind} 判定值不能为空`);
  if (kind === 'regex') {
    try {
      // eslint-disable-next-line no-new
      new RegExp(value);
    } catch (err) {
      throw new Error(`正则不合法：${err?.message || err}`);
    }
  }
  return { kind, value };
}

export function is2xx(status) {
  const n = Number(status);
  return Number.isFinite(n) && n >= 200 && n < 300;
}

/** Does the actual HTTP status satisfy the expectation string? */
export function statusMatches(expectValue, status) {
  const actual = Number(status);
  if (!Number.isFinite(actual)) return false;
  return String(expectValue)
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .some((part) => {
      if (/^[1-5]xx$/i.test(part)) {
        const base = Number(part[0]) * 100;
        return actual >= base && actual < base + 100;
      }
      const range = /^(\d{3})-(\d{3})$/.exec(part);
      if (range) return actual >= Number(range[1]) && actual <= Number(range[2]);
      return actual === Number(part);
    });
}

/**
 * Judge one probe against a monitor's expectation.
 * @param {{kind: string, value: string}} expect
 * @param {{status?: number, body?: string}} response
 * @returns {{ok: boolean, reason: string}} `reason` is empty when ok.
 */
export function evaluateExpect(expect, response = {}) {
  const kind = expect?.kind || 'status';
  const value = expect?.value ?? '2xx';
  const status = Number(response?.status);
  const body = String(response?.body ?? '');

  if (kind === 'status') {
    if (statusMatches(value, status)) return { ok: true, reason: '' };
    return {
      ok: false,
      reason: `状态码不匹配：期望 ${value}，实际 ${Number.isFinite(status) ? status : '无响应'}`
    };
  }

  if (!is2xx(status)) {
    return {
      ok: false,
      reason: `非 2xx：HTTP ${Number.isFinite(status) ? status : '无响应'}`
    };
  }

  if (kind === 'contains') {
    return body.includes(String(value))
      ? { ok: true, reason: '' }
      : { ok: false, reason: `文本不匹配：正文未包含「${truncate(value)}」` };
  }

  if (kind === 'notContains') {
    return body.includes(String(value))
      ? { ok: false, reason: `文本不匹配：正文出现了「${truncate(value)}」` }
      : { ok: true, reason: '' };
  }

  if (kind === 'regex') {
    let re;
    try {
      re = new RegExp(String(value));
    } catch (err) {
      return { ok: false, reason: `正则不合法：${err?.message || err}` };
    }
    return re.test(body)
      ? { ok: true, reason: '' }
      : { ok: false, reason: `文本不匹配：正文未匹配 /${truncate(value)}/` };
  }

  return { ok: false, reason: `未知判定类型：${kind}` };
}

async function readBody(res) {
  if (!res || typeof res.text !== 'function') return '';
  try {
    const text = await res.text();
    return String(text ?? '').slice(0, MAX_BODY_CHARS);
  } catch {
    return '';
  }
}

/**
 * Perform one HTTP probe for a monitor.
 *
 * @param {object} monitor `{ url, method?, headers?, expect }`
 * @param {{fetchImpl?: Function, timeoutMs?: number, now?: () => number}} options
 * @returns {Promise<{status: 'ok'|'fail', reason: string, httpStatus: number|null, durationMs: number, checkedAt: string}>}
 */
export async function runCheck(monitor, options = {}) {
  const fetchImpl =
    typeof options.fetchImpl === 'function'
      ? options.fetchImpl
      : typeof fetch === 'function'
        ? fetch
        : null;
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

  const startedAt = nowFn();
  const checkedAt = new Date(startedAt).toISOString();
  const duration = () => Math.max(0, nowFn() - startedAt);

  if (!fetchImpl) {
    return {
      status: 'fail',
      reason: '当前 Node 运行时没有内置 fetch（需要 Node 18+）',
      httpStatus: null,
      durationMs: duration(),
      checkedAt
    };
  }

  let url;
  try {
    url = new URL(String(monitor?.url ?? '').trim()).toString();
  } catch {
    return {
      status: 'fail',
      reason: 'URL 不合法',
      httpStatus: null,
      durationMs: duration(),
      checkedAt
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const res = await fetchImpl(url, {
      method: String(monitor?.method || 'GET').toUpperCase(),
      headers: { ...(monitor?.headers || {}) },
      redirect: 'follow',
      signal: controller.signal
    });
    const body = await readBody(res);
    const verdict = evaluateExpect(monitor?.expect, { status: res?.status, body });
    return {
      status: verdict.ok ? 'ok' : 'fail',
      reason: verdict.reason,
      httpStatus: Number.isFinite(Number(res?.status)) ? Number(res.status) : null,
      durationMs: duration(),
      checkedAt
    };
  } catch (err) {
    const aborted =
      controller.signal.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError';
    const cause = err?.cause;
    const detail = String(cause?.code || cause?.message || '').trim();
    const message = [err?.message || String(err), detail].filter(Boolean).join(' · ');
    return {
      status: 'fail',
      reason: aborted ? `超时（${timeoutMs}ms 未响应）` : `请求失败：${message}`,
      httpStatus: null,
      durationMs: duration(),
      checkedAt
    };
  } finally {
    clearTimeout(timer);
  }
}
