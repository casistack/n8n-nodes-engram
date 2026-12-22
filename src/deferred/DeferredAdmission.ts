import { performance } from 'node:perf_hooks';
import {
  DeferredMemoryConfigSchema,
  type DeferredMemoryConfigInput,
} from '../schemas/DeferredMemoryConfig.schema';
import {
  runDeferredPreflight,
  runDeferredStaticChecks,
  type DeferredPreflightResult,
} from './DeferredPreflight';
import {
  assertDeferredPythonUnchanged,
  DeferredMemoryUnavailableError,
  isUsableConfiguredPythonPath,
  type VerifiedDeferredPython,
} from './DeferredPython';

/** A positive preflight is reused for at most this long; a reaper or tool failure invalidates it at once. */
export const DEFERRED_PREFLIGHT_CACHE_MS = 5 * 60 * 1000;

export interface DeferredMemoryActivationInput {
  config: DeferredMemoryConfigInput | undefined;
  backend: string;
  persistPath: string | undefined;
}

export type DeferredMemoryActivation =
  | { readonly mode: 'disabled' }
  | {
      readonly mode: 'deferred';
      readonly gate: DeferredAdmissionGate;
      readonly preflight: DeferredPreflightResult;
    };

/**
 * Admission gate for one embedded store. Static checks (platform, backend, pending lifecycle intent, earlier-release
 * lock, unchanged interpreter) run on every admission. The subprocess checks (interpreter capabilities, store probe,
 * canary and reaper) are reused only within DEFERRED_PREFLIGHT_CACHE_MS of a positive result.
 */
export class DeferredAdmissionGate {
  private cached: { result: DeferredPreflightResult; at: number } | undefined;

  constructor(
    readonly backend: string,
    readonly persistPath: string,
    private readonly pythonPath: string,
    private readonly cacheMs: number = DEFERRED_PREFLIGHT_CACHE_MS,
  ) {}

  invalidate(): void {
    this.cached = undefined;
  }

  /** Resolves with the verified interpreter or throws DeferredMemoryUnavailableError. Never acknowledges anything. */
  async admit(): Promise<VerifiedDeferredPython> {
    const staticChecks = runDeferredStaticChecks({
      backend: this.backend,
      persistPath: this.persistPath,
    });
    if (staticChecks.reasons.length > 0) {
      this.invalidate();
      throw new DeferredMemoryUnavailableError(staticChecks.reasons, staticChecks.checks);
    }
    const cached = this.cached;
    if (cached && cached.result.python && performance.now() - cached.at <= this.cacheMs) {
      try {
        assertDeferredPythonUnchanged(cached.result.python);
        return cached.result.python;
      } catch (error) {
        this.invalidate();
        throw error;
      }
    }
    const result = await this.preflight();
    return result.python as VerifiedDeferredPython;
  }

  /** Full preflight; caches only a positive result. */
  async preflight(): Promise<DeferredPreflightResult> {
    this.invalidate();
    const result = await runDeferredPreflight({
      backend: this.backend,
      persistPath: this.persistPath,
      pythonPath: this.pythonPath,
    });
    if (!result.ok || !result.python)
      throw new DeferredMemoryUnavailableError(result.reasons, result.checks);
    this.cached = { result, at: performance.now() };
    return result;
  }
}

/**
 * Resolves the configured memory mode. `disabled` (the default, including an absent config) performs no file,
 * process or platform access. `deferred` refuses unsupported configurations before any subprocess is started and
 * then requires a positive preflight; there is no fallback to the synchronous path.
 */
export async function activateDeferredMemory(
  input: DeferredMemoryActivationInput,
): Promise<DeferredMemoryActivation> {
  const config = DeferredMemoryConfigSchema.parse(input.config ?? {});
  if (config.mode === 'disabled') return { mode: 'disabled' };
  const reasons: string[] = [];
  if (input.backend !== 'embedded') reasons.push('backend_unsupported');
  if (process.platform !== 'linux') reasons.push('platform_unsupported');
  if (typeof input.persistPath !== 'string' || input.persistPath.length === 0)
    reasons.push('store_path_required');
  if (!isUsableConfiguredPythonPath(config.pythonPath)) reasons.push('python_path_invalid');
  if (reasons.length > 0) throw new DeferredMemoryUnavailableError(reasons);
  const gate = new DeferredAdmissionGate(
    input.backend,
    input.persistPath as string,
    config.pythonPath as string,
  );
  const preflight = await gate.preflight();
  return { mode: 'deferred', gate, preflight };
}

const gates = new Map<string, DeferredAdmissionGate>();

export interface AdmittedDeferredStore {
  readonly gate: DeferredAdmissionGate;
  readonly python: VerifiedDeferredPython;
}

/**
 * Admission for one operation of an activated embedded store. Same refusals as activateDeferredMemory, before any
 * subprocess; then the store's gate admits (static checks every time, positive preflight reused for at most
 * DEFERRED_PREFLIGHT_CACHE_MS). The cache only skips repeating the subprocess preflight: journal format, binding,
 * source, host and fence checks still run in the journal on every operation. Callers invalidate the gate on any
 * journal, reaper or tool failure. `disabled` returns null and touches nothing.
 */
export async function admitDeferredStore(
  input: DeferredMemoryActivationInput,
): Promise<AdmittedDeferredStore | null> {
  const config = DeferredMemoryConfigSchema.parse(input.config ?? {});
  if (config.mode === 'disabled') return null;
  const reasons: string[] = [];
  if (input.backend !== 'embedded') reasons.push('backend_unsupported');
  if (process.platform !== 'linux') reasons.push('platform_unsupported');
  if (typeof input.persistPath !== 'string' || input.persistPath.length === 0)
    reasons.push('store_path_required');
  if (!isUsableConfiguredPythonPath(config.pythonPath)) reasons.push('python_path_invalid');
  if (reasons.length > 0) throw new DeferredMemoryUnavailableError(reasons);
  const key = `${input.persistPath as string}\0${config.pythonPath as string}`;
  let gate = gates.get(key);
  if (!gate) {
    gate = new DeferredAdmissionGate(
      input.backend,
      input.persistPath as string,
      config.pythonPath as string,
    );
    gates.set(key, gate);
  }
  const python = await gate.admit();
  return Object.freeze({ gate, python });
}
