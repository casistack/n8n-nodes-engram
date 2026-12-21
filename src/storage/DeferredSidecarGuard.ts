import * as fs from 'node:fs';

/**
 * File name suffix of the opt-in deferred-memory journal that sits next to an embedded graph file. The name is
 * shared with the qualified journal runtime and must not change without a format migration.
 */
export const DEFERRED_SIDECAR_SUFFIX = '.deferred-lab.sqlite';

export const deferredSidecarPaths = (persistPath: string): readonly string[] => [
  persistPath + DEFERRED_SIDECAR_SUFFIX,
  `${persistPath}${DEFERRED_SIDECAR_SUFFIX}-wal`,
  `${persistPath}${DEFERRED_SIDECAR_SUFFIX}-shm`,
];

export class DeferredSidecarPresentError extends Error {
  readonly code = 'ENGRAM_DEFERRED_SIDECAR_PRESENT';
  readonly reason = 'deferred_sidecar_present';

  constructor(
    readonly operation: string,
    persistPath: string,
  ) {
    super(
      `Engram refused ${operation}: deferred memory data exists next to ${persistPath} and would be omitted. ` +
        'Use the deferred store export and lifecycle operations instead.',
    );
    this.name = 'DeferredSidecarPresentError';
  }
}

/**
 * Graph-only export and clear operations would silently omit or orphan data held by the deferred journal. They
 * refuse while any journal file exists. A store that never enabled deferred memory has no such file, so the default
 * path is unchanged.
 */
export function assertNoDeferredSidecar(persistPath: string | undefined, operation: string): void {
  if (!persistPath) return;
  if (deferredSidecarPaths(persistPath).some((file) => fs.existsSync(file))) {
    throw new DeferredSidecarPresentError(operation, persistPath);
  }
}
