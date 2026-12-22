import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The deferred journal runs on an explicitly configured Python interpreter. Nothing in this module searches PATH or
 * falls back to a default interpreter: every spawn uses the configured absolute path, and only after the preflight
 * has verified it and the file still resolves to the same inode.
 */
export const DEFERRED_PYTHON_DIR = path.join(__dirname, 'python');
export const SIDECAR_TOOL = path.join(DEFERRED_PYTHON_DIR, 'sidecar_tool.py');
export const SESSION_REAPER = path.join(DEFERRED_PYTHON_DIR, 'journal_session_reap.py');
/** Child environment: no inherited variables (no PYTHONPATH, PYTHONHOME or PATH search). */
export const DEFERRED_CHILD_ENV: Readonly<NodeJS.ProcessEnv> = Object.freeze({
  PATH: '/usr/bin:/bin',
  LANG: 'C.UTF-8',
});
export const MIN_PYTHON: readonly [number, number] = [3, 9];
const TOOL_OUTPUT_CAP = 1048576;

export class DeferredMemoryUnavailableError extends Error {
  readonly code = 'ENGRAM_DEFERRED_MEMORY_UNAVAILABLE';

  constructor(
    readonly reasons: readonly string[],
    readonly details?: unknown,
  ) {
    super(`Deferred memory is unavailable: ${reasons.join(', ')}`);
    this.name = 'DeferredMemoryUnavailableError';
  }
}

export interface VerifiedDeferredPython {
  readonly configuredPath: string;
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly version: readonly [number, number, number];
  readonly sqlite: string;
}

const verifiedTokens = new WeakSet<VerifiedDeferredPython>();

/** Only the preflight mints tokens (this function is not re-exported); a structurally similar object is refused. */
export function mintVerifiedDeferredPython(value: VerifiedDeferredPython): VerifiedDeferredPython {
  const token = Object.freeze({
    ...value,
    version: Object.freeze([...value.version]) as VerifiedDeferredPython['version'],
  });
  verifiedTokens.add(token);
  return token;
}

/** Re-checks before every spawn: same token origin, same resolved file, same inode. */
export function assertDeferredPythonUnchanged(python: VerifiedDeferredPython): string {
  if (!verifiedTokens.has(python))
    throw new DeferredMemoryUnavailableError(['python_not_verified']);
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = fs.realpathSync(python.configuredPath);
    stat = fs.statSync(realPath);
  } catch {
    throw new DeferredMemoryUnavailableError(['python_changed']);
  }
  if (realPath !== python.realPath || stat.dev !== python.dev || stat.ino !== python.ino) {
    throw new DeferredMemoryUnavailableError(['python_changed']);
  }
  return python.configuredPath;
}

export function isUsableConfiguredPythonPath(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && path.isAbsolute(value) && !value.includes('\0')
  );
}

export function parseToolJson(text: string | null | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface ToolResult {
  ok: boolean;
  reason?: string | null;
  [key: string]: unknown;
}

/** Bounded synchronous run of the helper with an unverified path (preflight only, before a token exists). */
export function runToolSyncUnverified(
  pythonPath: string,
  args: readonly string[],
  timeoutMs: number,
): { json: Record<string, unknown> | null; timedOut: boolean; status: number | null } {
  const result = spawnSync(pythonPath, ['-I', '-B', SIDECAR_TOOL, ...args], {
    env: DEFERRED_CHILD_ENV,
    encoding: 'utf8',
    timeout: Math.max(1, Math.floor(timeoutMs)),
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: TOOL_OUTPUT_CAP,
  });
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  return {
    json: !result.error && result.status === 0 ? parseToolJson(result.stdout) : null,
    timedOut,
    status: result.status,
  };
}

/**
 * Asynchronous bounded run (the event loop stays free, so a held lock keeps its heartbeat). SIGKILL at the deadline,
 * then waits for the child to close before resolving.
 */
export function runTool(
  python: VerifiedDeferredPython,
  args: readonly string[],
  timeoutMs: number,
  toolPath: string = SIDECAR_TOOL,
): Promise<ToolResult> {
  let executable: string;
  try {
    executable = assertDeferredPythonUnchanged(python);
  } catch (error) {
    return Promise.resolve({
      ok: false,
      reason: (error as DeferredMemoryUnavailableError).reasons?.[0] ?? 'python_changed',
    });
  }
  return new Promise((resolve) => {
    const child = spawn(executable, ['-I', '-B', toolPath, ...args], {
      env: DEFERRED_CHILD_ENV,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill('SIGKILL');
      },
      Math.max(1, Math.floor(timeoutMs)),
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (output.length < TOOL_OUTPUT_CAP) output += chunk;
    });
    child.on('error', () => {
      /* reported through 'close' */
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, reason: 'tool_timeout' });
      if (code !== 0) return resolve({ ok: false, reason: 'tool_failed' });
      const parsed = parseToolJson(output);
      resolve(
        parsed && typeof parsed.ok === 'boolean'
          ? (parsed as ToolResult)
          : { ok: false, reason: 'tool_failed' },
      );
    });
  });
}
