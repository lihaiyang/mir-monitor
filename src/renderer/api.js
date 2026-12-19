let _ctx = null;

export function setPluginContext(ctx) {
  _ctx = ctx;
}

export function getPluginContext() {
  return _ctx;
}

export async function invoke(channel, ...args) {
  if (!_ctx) throw new Error('mir-monitor plugin context not initialized');
  const res = await _ctx.ipc.invoke(channel, ...args);
  if (res && typeof res === 'object' && 'ok' in res) {
    if (!res.ok) throw new Error(res.error || '操作失败');
    return res.data;
  }
  return res;
}

export function notify(text, type = 'info') {
  try {
    _ctx?.notify?.(text, type);
  } catch {
    // ignore
  }
}

/** Subscribe to a main-process push channel; returns an unsubscribe function. */
export function onIpc(channel, cb) {
  if (!_ctx?.ipc?.on) return () => undefined;
  try {
    return _ctx.ipc.on(channel, cb) || (() => undefined);
  } catch {
    return () => undefined;
  }
}
