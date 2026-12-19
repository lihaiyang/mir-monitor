/**
 * Data-directory resolution shared by the main process and the MCP server.
 *
 * The main process always uses `<userData>/plugin-data/mir-monitor` (MIR also passes that
 * directory to the MCP server as `MIR_MONITOR_DATA_DIR`), so both sides read the same file.
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function expandHome(targetPath, home = homedir()) {
  const raw = String(targetPath ?? '').trim();
  if (!raw) return '';
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2));
  return raw;
}

/** Data dir for the main process: `<ctx.paths.userData>/plugin-data/mir-monitor`. */
export function pluginDataDirFor(userData) {
  return join(String(userData || homedir()), 'plugin-data', 'mir-monitor');
}

/** Canonical fallback used when MIR_MONITOR_DATA_DIR is not set (e.g. CLI runs). */
export function canonicalMonitorDir(home = homedir()) {
  return join(home, '.mir', 'plugins-data', 'mir-monitor');
}

/** Resolve the data dir for the MCP server process (`--data-dir` wins over the env var). */
export function resolveMonitorDataDir({ env = process.env, home = homedir(), dataDir } = {}) {
  const explicit = expandHome(dataDir, home) || expandHome(env?.MIR_MONITOR_DATA_DIR, home);
  if (explicit) return resolve(explicit);
  return canonicalMonitorDir(home);
}
