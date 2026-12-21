import * as fs from 'node:fs';
import { join } from 'node:path';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import { seedAutonomousPersonalCaptureSubject } from '../helpers/autonomousPersonalCaptureBackend';
import {
  defineResumeContract,
  embeddedParentConfig,
  type ResumeHarness,
} from '../helpers/autonomousPersonalResumeContract';
import { tempRoot } from '../helpers/deferredFixtures';

// Embedded backend clock = Date; time is moved with the fake system clock only (real timers kept).
let harness: (ResumeHarness & { persistPath: string }) | undefined;
let root: string;

beforeEach(async () => {
  root = tempRoot('engram-r85-resume-');
  const workflowId = 'wf-r85';
  const persistPath = join(root, `${workflowId}-engram.json`);
  const store = new GraphologyStorage(persistPath);
  await store.initialize();
  const seed = await seedAutonomousPersonalCaptureSubject(store);
  jest.useFakeTimers({
    advanceTimers: true,
    doNotFake: [
      'nextTick',
      'setImmediate',
      'setTimeout',
      'setInterval',
      'clearTimeout',
      'clearInterval',
      'queueMicrotask',
      'performance',
      'hrtime',
    ],
  });
  harness = {
    store,
    seed,
    workflowId,
    persistPath,
    advancePast: async (epochMs: number) => {
      jest.setSystemTime(Math.max(Date.now(), epochMs) + 1_000);
    },
  };
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await (harness?.store as GraphologyStorage | undefined)?.close();
  fs.rmSync(root, { recursive: true, force: true });
  harness = undefined;
});

defineResumeContract('embedded', () => harness!, {
  parentConfig: (h, op, turn) => embeddedParentConfig(h as never, op, turn),
});

describe('R85 forged generation annotations (embedded)', () => {
  it('a committed op re-tagged generation 2 / lease_expired without verified resume history stays unsupported for recall', async () => {
    const { installProvider, workerAttempt, opsFor, recallClaimsFor } =
      await import('../helpers/autonomousPersonalResumeContract');
    const h = harness!;
    installProvider('ok');
    await workerAttempt(h, 'r85-forged', 'exec:F1', null);
    const [op] = await opsFor(h, 'r85-forged');
    expect(op).toMatchObject({ state: 'committed', generation: 1 });
    expect(
      (await recallClaimsFor(h, op!)).every(({ result }) => result.status === 'structural'),
    ).toBe(true);
    await (h.store as GraphologyStorage).close();
    const raw = JSON.parse(fs.readFileSync(h.persistPath, 'utf8')) as {
      automatic_operations_v1: { operations: Array<Record<string, unknown>> };
    };
    const stored = raw.automatic_operations_v1.operations.find(
      (o) => o.operationId === op!.operationId,
    )!;
    Object.assign(stored, { generation: 2, lastResumeCause: 'lease_expired' });
    fs.writeFileSync(h.persistPath, JSON.stringify(raw));
    // Fail closed: the forged store is refused by load-time record integrity.
    const reopened = new GraphologyStorage(h.persistPath);
    await expect(reopened.initialize()).rejects.toThrow(/record integrity/u);
    harness = { ...h, store: new GraphologyStorage(join(root, 'unused-engram.json')) };
    await harness.store.initialize();
  });

  it('a legitimately resumed committed op survives a restart: load-time integrity and graph-only recall', async () => {
    const { installProvider, workerAttempt, opsFor, recallClaimsFor, grantFor } =
      await import('../helpers/autonomousPersonalResumeContract');
    const h = harness!;
    const provider = installProvider('503');
    await workerAttempt(h, 'r85-restart', 'exec:R1', null);
    const [leased] = await opsFor(h, 'r85-restart');
    await h.advancePast(Date.parse(leased!.lease!.expiresAt));
    provider.set('ok');
    await workerAttempt(h, 'r85-restart', 'exec:R2', grantFor(leased!));
    await (h.store as GraphologyStorage).close();
    const reopened = new GraphologyStorage(h.persistPath);
    await reopened.initialize();
    harness = { ...h, store: reopened };
    const [op] = await opsFor(harness, 'r85-restart');
    expect(op).toMatchObject({
      state: 'committed',
      generation: 2,
      lastResumeCause: 'lease_expired',
    });
    const recalled = await recallClaimsFor(harness, op!);
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled.every(({ result }) => result.status === 'structural')).toBe(true);
  });
});
