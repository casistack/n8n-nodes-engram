/**
 * R126 permanent regressions: the deferred journal claim lease must cover the graph lease for every
 * UI-supported invocation deadline (100..120000 ms). Before R126 the journal lease was a fixed 90000 ms,
 * so a commit permitted by the graph deadline (D > 90000, or D = 90000 with claim/commit skew) was refused
 * by the journal fence and the turn could only exhaust.
 *
 * Actual admission, worker, shipped worker-command.py / format-5 journal and embedded graph; mocked
 * provider and a synthetic store only. Only the wall clock (Date) is virtual; monotonic deadlines,
 * request budgets and test timeouts are unchanged.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { IExecuteFunctions } from 'n8n-workflow';
import { admitDeferredStore } from '../../../src/deferred/DeferredAdmission';
import {
  admitDeferredCapture,
  deferredClaimLeaseMs,
  runDeferredWorker,
} from '../../../src/deferred/DeferredCapture';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import { DEFERRED_SIDECAR_SUFFIX } from '../../../src/storage/DeferredSidecarGuard';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../../helpers/autonomousPersonalCaptureBackend';
import { installProvider } from '../../helpers/autonomousPersonalResumeContract';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../../helpers/deferredFixtures';

const PYDIR = join(__dirname, '../../../src/deferred/python');
const WORKER_COMMAND = join(PYDIR, 'worker-command.py');
const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;
const FIRST = 'I prefer concise explanations.';

type Job = {
  authority: Record<string, unknown>;
  policy: string;
  settings: Record<string, unknown>;
};
type Ticket = { stream: string; event: string; sequence: number; token: number; expires: number };
type Lease = { state: string; token: number | null; expires: number | null; lastMs: number };

/** Read-only view of the single admitted job (authority/policy/settings) and its lease row. */
function inspect(file: string): Job & Lease {
  const script = `
import sys,json,sqlite3
d=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
r=d.execute("SELECT s.authority,q.policy,q.wire,j.state,l.token,l.expires FROM source s JOIN request q USING(stream,seq) JOIN job j USING(stream,seq) LEFT JOIN worker_lease l USING(stream,seq) ORDER BY s.seq LIMIT 1").fetchone()
last=d.execute('SELECT last_ms FROM worker_clock WHERE id=1').fetchone()[0]
d.close()
print(json.dumps({'authority':json.loads(r[0]),'policy':r[1],'settings':json.loads(r[2])['request']['settings'],'state':r[3],'token':r[4],'expires':r[5],'lastMs':last}))`;
  const r = spawnSync(TEST_PYTHON!, ['-I', '-B', '-c', script, file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Job & Lease;
}

/** One call of the SHIPPED worker-command.py with an exact caller-built request. */
type CommandResult = { ok: boolean; result?: (Ticket & { valid?: boolean }) | null };
function command(request: Record<string, unknown>): CommandResult {
  const r = spawnSync(TEST_PYTHON!, ['-B', WORKER_COMMAND], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  return JSON.parse(r.stdout) as CommandResult;
}

describeWithPython('R126 deferred journal claim lease covers the graph lease', () => {
  let root: string;
  let file: string;
  let store: GraphologyStorage;
  let seed: AutonomousPersonalCaptureSeed;
  let executions = 0;

  beforeEach(async () => {
    root = tempRoot('engram-r126-lease-');
    file = join(root, 'store.json');
    store = new GraphologyStorage(file);
    await store.initialize();
    seed = await seedAutonomousPersonalCaptureSubject(store);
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
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ctx = (role: 'capture' | 'worker', deadlineMs: number): IExecuteFunctions => {
    executions += 1;
    const c = nativeAutonomousPersonalCaptureContext(seed, {
      executionId: `execution:${role}:${executions}`,
      workflowId: 'workflow:deferred',
      instanceId: 'instance:deferred',
      deadlineMs,
      content: FIRST,
      extraParameters: {
        automaticMemoryProfile: 'explicit',
        automaticIntent: 'enabled',
        automaticTurn: role === 'capture' ? 'turn-1' : 'worker-turn',
      },
    });
    const node = c.getNode();
    Object.assign(c, {
      getNode: () => ({
        ...node,
        parameters: {
          ...node.parameters,
          operation: 'captureHuman',
          automaticDeferredMode: role === 'worker' ? 'worker' : 'deferred',
          deferredPythonPath: TEST_PYTHON,
        },
      }),
    });
    return c;
  };
  const admitted = async () =>
    (await admitDeferredStore({
      config: { mode: 'deferred', pythonPath: TEST_PYTHON! },
      backend: 'embedded',
      persistPath: file,
    }))!;
  const sidecar = () => file + DEFERRED_SIDECAR_SUFFIX;
  const admit = async (deadlineMs: number) =>
    admitDeferredCapture(ctx('capture', deadlineMs), store, await admitted());
  const work = async (deadlineMs: number) =>
    runDeferredWorker(ctx('worker', deadlineMs), store, await admitted());

  /**
   * Provider that observes the journal lease while the worker holds the claim, then moves the WALL clock
   * forward by `skewMs` (graph-permitted: the monotonic deadline is untouched) before answering.
   */
  const skewedProvider = (skewMs: number) => {
    const http = installProvider('ok');
    const inner = http.spy.getMockImplementation()!;
    const seen: Array<{ at: number; lease: Lease }> = [];
    http.spy.mockImplementation(async (input, init) => {
      if (seen.length === 0) seen.push({ at: Date.now(), lease: inspect(sidecar()) });
      jest.setSystemTime(Date.now() + skewMs);
      return inner(input, init);
    });
    return { http, seen };
  };

  describe('TS derivation from the validated, policy-hashed descriptor', () => {
    it.each([
      [100, 90_000],
      [30_000, 90_000], // default path unchanged
      [60_000, 90_000],
      [60_001, 90_001],
      [90_000, 120_000],
      [120_000, 150_000],
    ])('D=%i -> lease %i', async (deadline, lease) => {
      await admit(30_000);
      const { settings } = inspect(sidecar());
      expect(deferredClaimLeaseMs({ ...settings, invocationDeadlineMs: deadline })).toBe(lease);
    });
    it.each([99, 120_001, 90_000.5, '90000', null])(
      'refuses an unsupported descriptor deadline %p',
      async (deadline) => {
        await admit(30_000);
        const { settings } = inspect(sidecar());
        expect(() =>
          deferredClaimLeaseMs({ ...settings, invocationDeadlineMs: deadline }),
        ).toThrow();
      },
    );
  });

  describe('real worker end to end (fails on r91 for D >= 90000)', () => {
    it.each([
      [90_000, 120_000],
      [120_000, 150_000],
    ])(
      'D=%i: a commit 95 s (wall) after claim stays inside the journal fence (lease %i)',
      async (deadline, lease) => {
        await admit(deadline);
        const before = Date.now();
        const { http, seen } = skewedProvider(95_000);
        const result = await work(deadline);
        expect(result).toMatchObject({ jobStatus: 'committed', durable: true, generation: 1 });
        expect(http.calls).toBe(1);
        const [{ at, lease: held }] = seen;
        expect(held).toMatchObject({ state: 'leased', token: 1 });
        expect(held.expires! - before).toBeGreaterThanOrEqual(lease);
        expect(held.expires! - at).toBeLessThanOrEqual(lease);
        expect(inspect(sidecar())).toMatchObject({ state: 'committed', token: 1 });
      },
    );

    it('default D=30000 keeps the historical 90000 ms journal lease', async () => {
      await admit(30_000);
      const before = Date.now();
      const { seen } = skewedProvider(0);
      expect(await work(30_000)).toMatchObject({ jobStatus: 'committed', durable: true });
      const [{ at, lease }] = seen;
      expect(lease.expires! - before).toBeGreaterThanOrEqual(90_000);
      expect(lease.expires! - at).toBeLessThanOrEqual(90_000);
    });
  });

  describe('shipped worker-command.py claim boundary (virtual backend clock)', () => {
    const base = (job: Job, now: number, extra: Record<string, unknown> = {}) => ({
      operation: 'claim',
      filename: sidecar(),
      authority: job.authority,
      ticket: null,
      now,
      policy: job.policy,
      ...extra,
    });
    const assertAt = (job: Job, ticket: Ticket, now: number) => {
      const row = command({
        operation: 'assert',
        filename: sidecar(),
        authority: job.authority,
        ticket: {
          stream: ticket.stream,
          event: ticket.event,
          sequence: ticket.sequence,
          token: ticket.token,
        },
        now,
        policy: job.policy,
      });
      return row.ok && row.result?.valid === true;
    };

    it('absent leaseMs (old caller) => 90000; fence stale exactly at claim+90000', async () => {
      await admit(30_000);
      const job = inspect(sidecar());
      const t = job.lastMs + 1_000;
      const r = command(base(job, t));
      expect(r.ok).toBe(true);
      expect(r.result!.expires).toBe(t + 90_000);
      expect(assertAt(job, r.result!, t + 89_999)).toBe(true);
      expect(assertAt(job, r.result!, t + 90_000)).toBe(false);
    });

    it('leaseMs 120000: commit fence valid between old 90000 and new 120000 bound, then takeover', async () => {
      await admit(90_000);
      const job = inspect(sidecar());
      const t = job.lastMs + 1_000;
      const r = command(base(job, t, { leaseMs: 120_000 }));
      expect(r.ok).toBe(true);
      expect(r.result!.expires).toBe(t + 120_000);
      expect(assertAt(job, r.result!, t + 90_000)).toBe(true); // stale on r91
      expect(assertAt(job, r.result!, t + 119_999)).toBe(true);
      // Live lease: no takeover before expiry.
      expect(command(base(job, t + 119_999, { leaseMs: 120_000 }))).toMatchObject({
        ok: true,
        result: null,
      });
      // Expired: takeover with a new fence token; the obsolete holder is refused.
      const next = command(base(job, t + 120_000, { leaseMs: 120_000 }));
      expect(next).toMatchObject({ ok: true, result: { token: r.result!.token + 1 } });
      expect(assertAt(job, r.result!, t + 120_001)).toBe(false);
      expect(assertAt(job, next.result!, t + 120_001)).toBe(true);
    });

    it.each([89_999, 180_001, 120_000.5, '120000', true, null, -1])(
      'invalid leaseMs %p fails closed without leasing',
      async (leaseMs) => {
        await admit(30_000);
        const job = inspect(sidecar());
        expect(command(base(job, job.lastMs + 1_000, { leaseMs }))).toEqual({ ok: false });
        expect(inspect(sidecar())).toMatchObject({ state: 'queued', token: null, expires: null });
      },
    );

    it('bounds 90000 and 180000 are accepted', async () => {
      await admit(30_000);
      const job = inspect(sidecar());
      const t = job.lastMs + 1_000;
      expect(command(base(job, t, { leaseMs: 180_000 })).result!.expires).toBe(t + 180_000);
      const t2 = t + 180_000;
      expect(command(base(job, t2, { leaseMs: 90_000 })).result!.expires).toBe(t2 + 90_000);
    });

    it.each([
      ['unknown field', { extra: 1 }],
      ['non-null ticket', { ticket: { token: 1 } }],
      ['policy tamper', { policy: '0'.repeat(64) }],
    ])('claim refuses %s', async (_name, extra) => {
      await admit(30_000);
      const job = inspect(sidecar());
      expect(command(base(job, job.lastMs + 1_000, { leaseMs: 120_000, ...extra }))).toEqual({
        ok: false,
      });
      expect(inspect(sidecar())).toMatchObject({ state: 'queued', token: null });
    });

    it('claim refuses a backend clock regression', async () => {
      await admit(30_000);
      const job = inspect(sidecar());
      expect(command(base(job, job.lastMs - 1, { leaseMs: 120_000 }))).toEqual({ ok: false });
      expect(inspect(sidecar())).toMatchObject({ state: 'queued', token: null });
    });
  });
});
