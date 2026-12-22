import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  checkDeferredDowngrade,
  exportDeferredStore,
  LifecycleLockBusyError,
  quarantineDeferredStore,
  recoverDeferredStore,
  restoreDeferredStore,
  runDeferredPreflight,
  verifyDeferredExport,
  verifyDeferredPython,
  type VerifiedDeferredPython,
} from '../../../src/deferred';
import { runTool } from '../../../src/deferred/DeferredPython';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import {
  acquirePersistLockV2,
  BOOT_ID,
  HOST,
  lifecycleCommitPath,
  lifecycleIntentPath,
  procStartTicks,
  SELF_PIDNS,
} from '../../../src/storage/PersistLockV2';
import {
  compiledDeferredModules,
  fileHashes,
  makeStore,
  PYTHON_SKIP_REASON,
  SIDECAR_SUFFIX,
  tempRoot,
  TEST_PYTHON,
  walOnlyWrite,
} from '../../helpers/deferredFixtures';

if (PYTHON_SKIP_REASON) {
  // eslint-disable-next-line no-console
  console.warn(`Deferred lifecycle tests skipped: ${PYTHON_SKIP_REASON}`);
}
const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;

describeWithPython('deferred store lifecycle', () => {
  let root: string;
  let python: VerifiedDeferredPython;
  let exportCounter = 0;

  beforeAll(() => {
    root = tempRoot('engram-deferred-lifecycle-');
    python = verifyDeferredPython(TEST_PYTHON!);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const digest = async (sidecar: string): Promise<string> => {
    const result = await runTool(python, ['inspect', sidecar], 10000);
    expect(result.ok).toBe(true);
    return result.logicalSha256 as string;
  };
  const exportDir = (persistPath: string): string =>
    path.join(path.dirname(persistPath), `export-${exportCounter++}`);
  const exported = async (persistPath: string): Promise<string> => {
    const dir = exportDir(persistPath);
    const result = await exportDeferredStore(persistPath, dir, python);
    expect(result).toMatchObject({ ok: true });
    return dir;
  };
  const storeFiles = (persistPath: string): Record<string, string> => {
    const all = fileHashes(path.dirname(persistPath));
    return Object.fromEntries(
      Object.entries(all).filter(
        ([name]) => name === 'store.json' || name === `store.json${SIDECAR_SUFFIX}`,
      ),
    );
  };

  /** Runs one lifecycle call in a child process that SIGKILLs itself at the named hook (crash with lock left behind). */
  function crashChild(call: string, hook: string, index = -1): void {
    const { dir, env } = compiledDeferredModules();
    const condition = index < 0 ? 'true' : `i===${index}`;
    const script =
      `const L=require(${JSON.stringify(path.join(dir, 'deferred', 'DeferredLifecycle.js'))});` +
      `const P=require(${JSON.stringify(path.join(dir, 'deferred', 'DeferredPreflight.js'))});` +
      `const python=P.verifyDeferredPython(${JSON.stringify(TEST_PYTHON)});` +
      `const die=()=>process.kill(process.pid,'SIGKILL');` +
      `const hooks={${hook}:(i)=>{if(${condition})die();}};` +
      `(${call}).then((r)=>{console.log(JSON.stringify(r));process.exit(3)});`;
    const result = spawnSync(process.execPath, ['-e', script], {
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect({ hook, index, signal: result.signal, stderr: result.stderr }).toEqual({
      hook,
      index,
      signal: 'SIGKILL',
      stderr: '',
    });
  }

  it('exports graph and journal coherently, including frames that exist only in the WAL', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    walOnlyWrite(persistPath);
    const live = await digest(persistPath + SIDECAR_SUFFIX);
    const dir = exportDir(persistPath);
    const result = await exportDeferredStore(persistPath, dir, python);
    expect(result).toMatchObject({
      ok: true,
      manifest: { files: { sidecar: { logicalSha256: live } } },
    });
    expect(fs.readdirSync(dir).sort()).toEqual(['graph.json', 'manifest.json', 'sidecar.sqlite']);
    expect(await verifyDeferredExport(dir, python)).toMatchObject({ ok: true });
    const copy = spawnSync(
      TEST_PYTHON!,
      [
        '-I',
        '-c',
        'import sqlite3,sys;print(sqlite3.connect(sys.argv[1]).execute("SELECT body FROM source WHERE seq=1").fetchone()[0])',
        path.join(dir, 'sidecar.sqlite'),
      ],
      {
        encoding: 'utf8',
      },
    );
    expect(copy.stdout.trim()).toBe('wal-only newest');
  });

  it('never accepts an incomplete, tampered or extended bundle', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    const failed = exportDir(persistPath);
    await expect(
      exportDeferredStore(persistPath, failed, python, {
        hooks: {
          afterGraph: () => {
            throw new Error('injected');
          },
        },
      }),
    ).rejects.toThrow('injected');
    expect(fs.existsSync(path.join(failed, 'INCOMPLETE'))).toBe(true);
    expect(await verifyDeferredExport(failed, python)).toEqual({
      ok: false,
      reason: 'bundle_incomplete',
    });
    expect(await quarantineDeferredStore(persistPath, python, { exportDir: failed })).toMatchObject(
      { ok: false, reason: 'export_required' },
    );

    const good = await exported(persistPath);
    fs.writeFileSync(path.join(good, 'extra'), 'x');
    expect(await verifyDeferredExport(good, python)).toEqual({
      ok: false,
      reason: 'bundle_file_set',
    });
    fs.rmSync(path.join(good, 'extra'));
    fs.appendFileSync(path.join(good, 'graph.json'), ' ');
    expect(await verifyDeferredExport(good, python)).toEqual({ ok: false, reason: 'bundle_hash' });
  });

  it('leaves a crashed export marked incomplete and recovers its dead lifecycle lock', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    const before = storeFiles(persistPath);
    const dir = exportDir(persistPath);
    crashChild(
      `L.exportDeferredStore(${JSON.stringify(persistPath)},${JSON.stringify(dir)},python,{hooks})`,
      'beforeComplete',
    );
    expect(fs.existsSync(`${persistPath}.lock`)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'INCOMPLETE'))).toBe(true);
    expect(await verifyDeferredExport(dir, python)).toEqual({
      ok: false,
      reason: 'bundle_incomplete',
    });
    expect(await checkDeferredDowngrade(persistPath, python)).toMatchObject({
      safeToDowngrade: false,
      reasons: ['deferred_sidecar_present'],
    });
    expect(storeFiles(persistPath)).toEqual(before);
  });

  it('refuses quarantine without a matching complete export, including after a newer journal write', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    expect(await quarantineDeferredStore(persistPath, python)).toMatchObject({
      ok: false,
      reason: 'export_required',
      pending: { conversation: 1, job: 1, leaseWithFence: 1 },
    });
    const stale = await exported(persistPath);
    walOnlyWrite(persistPath, 'newer than the export');
    expect(await quarantineDeferredStore(persistPath, python, { exportDir: stale })).toMatchObject({
      ok: false,
      reason: 'export_required',
    });
    expect(fs.existsSync(persistPath + SIDECAR_SUFFIX)).toBe(true);
  });

  it('quarantines into a preserved archive after a verified export and restores it into an empty slot', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    walOnlyWrite(persistPath);
    const live = await digest(persistPath + SIDECAR_SUFFIX);
    const graphBefore = fs.readFileSync(persistPath, 'utf8');
    const bundle = await exported(persistPath);
    const result = await quarantineDeferredStore(persistPath, python, { exportDir: bundle });
    expect(result.ok).toBe(true);
    const archive = (result as { quarantine: string }).quarantine;
    expect(fs.existsSync(persistPath)).toBe(false);
    expect(fs.existsSync(persistPath + SIDECAR_SUFFIX)).toBe(false);
    expect(await digest(path.join(archive, `store.json${SIDECAR_SUFFIX}`))).toBe(live);
    expect(fs.readFileSync(path.join(archive, 'store.json'), 'utf8')).toBe(graphBefore);

    expect(await restoreDeferredStore(persistPath, bundle, python)).toEqual({
      ok: true,
      restored: ['graph', 'sidecar'],
    });
    expect(fs.readFileSync(persistPath, 'utf8')).toBe(graphBefore);
    expect(await digest(persistPath + SIDECAR_SUFFIX)).toBe(live);
    expect(await restoreDeferredStore(persistPath, bundle, python)).toEqual({
      ok: false,
      reason: 'target_not_empty',
    });
    expect(
      fs.readdirSync(path.dirname(persistPath)).filter((name) => name.includes('.restore-')),
    ).toEqual([]);
  });

  it('rolls back byte-identically when a move fails in process', async () => {
    for (const index of [0, 1, 2, 3]) {
      const persistPath = makeStore(root, { sidecar: true });
      const bundle = await exported(persistPath);
      // Checkpoint first so the hashes compare the state the quarantine itself starts from.
      await runTool(python, ['checkpoint', persistPath + SIDECAR_SUFFIX], 10000);
      const live = await digest(persistPath + SIDECAR_SUFFIX);
      const before = storeFiles(persistPath);
      const result = await quarantineDeferredStore(persistPath, python, {
        exportDir: bundle,
        hooks: {
          afterMove: (i) => {
            if (i === index) throw new Error('injected');
          },
        },
      });
      expect({ index, result }).toMatchObject({ index, result: { ok: false, rolledBack: true } });
      expect(storeFiles(persistPath)).toEqual(before);
      expect(await digest(persistPath + SIDECAR_SUFFIX)).toBe(live);
      expect(fs.existsSync(lifecycleIntentPath(persistPath))).toBe(false);
      expect(
        fs.readdirSync(path.dirname(persistPath)).filter((name) => name.includes('.deleted-')),
      ).toEqual([]);
    }
  });

  it('after a crash at every quarantine step, storage and admission refuse until recovery restores a consistent store', async () => {
    const steps: Array<[string, number, 'rolled_back' | 'rolled_forward']> = [
      ['afterIntent', -1, 'rolled_back'],
      ['afterMove', 0, 'rolled_back'],
      ['afterMove', 1, 'rolled_back'],
      ['afterMove', 2, 'rolled_back'],
      ['afterMove', 3, 'rolled_back'],
      ['afterCommit', -1, 'rolled_forward'],
    ];
    for (const [hook, index, expected] of steps) {
      const persistPath = makeStore(root, { sidecar: true });
      const live = await digest(persistPath + SIDECAR_SUFFIX);
      const graph = fs.readFileSync(persistPath, 'utf8');
      const bundle = await exported(persistPath);
      crashChild(
        `L.quarantineDeferredStore(${JSON.stringify(persistPath)},python,{exportDir:${JSON.stringify(bundle)},hooks})`,
        hook,
        index,
      );
      const preflight = await runDeferredPreflight({
        backend: 'embedded',
        persistPath,
        pythonPath: TEST_PYTHON!,
      });
      expect(preflight.reasons).toContain('lifecycle_intent_pending');
      await expect(
        acquirePersistLockV2({}, persistPath, undefined, {
          timeoutMs: 200,
          staleMs: 30000,
          heartbeatMs: 50,
        }),
      ).rejects.toMatchObject({ code: 'ENGRAM_LIFECYCLE_INTENT_PENDING' });
      const storage = new GraphologyStorage(persistPath);
      await expect(storage.initialize()).rejects.toMatchObject({
        code: 'ENGRAM_LIFECYCLE_INTENT_PENDING',
      });

      const recovery = await recoverDeferredStore(persistPath);
      expect({ hook, index, action: recovery.action }).toEqual({ hook, index, action: expected });
      expect(
        fs.existsSync(lifecycleIntentPath(persistPath)) ||
          fs.existsSync(lifecycleCommitPath(persistPath)),
      ).toBe(false);
      if (expected === 'rolled_back') {
        expect(fs.readFileSync(persistPath, 'utf8')).toBe(graph);
        expect(await digest(persistPath + SIDECAR_SUFFIX)).toBe(live);
      } else {
        expect(fs.existsSync(persistPath)).toBe(false);
        const archive = fs
          .readdirSync(path.dirname(persistPath))
          .find((name) => name.startsWith('store.json.deleted-'))!;
        expect(
          await digest(
            path.join(path.dirname(persistPath), archive, `store.json${SIDECAR_SUFFIX}`),
          ),
        ).toBe(live);
      }
    }
  });

  it('reports a conflict and moves nothing when a writer recreated the graph after a crash', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    const bundle = await exported(persistPath);
    crashChild(
      `L.quarantineDeferredStore(${JSON.stringify(persistPath)},python,{exportDir:${JSON.stringify(bundle)},hooks})`,
      'afterMove',
      3,
    );
    fs.writeFileSync(persistPath, '{"recreated":true}');
    const withoutLock = (): Record<string, string> => {
      const { ['store.json.lock']: _lock, ...rest } = fileHashes(path.dirname(persistPath));
      return rest;
    };
    const before = withoutLock();
    expect(fs.existsSync(`${persistPath}.lock`)).toBe(true); // the crashed child's lock
    expect(await recoverDeferredStore(persistPath)).toMatchObject({
      action: 'conflict',
      conflicts: ['store.json'],
    });
    expect(withoutLock()).toEqual(before);
    expect(fs.existsSync(`${persistPath}.lock`)).toBe(false); // verified-dead lifecycle lock removed, then released
    expect(fs.existsSync(lifecycleIntentPath(persistPath))).toBe(true);
  });

  it('treats an unreadable intent as a conflict for the operator instead of failing or guessing', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    fs.writeFileSync(lifecycleIntentPath(persistPath), '');
    const before = fileHashes(path.dirname(persistPath));
    await expect(recoverDeferredStore(persistPath)).resolves.toEqual({
      action: 'conflict',
      reason: 'intent_unreadable',
    });
    expect(fileHashes(path.dirname(persistPath))).toEqual(before);
  });

  it('restores a crashed restore back to an empty slot', async () => {
    const source = makeStore(root, { sidecar: true });
    const bundle = await exported(source);
    const target = path.join(root, `restore-target-${Date.now()}`, 'store.json');
    fs.mkdirSync(path.dirname(target));
    crashChild(
      `L.restoreDeferredStore(${JSON.stringify(target)},${JSON.stringify(bundle)},python,{hooks})`,
      'afterMove',
      0,
    );
    expect(await recoverDeferredStore(target)).toMatchObject({
      action: 'rolled_back',
      kind: 'restore',
    });
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(target + SIDECAR_SUFFIX)).toBe(false);
  });

  const stageLeftovers = (target: string): string[] =>
    fs
      .readdirSync(path.dirname(target))
      .filter((name) => name.includes('.restore-') || name.endsWith('.engram-restore-stage'));

  it('D64-1: recovery removes the staged copies of a crashed restore (mid-move and before the intent)', async () => {
    const source = makeStore(root, { sidecar: true });
    const bundle = await exported(source);
    const bundleBefore = fileHashes(bundle);
    for (const [hook, index] of [
      ['afterMove', 0],
      ['afterStage', -1],
      ['afterIntent', -1],
    ] as const) {
      const target = path.join(root, `restore-stage-${hook}-${Date.now()}`, 'store.json');
      fs.mkdirSync(path.dirname(target));
      fs.writeFileSync(path.join(path.dirname(target), 'operator-notes.txt'), 'keep');
      crashChild(
        `L.restoreDeferredStore(${JSON.stringify(target)},${JSON.stringify(bundle)},python,{hooks})`,
        hook,
        index,
      );
      expect(stageLeftovers(target).length).toBeGreaterThan(0);
      const outcome = await recoverDeferredStore(target);
      expect(['rolled_back', 'none']).toContain(outcome.action);
      expect(stageLeftovers(target)).toEqual([]);
      expect(fs.readdirSync(path.dirname(target)).sort()).toEqual(['operator-notes.txt']);
      // The slot is empty again: a fresh restore succeeds.
      await expect(restoreDeferredStore(target, bundle, python)).resolves.toMatchObject({
        ok: true,
      });
      expect(stageLeftovers(target)).toEqual([]);
    }
    expect(fileHashes(bundle)).toEqual(bundleBefore);
  });

  it("D64-1: a stage marker listing anything but this store's own stage files is a conflict and nothing is removed", async () => {
    const target = path.join(root, `restore-foreign-${Date.now()}`, 'store.json');
    fs.mkdirSync(path.dirname(target));
    const foreign = path.join(path.dirname(target), 'operator.json');
    fs.writeFileSync(foreign, 'operator data');
    fs.writeFileSync(
      target + '.engram-restore-stage',
      JSON.stringify({ id: 'x', files: [foreign] }),
    );
    const before = fileHashes(path.dirname(target));
    await expect(recoverDeferredStore(target)).resolves.toMatchObject({
      action: 'conflict',
      reason: 'stage_marker_unreadable',
    });
    expect(fileHashes(path.dirname(target))).toEqual(before);
  });

  /** SQLite header bytes 18/19 (file format write/read version): 2/2 = WAL, 1/1 = rollback journal. No open. */
  const headerMode = (file: string): 'wal' | 'rollback' | 'other' => {
    const header = fs.readFileSync(file).subarray(18, 20);
    if (header[0] === 2 && header[1] === 2) return 'wal';
    if (header[0] === 1 && header[1] === 1) return 'rollback';
    return 'other';
  };

  it('F65-1: restore stages the journal in WAL mode with every row; the export bundle stays an unchanged DELETE-mode copy', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    walOnlyWrite(persistPath);
    const live = await digest(persistPath + SIDECAR_SUFFIX);
    const liveCounts = (await runTool(python, ['inspect', persistPath + SIDECAR_SUFFIX], 10000))
      .counts;
    const bundle = await exported(persistPath);
    expect(headerMode(path.join(bundle, 'sidecar.sqlite'))).toBe('rollback');
    expect((await quarantineDeferredStore(persistPath, python, { exportDir: bundle })).ok).toBe(
      true,
    );
    const bundleBefore = fileHashes(bundle);

    expect(await restoreDeferredStore(persistPath, bundle, python)).toEqual({
      ok: true,
      restored: ['graph', 'sidecar'],
    });
    const restored = persistPath + SIDECAR_SUFFIX;
    expect(headerMode(restored)).toBe('wal');
    // A self-contained file: no -wal/-shm moved with it, nothing staged left behind.
    expect(fs.existsSync(`${restored}-wal`)).toBe(false);
    expect(fs.existsSync(`${restored}-shm`)).toBe(false);
    expect(stageLeftovers(persistPath)).toEqual([]);
    const inspected = await runTool(python, ['inspect', restored], 10000);
    expect(inspected).toMatchObject({
      ok: true,
      logicalSha256: live,
      counts: liveCounts,
      pending: { conversation: 1, job: 1, leaseWithFence: 1 },
    });
    // The bundle was opened read-only and never converted.
    expect(fileHashes(bundle)).toEqual(bundleBefore);
    expect(headerMode(path.join(bundle, 'sidecar.sqlite'))).toBe('rollback');
    expect(await verifyDeferredExport(bundle, python)).toMatchObject({ ok: true });
  });

  it('F65-1: a crash before or after the WAL stage, or a helper killed mid-stage, loses nothing and recovers to an empty slot', async () => {
    const source = makeStore(root, { sidecar: true });
    const live = await digest(source + SIDECAR_SUFFIX);
    const bundle = await exported(source);
    const bundleBefore = fileHashes(bundle);
    for (const hook of ['beforeSidecarStage', 'afterSidecarStage'] as const) {
      const target = path.join(root, `restore-wal-${hook}-${Date.now()}`, 'store.json');
      fs.mkdirSync(path.dirname(target));
      crashChild(
        `L.restoreDeferredStore(${JSON.stringify(target)},${JSON.stringify(bundle)},python,{hooks})`,
        hook,
      );
      const marker = JSON.parse(fs.readFileSync(`${target}.engram-restore-stage`, 'utf8')) as {
        files: string[];
      };
      // Simulate a helper that also died mid-stage: a partial stage file with WAL residue.
      for (const file of marker.files.filter((name) => /\.sidecar(-wal)?$/.test(name)))
        if (!fs.existsSync(file)) fs.writeFileSync(file, 'partial');
      expect(stageLeftovers(target).length).toBeGreaterThan(1);
      expect(await recoverDeferredStore(target)).toEqual({ action: 'none' });
      expect(fs.readdirSync(path.dirname(target))).toEqual([]);
      expect(fileHashes(bundle)).toEqual(bundleBefore);
      await expect(restoreDeferredStore(target, bundle, python)).resolves.toMatchObject({
        ok: true,
      });
      expect(headerMode(target + SIDECAR_SUFFIX)).toBe('wal');
      expect(await digest(target + SIDECAR_SUFFIX)).toBe(live);
    }

    // In process: the helper is SIGKILLed after writing a partial stage file and -wal. Restore fails closed, its
    // cleanup removes the stage file and its derived files, and the slot and bundle are unchanged.
    const dying = path.join(root, `dying-stage-tool-${Date.now()}.py`);
    fs.writeFileSync(
      dying,
      [
        'import os, runpy, signal, sys',
        `REAL = ${JSON.stringify(path.join(__dirname, '../../../src/deferred/python/sidecar_tool.py'))}`,
        "if sys.argv[1] == 'stage':",
        "    open(sys.argv[3], 'wb').write(b'partial')",
        "    open(sys.argv[3] + '-wal', 'wb').write(b'frames')",
        '    os.kill(os.getpid(), signal.SIGKILL)',
        'sys.argv = [REAL] + sys.argv[1:]',
        "runpy.run_path(REAL, run_name='__main__')",
      ].join('\n'),
    );
    const target = path.join(root, `restore-wal-killed-${Date.now()}`, 'store.json');
    fs.mkdirSync(path.dirname(target));
    expect(await restoreDeferredStore(target, bundle, python, { toolPath: dying })).toEqual({
      ok: false,
      reason: 'restore_stage_mismatch',
    });
    expect(fs.readdirSync(path.dirname(target))).toEqual([]);
    expect(fileHashes(bundle)).toEqual(bundleBefore);
  });

  it('never steals a storage lock (live or dead) and never steals a live lifecycle lock', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    const identity = (pid: number, role: string, start: string) =>
      `22222222-2222-4222-8222-222222222222\n${pid}\n${new Date().toISOString()}\n${role}\n${start}\n${BOOT_ID}\n${HOST}\n${SELF_PIDNS}\n`;
    let dead = 4194000;
    while (procStartTicks(dead) !== null) dead -= 1;
    for (const text of [
      identity(process.pid, 'storage', procStartTicks(process.pid)!),
      identity(dead, 'storage', '1'),
      identity(process.pid, 'lifecycle', procStartTicks(process.pid)!),
    ]) {
      fs.writeFileSync(`${persistPath}.lock`, text);
      await expect(
        checkDeferredDowngrade(persistPath, python, { waitMs: 200 }),
      ).rejects.toBeInstanceOf(LifecycleLockBusyError);
      expect(fs.readFileSync(`${persistPath}.lock`, 'utf8')).toBe(text);
    }
    fs.writeFileSync(`${persistPath}.lock`, identity(dead, 'lifecycle', '1'));
    await expect(
      checkDeferredDowngrade(persistPath, python, { waitMs: 200 }),
    ).resolves.toMatchObject({ safeToDowngrade: false });
    expect(fs.existsSync(`${persistPath}.lock`)).toBe(false);
  });

  it('keeps the lifecycle lock heartbeat running during a slow tool call', async () => {
    const persistPath = makeStore(root, { sidecar: true });
    const slowTool = path.join(root, 'slow_tool.py');
    fs.writeFileSync(
      slowTool,
      'import json,sys,time\ntime.sleep(1.0)\nsys.stdout.write(json.dumps({"ok": True, "logicalSha256": "x"}))\n',
    );
    const mtimes: number[] = [];
    const sampler = setInterval(() => {
      try {
        mtimes.push(fs.statSync(`${persistPath}.lock`).mtimeMs);
      } catch {
        /* not yet held */
      }
    }, 100);
    try {
      await checkDeferredDowngrade(persistPath, python, { heartbeatMs: 50, toolPath: slowTool });
    } finally {
      clearInterval(sampler);
    }
    expect(new Set(mtimes).size).toBeGreaterThan(3);
  });

  it('reports a store without journal files as safe to downgrade and quarantines it without an export', async () => {
    const persistPath = makeStore(root);
    expect(await checkDeferredDowngrade(persistPath, python)).toEqual({
      safeToDowngrade: true,
      reasons: [],
    });
    const result = await quarantineDeferredStore(persistPath, python);
    expect(result).toMatchObject({ ok: true, moved: ['store.json'] });
    expect(
      fs.readdirSync(path.dirname(persistPath)).filter((name) => /\.(new|steal|dead-)/.test(name)),
    ).toEqual([]);
  });

  it('inspects the journal at the configured path even when the path contains percent escapes', async () => {
    const dir = path.join(root, 'a%41b');
    const decoy = path.join(root, 'aAb');
    fs.mkdirSync(dir);
    fs.mkdirSync(decoy);
    const target = makeStore(root, { sidecar: true });
    const other = makeStore(root, { sidecar: true });
    walOnlyWrite(other, 'different content');
    fs.renameSync(target + SIDECAR_SUFFIX, path.join(dir, `store.json${SIDECAR_SUFFIX}`));
    fs.renameSync(other + SIDECAR_SUFFIX, path.join(decoy, `store.json${SIDECAR_SUFFIX}`));
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(other + SIDECAR_SUFFIX + suffix))
        fs.renameSync(
          other + SIDECAR_SUFFIX + suffix,
          path.join(decoy, `store.json${SIDECAR_SUFFIX}${suffix}`),
        );
    }
    const expected = await digest(path.join(dir, `store.json${SIDECAR_SUFFIX}`));
    expect(expected).not.toBe(await digest(path.join(decoy, `store.json${SIDECAR_SUFFIX}`)));
    const copy = path.join(root, `copy-${Date.now()}.sqlite`);
    expect(
      await runTool(python, ['backup', path.join(dir, `store.json${SIDECAR_SUFFIX}`), copy], 10000),
    ).toMatchObject({
      ok: true,
      logicalSha256: expected,
    });
  });
});

describeWithPython('graph-only operations on a store with a deferred journal', () => {
  let root: string;
  beforeAll(() => {
    root = tempRoot('engram-deferred-guard-');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('refuses export, clear, delete and purge instead of silently omitting journal data', async () => {
    const persistPath = makeStore(root);
    fs.rmSync(persistPath);
    const storage = new GraphologyStorage(persistPath);
    await storage.initialize();
    const episode = await storage.addEpisode({
      group_id: 'g',
      content: 'synthetic',
      role: 'human',
      reference_time: '2026-11-13T00:00:00.000Z',
    });
    await expect(storage.exportGraph()).resolves.toMatchObject({
      episodes: [{ uuid: episode.uuid }],
    });

    fs.writeFileSync(persistPath + SIDECAR_SUFFIX + '-wal', '');
    const refused = { code: 'ENGRAM_DEFERRED_SIDECAR_PRESENT' };
    // R65: the user-facing graph-only export boundary refuses; internal snapshot reads (exportGraph) must keep working,
    // because capture, replay, recall and storage authority paths use them (root review of R64).
    await expect(storage.assertCompleteGraphExport('graph export')).rejects.toMatchObject(refused);
    await expect(storage.exportGraph()).resolves.toMatchObject({
      episodes: [{ uuid: episode.uuid }],
    });
    await expect(storage.clearAll()).rejects.toMatchObject(refused);
    await expect(storage.clearGroup('g')).rejects.toMatchObject(refused);
    await expect(storage.deleteEpisode(episode.uuid)).rejects.toMatchObject(refused);
    await expect(storage.purgeEpisodes('g', {}, { limit: 10 } as never)).rejects.toMatchObject(
      refused,
    );
    expect(await storage.getEpisode(episode.uuid)).toMatchObject({ uuid: episode.uuid });

    fs.rmSync(persistPath + SIDECAR_SUFFIX + '-wal');
    await expect(storage.exportGraph()).resolves.toMatchObject({
      episodes: [{ uuid: episode.uuid }],
    });
    await storage.close();
  });
});
