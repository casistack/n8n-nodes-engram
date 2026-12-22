import * as fs from 'node:fs';
import { join } from 'node:path';
import type { IExecuteFunctions } from 'n8n-workflow';
import { admitDeferredStore } from '../../src/deferred/DeferredAdmission';
import {
  activationRoute,
  admitDeferredCapture,
  runDeferredWorker,
} from '../../src/deferred/DeferredCapture';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import { DEFERRED_SIDECAR_SUFFIX } from '../../src/storage/DeferredSidecarGuard';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../helpers/autonomousPersonalCaptureBackend';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../helpers/deferredFixtures';

const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;

function installProvider() {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
    const prompt = JSON.parse(body.messages[1]!.content) as { units: Array<{ unitId: string }> };
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                version: 1,
                units: prompt.units.map(({ unitId }) => ({
                  unitId,
                  category: 'preference',
                  risk: 'ordinary',
                  usefulness: 'personal_memory',
                  downgrade: [],
                })),
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
}

describeWithPython('deferred capture runtime (admission -> queued ACK -> explicit worker)', () => {
  let root: string;
  let file: string;
  let store: GraphologyStorage;
  let seed: AutonomousPersonalCaptureSeed;

  beforeEach(async () => {
    root = tempRoot('engram-deferred-capture-');
    file = join(root, 'store.json');
    store = new GraphologyStorage(file);
    await store.initialize();
    seed = await seedAutonomousPersonalCaptureSubject(store);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const contextFor = (
    role: 'capture' | 'worker',
    options: { turn?: string; mode?: string; python?: string } = {},
  ): IExecuteFunctions => {
    const ctx = nativeAutonomousPersonalCaptureContext(seed, {
      executionId: `execution:${role}`,
      workflowId: 'workflow:deferred',
      instanceId: 'instance:deferred',
      deadlineMs: 30_000,
      content: 'I prefer concise explanations.',
      extraParameters: {
        automaticMemoryProfile: 'explicit',
        automaticIntent: 'enabled',
        ...(options.turn ? { automaticTurn: options.turn } : {}),
      },
    });
    const node = ctx.getNode();
    Object.assign(ctx, {
      getNode: () => ({
        ...node,
        parameters: {
          ...node.parameters,
          operation: 'captureHuman',
          automaticDeferredMode: options.mode ?? (role === 'worker' ? 'worker' : 'deferred'),
          deferredPythonPath: options.python ?? TEST_PYTHON,
        },
      }),
    });
    return ctx;
  };

  const admit = () =>
    admitDeferredStore({
      config: { mode: 'deferred', pythonPath: TEST_PYTHON! },
      backend: 'embedded',
      persistPath: file,
    });

  it('acknowledges a queued source only after the journal confirmed it; the worker commits it once', async () => {
    const provider = installProvider();
    const before = await store.exportGraph();
    expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
    expect(activationRoute(contextFor('capture'), file)).toBe('deferred');
    expect(activationRoute(contextFor('worker'), file)).toBe('worker');

    const admitted = (await admit())!;
    const ack = await admitDeferredCapture(contextFor('capture'), store, admitted);
    expect(ack).toMatchObject({ status: 'queued', should_process: false, replay: false });
    expect(typeof ack.admittedAt).toBe('string');
    // Queued is not accepted: no provider call, no graph effect at admission.
    expect(provider).not.toHaveBeenCalled();
    const afterAdmission = await store.exportGraph();
    expect(afterAdmission.episodes).toEqual(before.episodes);
    expect(afterAdmission.edges).toEqual(before.edges);
    expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(true);

    // Replay of the same turn is a replay, not a second source.
    const replay = await admitDeferredCapture(contextFor('capture'), store, (await admit())!);
    expect(replay).toMatchObject({ status: 'queued', replay: true, admittedAt: null });

    const job = await runDeferredWorker(contextFor('worker'), store, (await admit())!);
    expect(job).toMatchObject({ jobStatus: 'committed' });
    expect(provider).toHaveBeenCalledTimes(1);
    const committed = await store.exportGraph();
    const source = committed.episodes.find(
      (episode) => episode.uuid === (job as { sourceId: string }).sourceId,
    );
    expect(source).toMatchObject({ content: 'I prefer concise explanations.', role: 'human' });

    // Nothing left to claim; no second provider call, no new graph effect.
    const idle = await runDeferredWorker(contextFor('worker'), store, (await admit())!);
    expect(idle).toMatchObject({ jobStatus: 'no_claim' });
    expect(provider).toHaveBeenCalledTimes(1);
    expect((await store.exportGraph()).episodes).toEqual(committed.episodes);
  }, 60_000);

  it('refuses unsupported configurations before any journal process or acknowledgement', async () => {
    await expect(
      admitDeferredStore({
        config: { mode: 'deferred', pythonPath: TEST_PYTHON! },
        backend: 'neo4j',
        persistPath: undefined,
      }),
    ).rejects.toMatchObject({ reasons: expect.arrayContaining(['backend_unsupported']) });
    await expect(
      admitDeferredStore({
        config: { mode: 'deferred', pythonPath: 'python3' },
        backend: 'embedded',
        persistPath: file,
      }),
    ).rejects.toMatchObject({ reasons: ['python_path_invalid'] });
    await expect(
      admitDeferredStore({ config: undefined, backend: 'embedded', persistPath: file }),
    ).resolves.toBeNull();
    expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
  });

  it('refuses the existing capture path on an activated store and leaves unactivated stores untouched', async () => {
    expect(activationRoute(contextFor('capture', { mode: 'disabled' }), file)).toBe('legacy');
    await admitDeferredCapture(contextFor('capture'), store, (await admit())!);
    expect(() => activationRoute(contextFor('capture', { mode: 'disabled' }), file)).toThrow(
      /store has deferred memory data/,
    );
  }, 60_000);

  it('invalidates the positive preflight when a journal step fails', async () => {
    const admitted = (await admit())!;
    const invalidate = jest.spyOn(admitted.gate, 'invalidate');
    // A different actor has no active binding: refused under the graph lock before any journal write.
    const ctx = contextFor('capture');
    const original = ctx.getNodeParameter.bind(ctx);
    Object.assign(ctx, {
      getNodeParameter: (name: string, index: number, fallback: unknown) =>
        name === 'automaticActor' ? 'actor:unbound' : original(name, index, fallback as never),
    });
    await expect(admitDeferredCapture(ctx, store, admitted)).rejects.toThrow();
    expect(invalidate).toHaveBeenCalled();
    expect(fs.existsSync(file + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
  }, 60_000);

  // R66: the positive preflight cache only skips the subprocess capability probe. A journal whose format or journal
  // mode changed after the cache was warmed is still refused by the journal itself on the next operation, with no
  // queued acknowledgement and no new source, and the gate is invalidated.
  it('a warm preflight cache never replaces the journal format and WAL checks at run time', async () => {
    installProvider();
    const first = (await admit())!;
    await admitDeferredCapture(contextFor('capture', { turn: 'turn-1' }), store, first);
    const journal = file + DEFERRED_SIDECAR_SUFFIX;
    const sql = (statement: string, read = false) => {
      const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
      const result = spawnSync(
        TEST_PYTHON!,
        [
          '-I',
          '-c',
          'import sqlite3,sys;d=sqlite3.connect(sys.argv[1],isolation_level=None);' +
            'r=d.execute(sys.argv[2]).fetchone();print(r[0] if r else "");d.close()',
          journal,
          statement,
        ],
        { encoding: 'utf8' },
      );
      if (result.status !== 0) throw new Error(result.stderr);
      return read ? result.stdout.trim() : undefined;
    };
    const sources = () => sql('SELECT count(*) FROM source', true);
    const before = sources();
    for (const [tamper, undo] of [
      ['PRAGMA user_version=6', 'PRAGMA user_version=5'],
      ['PRAGMA journal_mode=DELETE', 'PRAGMA journal_mode=WAL'],
    ] as const) {
      sql(tamper);
      // The gate answers from its warm cache and admits; the journal step itself must refuse.
      const admitted = await admit();
      const invalidate = jest.spyOn(admitted!.gate, 'invalidate');
      await expect(
        admitDeferredCapture(contextFor('capture', { turn: `turn-${tamper}` }), store, admitted!),
      ).rejects.toThrow();
      expect(invalidate).toHaveBeenCalled();
      sql(undo);
      expect(sources()).toBe(before);
    }
    // Restored journal: admission works again.
    await expect(
      admitDeferredCapture(contextFor('capture', { turn: 'turn-2' }), store, (await admit())!),
    ).resolves.toMatchObject({ status: 'queued' });
  }, 90_000);
});
