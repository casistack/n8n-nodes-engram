import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  activateDeferredMemory,
  DeferredAdmissionGate,
  DeferredMemoryUnavailableError,
  runDeferredPreflight,
  verifyDeferredPython,
} from '../../../src/deferred';
import { lifecycleIntentPath } from '../../../src/storage/PersistLockV2';
import {
  makeStore,
  PYTHON_SKIP_REASON,
  SIDECAR_SUFFIX,
  tempRoot,
  TEST_PYTHON,
} from '../../helpers/deferredFixtures';

if (PYTHON_SKIP_REASON) {
  // eslint-disable-next-line no-console
  console.warn(`Deferred preflight tests skipped: ${PYTHON_SKIP_REASON}`);
}
const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;

/** A fake interpreter: a shell script that reports chosen capabilities and records that it was executed. */
function fakePython(root: string, caps: Record<string, unknown>): { file: string; marker: string } {
  const file = path.join(root, `fake-python-${Math.random().toString(16).slice(2)}`);
  const marker = `${file}.ran`;
  fs.writeFileSync(file, `#!/bin/sh\n: > '${marker}'\nprintf '%s' '${JSON.stringify(caps)}'\n`, {
    mode: 0o755,
  });
  return { file, marker };
}

describe('deferred memory activation (no interpreter needed)', () => {
  let root: string;
  beforeAll(() => {
    root = tempRoot('engram-deferred-activation-');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('keeps the default disabled mode free of file, process and platform access', async () => {
    // The CommonJS module object: what the source modules' namespace imports resolve to.
    const fsModule = require('node:fs') as typeof fs;
    const exists = jest.spyOn(fsModule, 'existsSync');
    const stat = jest.spyOn(fsModule, 'statSync');
    try {
      await expect(
        activateDeferredMemory({ config: undefined, backend: 'neo4j', persistPath: undefined }),
      ).resolves.toEqual({
        mode: 'disabled',
      });
      await expect(
        activateDeferredMemory({
          config: { mode: 'disabled' },
          backend: 'embedded',
          persistPath: '/x/store.json',
        }),
      ).resolves.toEqual({ mode: 'disabled' });
      expect(exists).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
    } finally {
      exists.mockRestore();
      stat.mockRestore();
    }
  });

  it('rejects unknown configuration keys and modes', async () => {
    await expect(
      activateDeferredMemory({
        config: { mode: 'later' } as never,
        backend: 'embedded',
        persistPath: '/x',
      }),
    ).rejects.toThrow();
    await expect(
      activateDeferredMemory({
        config: { mode: 'deferred', fallback: true } as never,
        backend: 'embedded',
        persistPath: '/x',
      }),
    ).rejects.toThrow();
  });

  it('refuses Neo4j, a missing store path and a relative interpreter before starting any process', async () => {
    const python = fakePython(root, {
      version: [3, 12, 0],
      pidfd_open: true,
      pidfd_send_signal: true,
      proc: true,
    });
    const refusal = activateDeferredMemory({
      config: { mode: 'deferred', pythonPath: python.file },
      backend: 'neo4j',
      persistPath: undefined,
    });
    await expect(refusal).rejects.toBeInstanceOf(DeferredMemoryUnavailableError);
    await expect(refusal).rejects.toMatchObject({
      reasons: ['backend_unsupported', 'store_path_required'],
    });
    await expect(
      activateDeferredMemory({
        config: { mode: 'deferred', pythonPath: 'python3' },
        backend: 'embedded',
        persistPath: '/x/s.json',
      }),
    ).rejects.toMatchObject({ reasons: ['python_path_invalid'] });
    const preflight = await runDeferredPreflight({
      backend: 'neo4j',
      persistPath: '/x/s.json',
      pythonPath: python.file,
    });
    expect(preflight.ok).toBe(false);
    expect(preflight.reasons).toEqual(['backend_unsupported']);
    expect(fs.existsSync(python.marker)).toBe(false);
  });

  it('refuses an interpreter that is too old or lacks pidfd support, without a fallback', async () => {
    const persistPath = makeStore(root);
    const old = fakePython(root, {
      version: [3, 8, 18],
      pidfd_open: true,
      pidfd_send_signal: true,
      proc: true,
    });
    const noPidfd = fakePython(root, {
      version: [3, 12, 0],
      pidfd_open: false,
      pidfd_send_signal: true,
      proc: true,
    });
    const tooOld = await runDeferredPreflight({
      backend: 'embedded',
      persistPath,
      pythonPath: old.file,
    });
    expect(tooOld).toMatchObject({
      ok: false,
      admitted: false,
      reasons: ['python_version_unsupported'],
    });
    expect(tooOld.python).toBeUndefined();
    const pidfd = await runDeferredPreflight({
      backend: 'embedded',
      persistPath,
      pythonPath: noPidfd.file,
    });
    expect(pidfd.reasons).toEqual(['pidfd_unsupported']);
    const missing = await runDeferredPreflight({
      backend: 'embedded',
      persistPath,
      pythonPath: path.join(root, 'none'),
    });
    expect(missing.reasons).toEqual(['python_missing']);
  });
});

describeWithPython('deferred memory preflight with the configured interpreter', () => {
  let root: string;
  beforeAll(() => {
    root = tempRoot('engram-deferred-preflight-');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('passes on a supported host with a real canary ended by the identity-verified reaper', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    const result = await runDeferredPreflight({
      backend: 'embedded',
      persistPath,
      pythonPath: TEST_PYTHON!,
    });
    expect(result.reasons).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.admitted).toBe(false);
    expect(result.python?.configuredPath).toBe(TEST_PYTHON);
    expect(result.checks.paths).toMatchObject({ ok: true, sidecar: 'known' });
    expect(result.checks.canary).toMatchObject({
      ok: true,
      evidence: {
        relaySpawned: true,
        ready: true,
        relayObservedExit: true,
        reaper: { confirmed: true, killed: 1, waited: 1 },
      },
    });
    expect(
      fs
        .readdirSync(path.dirname(persistPath))
        .filter((name) => name.startsWith('.engram-preflight-')),
    ).toEqual([]);
  });

  it('refuses an unknown journal format, a symlinked graph and an earlier-release lock', async () => {
    const unknown = makeStore(root, { sidecar: true, badFormat: true });
    expect(
      (
        await runDeferredPreflight({
          backend: 'embedded',
          persistPath: unknown,
          pythonPath: TEST_PYTHON!,
        })
      ).reasons,
    ).toEqual(['sidecar_format_unknown']);
    const linked = makeStore(root);
    fs.renameSync(linked, `${linked}.real`);
    fs.symlinkSync(`${linked}.real`, linked);
    expect(
      (
        await runDeferredPreflight({
          backend: 'embedded',
          persistPath: linked,
          pythonPath: TEST_PYTHON!,
        })
      ).reasons,
    ).toEqual(['store_path_symlink']);
    const legacy = makeStore(root);
    fs.writeFileSync(
      `${legacy}.lock`,
      `11111111-1111-4111-8111-111111111111\n${process.pid}\n${new Date().toISOString()}\n`,
    );
    expect(
      (
        await runDeferredPreflight({
          backend: 'embedded',
          persistPath: legacy,
          pythonPath: TEST_PYTHON!,
        })
      ).reasons,
    ).toEqual(['legacy_lock_present']);
  });

  it('refuses a pending lifecycle intent without probing the journal (no -wal/-shm recreated)', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    const sidecar = persistPath + SIDECAR_SUFFIX;
    for (const file of [`${sidecar}-wal`, `${sidecar}-shm`]) fs.rmSync(file, { force: true });
    fs.writeFileSync(lifecycleIntentPath(persistPath), '{"kind":"quarantine","moves":[]}');
    const result = await runDeferredPreflight({
      backend: 'embedded',
      persistPath,
      pythonPath: TEST_PYTHON!,
    });
    expect(result.reasons).toEqual(['lifecycle_intent_pending']);
    expect(result.checks.paths).toBeUndefined();
    expect(result.checks.canary).toBeUndefined();
    expect(fs.existsSync(`${sidecar}-wal`)).toBe(false);
    expect(fs.existsSync(`${sidecar}-shm`)).toBe(false);
  });

  it('admission re-checks static conditions and the interpreter identity even with a cached positive preflight', async () => {
    const persistPath = makeStore(root);
    const link = path.join(root, `python-link-${Date.now()}`);
    fs.symlinkSync(TEST_PYTHON!, link);
    const activation = await activateDeferredMemory({
      config: { mode: 'deferred', pythonPath: link },
      backend: 'embedded',
      persistPath,
    });
    expect(activation.mode).toBe('deferred');
    const gate = (activation as { gate: DeferredAdmissionGate }).gate;
    const token = await gate.admit();
    expect(token.realPath).toBe(fs.realpathSync(TEST_PYTHON!));

    fs.writeFileSync(lifecycleIntentPath(persistPath), '{"kind":"restore","moves":[]}');
    await expect(gate.admit()).rejects.toMatchObject({ reasons: ['lifecycle_intent_pending'] });
    fs.rmSync(lifecycleIntentPath(persistPath));

    await gate.admit();
    const other = path.join(root, `other-interpreter-${Date.now()}`);
    fs.copyFileSync(fs.realpathSync(TEST_PYTHON!), other);
    fs.chmodSync(other, 0o755);
    fs.rmSync(link);
    fs.symlinkSync(other, link);
    await expect(gate.admit()).rejects.toMatchObject({ reasons: ['python_changed'] });
  });

  it('verifies only the interpreter for lifecycle use', () => {
    const token = verifyDeferredPython(TEST_PYTHON!);
    expect(token.version[0]).toBe(3);
    expect(() => verifyDeferredPython('relative/python')).toThrow(DeferredMemoryUnavailableError);
  });

  /**
   * An interpreter path whose file is replaced (new inode) while it runs the given helper step, then runs the real
   * interpreter. Models the configured interpreter being swapped inside a time-of-check window.
   */
  function swappingPython(step: 'caps' | 'canary'): string {
    const file = path.join(root, `swapping-python-${step}-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(
      file,
      `#!/bin/sh\nif [ "$4" = '${step}' ]; then cp "$0" "$0.new" && mv -f "$0.new" "$0"; fi\n` +
        `exec '${TEST_PYTHON}' "$@"\n`,
      { mode: 0o755 },
    );
    return file;
  }

  it('R66: refuses an interpreter replaced during the capability probe or the canary wait', async () => {
    // Control: the same wrapper without a swap passes.
    expect(verifyDeferredPython(swappingPython('canary')).version[0]).toBe(3);
    expect(() => verifyDeferredPython(swappingPython('caps'))).toThrow(
      expect.objectContaining({ reasons: ['python_changed'] }),
    );
    const persistPath = makeStore(root, { sidecar: true });
    const result = await runDeferredPreflight({
      backend: 'embedded',
      persistPath,
      pythonPath: swappingPython('canary'),
    });
    expect(result.ok).toBe(false);
    expect(result.checks.canary).toMatchObject({ ok: false, reason: 'python_changed' });
    // The canary was still ended through the relay.
    expect(result.checks.canary).toMatchObject({ evidence: { relaySpawned: true, ready: true } });
  });
});

describe('deferred memory source hygiene', () => {
  it('contains no hard-coded interpreter path', () => {
    const dir = path.join(__dirname, '..', '..', '..', 'src', 'deferred');
    const files = fs.readdirSync(dir, { recursive: true }) as string[];
    for (const name of files.filter((file) => /\.(ts|py)$/.test(file))) {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      expect({
        name,
        hit: /\/usr\/bin\/python|\/usr\/local\/bin\/python|spawn\w*\(\s*['"]python/.test(text),
      }).toEqual({
        name,
        hit: false,
      });
    }
  });
});
