/**
 * R85 permanent regressions for deferred-worker recovery (R1-R8, R10-R12, R14 + negative cases).
 * Actual admission, worker, shipped format-5 journal and both graph paths; mocked provider and a
 * synthetic store only. The embedded backend clock is moved with the fake system clock; real timers,
 * deadlines and request budgets are unchanged.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { IExecuteFunctions } from 'n8n-workflow';
import { admitDeferredStore } from '../../../src/deferred/DeferredAdmission';
import {
  admitDeferredCapture,
  DEFERRED_WORKER_BACKOFF_MS,
  runDeferredWorker,
} from '../../../src/deferred/DeferredCapture';
import {
  exportDeferredStore,
  quarantineDeferredStore,
  restoreDeferredStore,
  verifyDeferredExport,
  verifyDeferredPython,
} from '../../../src/deferred';
import { runTool } from '../../../src/deferred/DeferredPython';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import { DEFERRED_SIDECAR_SUFFIX } from '../../../src/storage/DeferredSidecarGuard';
import { completeNativeAutonomousPersonalCaptureV4 } from '../../../src/storage/AutonomousPersonalNativeCompletionV4';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../../helpers/autonomousPersonalCaptureBackend';
import {
  installProvider,
  recallClaimsFor,
  type V4Op,
} from '../../helpers/autonomousPersonalResumeContract';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../../helpers/deferredFixtures';

const PYDIR = join(__dirname, '../../../src/deferred/python');
const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;
const FIRST = 'I prefer concise explanations.';
const SECOND = 'I live in Lisbon.';

type JobRow = {
  seq: number;
  event: string;
  state: string;
  token: number | null;
  expires: number | null;
  receipt: boolean;
};
type PyResult = {
  ok: boolean;
  error?: string;
  format: number;
  jobs: JobRow[];
  result?: unknown;
  rows?: string;
};

/**
 * Read-only dump, or one direct call of the shipped JournalV5 method (`release`, `exhaust`) with a
 * ticket for `event` whose token is offset by `tokenOffset` (negative => stale holder).
 */
function journal(
  file: string,
  action: 'dump' | 'release' | 'exhaust' | 'cancel' | 'prepare',
  event = '',
  tokenOffset = 0,
  notBeforeOffset = 60_000,
): PyResult {
  const script = `
import sys,json,sqlite3
sys.path.insert(0,${JSON.stringify(PYDIR)})
f,act,ev,off,nb=sys.argv[1],sys.argv[2],sys.argv[3],int(sys.argv[4]),int(sys.argv[5])
def dump():
    d=sqlite3.connect('file:'+f+'?mode=ro',uri=True)
    ver=d.execute('PRAGMA user_version').fetchone()[0]
    rows=[dict(seq=r[0],event=r[1],state=r[2],token=r[3],expires=r[4],receipt=bool(r[5])) for r in d.execute("SELECT s.seq,s.event,j.state,l.token,l.expires,l.receipt IS NOT NULL FROM source s JOIN job j USING(stream,seq) LEFT JOIN worker_lease l USING(stream,seq) ORDER BY s.seq")]
    raw=json.dumps([list(r) for r in d.execute("SELECT * FROM job ORDER BY stream,seq")]+[list(r) for r in d.execute("SELECT * FROM worker_lease ORDER BY stream,seq")])
    d.close();return ver,rows,raw
out={'ok':True}
if act!='dump':
    from deferred_journal_v5 import JournalV5
    d=sqlite3.connect('file:'+f+'?mode=ro',uri=True)
    store=d.execute('SELECT store FROM owner').fetchone()[0];last=d.execute('SELECT last_ms FROM worker_clock').fetchone()[0]
    row=d.execute('SELECT s.stream,s.seq,s.authority,q.policy,l.token FROM source s JOIN request q USING(stream,seq) LEFT JOIN worker_lease l USING(stream,seq) WHERE s.event=?',(ev,)).fetchone();d.close()
    j=JournalV5(f,store)
    ticket={'stream':row[0],'event':ev,'sequence':row[1],'token':(row[4] or 0)+off}
    try:
        if act=='release': out['result']=j.release_until(ticket,json.loads(row[2]),last+1,row[3],last+nb)
        elif act=='exhaust': out['result']=j.fail_exhausted(ticket,json.loads(row[2]),last+1,row[3])
        elif act=='cancel': out['result']=j.cancel(json.loads(row[2]),ev,last+1)
        elif act=='prepare': out['result']=j.prepare(ticket,json.loads(row[2]),last+1,row[3],'{"partial":true}')
    except Exception as e:
        out={'ok':False,'error':str(e)}
    finally:
        j.close()
ver,rows,raw=dump();out['format']=ver;out['jobs']=rows;out['rows']=raw
print(json.dumps(out))`;
  const r = spawnSync(
    TEST_PYTHON!,
    ['-I', '-B', '-c', script, file, action, event, String(tokenOffset), String(notBeforeOffset)],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as PyResult;
}

describeWithPython('R85 deferred worker recovery (format-5 journal, embedded graph)', () => {
  let root: string;
  let file: string;
  let store: GraphologyStorage;
  let seed: AutonomousPersonalCaptureSeed;
  let executions = 0;

  beforeEach(async () => {
    root = tempRoot('engram-r85-worker-');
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

  const ctx = (
    role: 'capture' | 'worker',
    turn: string,
    content = FIRST,
    extra: Record<string, unknown> = {},
    s = seed,
  ): IExecuteFunctions => {
    executions += 1;
    const c = nativeAutonomousPersonalCaptureContext(s, {
      executionId: `execution:${role}:${executions}`, // every worker run is a distinct n8n execution
      workflowId: 'workflow:deferred',
      instanceId: 'instance:deferred',
      deadlineMs: 30_000,
      content,
      extraParameters: {
        automaticMemoryProfile: 'explicit',
        automaticIntent: 'enabled',
        automaticTurn: turn,
        ...extra,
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
  const admit = async (turn: string, content = FIRST) =>
    admitDeferredCapture(ctx('capture', turn, content), store, await admitted());
  const work = async (extra: Record<string, unknown> = {}) =>
    runDeferredWorker(ctx('worker', 'worker-turn', FIRST, extra), store, await admitted());
  const ops = async (turn?: string) =>
    (
      ((await store.exportGraph()).automatic_operations_v1?.operations ?? []) as unknown as V4Op[]
    ).filter((o) => o.version === 4 && (!turn || o.identity.turn === turn));
  const humanSources = async () =>
    (await store.exportGraph()).episodes.filter((e) => e.role === 'human');
  const sidecar = () => file + DEFERRED_SIDECAR_SUFFIX;
  const jump = (epochMs: number) => jest.setSystemTime(Math.max(Date.now(), epochMs) + 1_000);
  const minutes = (n: number) => jest.setSystemTime(Date.now() + n * 60_000);

  it('R1+R2: retryable outage keeps the op leased with a bounded fenced backoff, then resumes the SAME op/source and commits', async () => {
    const http = installProvider('503');
    await admit('turn-1');
    const t0 = Date.now();
    const first = await work();
    expect(first).toMatchObject({
      jobStatus: 'retry_scheduled',
      durable: false,
      generation: 1,
      reason: 'provider_unavailable',
    });
    expect(http.calls).toBe(2);
    const [leased] = await ops('turn-1');
    expect(leased).toMatchObject({ state: 'leased', generation: 1 });
    expect(leased!.terminalReceipt).toBeUndefined();
    const j1 = journal(sidecar(), 'dump');
    expect(j1.format).toBe(5);
    expect(j1.jobs[0]).toMatchObject({ state: 'leased', receipt: false });
    const notBefore = (first as { notBefore: number }).notBefore;
    expect(j1.jobs[0]!.expires).toBe(notBefore);
    expect(notBefore).toBeGreaterThanOrEqual(Date.parse(leased!.lease!.expiresAt));
    expect(notBefore).toBeGreaterThanOrEqual(t0 + DEFERRED_WORKER_BACKOFF_MS[0]);
    expect(notBefore).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    expect(await humanSources()).toHaveLength(1);

    // Backoff honoured: nothing claimable before not_before, no provider call.
    expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    expect(http.calls).toBe(2);

    http.set('ok');
    jump(notBefore);
    const second = await work();
    expect(second).toMatchObject({
      jobStatus: 'committed',
      durable: true,
      generation: 2,
      operationId: leased!.operationId,
      sourceId: leased!.identity.sourceId,
      receiptKind: 'human_autonomous_capture_committed',
      acceptedCoverage: 'all',
      disposition: 'accepted',
    });
    expect(http.calls).toBe(3);
    const [committed] = await ops('turn-1');
    expect(committed).toMatchObject({
      state: 'committed',
      generation: 2,
      retryCount: 0,
      lastResumeCause: 'lease_expired',
      createdAt: leased!.createdAt,
      beginCallHash: leased!.beginCallHash,
    });
    expect(JSON.stringify(committed!.identity)).toBe(JSON.stringify(leased!.identity));
    const sources = await humanSources();
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ uuid: leased!.identity.sourceId, content: FIRST });
    expect(journal(sidecar(), 'dump').jobs[0]).toMatchObject({ state: 'committed', receipt: true });
    const recalled = await recallClaimsFor(
      { store, seed, workflowId: 'workflow:deferred', advancePast: async () => undefined },
      committed!,
    );
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled.every(({ result }) => result.status === 'structural')).toBe(true);
    // Replay: nothing left, no extra extraction.
    expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    expect(http.calls).toBe(3);
  }, 120_000);

  it('R3: a persistent outage makes exactly 4 attempts / 8 HTTP calls and ends in the unchanged source-only terminal', async () => {
    const http = installProvider('503');
    await admit('turn-1');
    for (const generation of [1, 2, 3]) {
      const r = await work();
      expect(r).toMatchObject({ jobStatus: 'retry_scheduled', generation });
      jump((r as { notBefore: number }).notBefore);
    }
    const last = await work();
    expect(last).toMatchObject({
      jobStatus: 'committed',
      durable: true,
      generation: 4,
      receiptKind: 'human_autonomous_source_deferred_committed',
      acceptedCoverage: 'none',
      disposition: 'retry_exhausted_source_only',
    });
    expect(http.calls).toBe(8);
    minutes(30);
    expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    expect(http.calls).toBe(8);
    expect(await humanSources()).toHaveLength(1);
  }, 180_000);

  it('R4: a crash after begin (before the provider) is resumed after expiry; the successor commits afterwards in order', async () => {
    const http = installProvider('ok');
    await admit('turn-1');
    await admit('turn-2', SECOND);
    const crash = jest
      .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
      .mockRejectedValueOnce(new Error('synthetic crash'));
    expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
    crash.mockRestore();
    expect(http.calls).toBe(0);
    expect(await ops('turn-1')).toMatchObject([{ state: 'leased', generation: 1 }]);
    expect(journal(sidecar(), 'dump').jobs.map((j) => j.state)).toEqual(['leased', 'queued']);
    minutes(30);
    expect(await work()).toMatchObject({
      jobStatus: 'committed',
      generation: 2,
      disposition: 'accepted',
    });
    expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 });
    expect(http.calls).toBe(2);
    expect(journal(sidecar(), 'dump').jobs.map((j) => j.state)).toEqual(['committed', 'committed']);
    const all = await ops();
    expect(all.map((o) => [o.identity.turn, o.state])).toEqual([
      ['turn-1', 'committed'],
      ['turn-2', 'committed'],
    ]);
    expect(Date.parse(all[0]!.terminalReceipt!.terminalAt)).toBeLessThan(
      Date.parse(all[1]!.terminalReceipt!.terminalAt),
    );
    expect(await humanSources()).toHaveLength(2);
  }, 120_000);

  it('R5: permanent provider outcomes keep the unchanged first-attempt terminal', async () => {
    const http = installProvider('401');
    await admit('turn-1');
    expect(await work()).toMatchObject({
      jobStatus: 'committed',
      generation: 1,
      disposition: 'source_only',
      receiptKind: 'human_autonomous_source_deferred_committed',
    });
    expect((await ops('turn-1'))[0]!.terminalReceipt!.selection).toMatchObject({
      reason: 'provider_auth',
    });
    expect(http.calls).toBe(1);
    http.set('garbage');
    await admit('turn-2', SECOND);
    expect(await work()).toMatchObject({
      jobStatus: 'committed',
      generation: 1,
      disposition: 'source_only',
    });
    expect((await ops('turn-2'))[0]!.terminalReceipt!.selection).toMatchObject({
      reason: 'provider_invalid_response',
    });
    expect(http.calls).toBe(2);
  }, 120_000);

  it('R6: binding revocation or a policy change during backoff refuses before any provider call', async () => {
    const http = installProvider('503');
    await admit('turn-1');
    const r = await work();
    jump((r as { notBefore: number }).notBefore);
    http.set('ok');
    const before = JSON.stringify(await ops('turn-1'));
    await expect(work({ extractionRequestLimit: 1 })).rejects.toThrow(); // policy changed
    await store.automaticBindingCommand!({
      action: 'revoke',
      namespace: seed.binding.namespace,
      bindingId: seed.binding.bindingId,
      expectedRevision: seed.binding.revision,
      authorizedBy: 'synthetic-reviewer',
      reason: 'Synthetic revocation during backoff',
    } as never);
    await expect(work()).rejects.toThrow();
    expect(http.calls).toBe(2);
    expect(JSON.stringify(await ops('turn-1'))).toBe(before);
  }, 120_000);

  it('R7+R8: release_until refuses a stale fence and committed/cancelled jobs, leaving rows byte-equal', async () => {
    const http = installProvider('503');
    await admit('turn-1');
    await work(); // turn-1 leased in backoff (token bumped, no holder)
    const before = journal(sidecar(), 'dump');
    const stale = journal(sidecar(), 'release', 'turn-1', -1);
    expect(stale).toMatchObject({ ok: false, error: 'stale worker fence' });
    expect(stale.rows).toBe(before.rows);
    // No protocol participant holds the bumped token: claim issues nothing during the backoff.
    // (A ticket fabricated from raw journal contents is outside the protocol: it needs file write access.)
    expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    expect(journal(sidecar(), 'dump').rows).toBe(before.rows);
    http.set('ok');
    jump(before.jobs[0]!.expires!);
    expect(await work()).toMatchObject({ jobStatus: 'committed' });
    const committed = journal(sidecar(), 'dump');
    for (const action of ['release', 'exhaust'] as const) {
      const refused = journal(sidecar(), action, 'turn-1', 0);
      expect(refused.ok).toBe(false);
      expect(refused.rows).toBe(committed.rows);
    }
    await admit('turn-2', SECOND);
    expect(journal(sidecar(), 'cancel', 'turn-2')).toMatchObject({ ok: true });
    const cancelled = journal(sidecar(), 'dump');
    const refused = journal(sidecar(), 'release', 'turn-2', 0);
    expect(refused.ok).toBe(false);
    expect(refused.rows).toBe(cancelled.rows);
  }, 120_000);

  it('R10: a verified cancelled V4 op closes its job, never revives it, and unblocks the successor', async () => {
    const http = installProvider('503');
    await admit('turn-1');
    await admit('turn-2', SECOND);
    const r = await work();
    expect(r).toMatchObject({ jobStatus: 'retry_scheduled' });
    // Synthetic fixture: the stored V4 op becomes a valid cancelled terminal (no product writer exists).
    await store.close();
    const graph = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      automatic_operations_v1: { operations: Array<Record<string, unknown>> };
    };
    const op = graph.automatic_operations_v1.operations.find(
      (o) => (o.identity as { turn: string }).turn === 'turn-1',
    )!;
    const identity = op.identity as {
      sourceId: string;
      sourceHash: string;
      descriptorHash: string;
      policyFingerprint: string;
    };
    const terminalAt = op.lastObservedAt as string;
    delete op.lease;
    Object.assign(op, {
      state: 'cancelled',
      terminalReceipt: {
        version: 4,
        kind: 'cancelled',
        acceptedCoverage: 'none',
        operationId: op.operationId,
        sourceId: identity.sourceId,
        sourceHash: identity.sourceHash,
        descriptorHash: identity.descriptorHash,
        policyFingerprint: identity.policyFingerprint,
        terminalAt,
      },
    });
    fs.writeFileSync(file, JSON.stringify(graph));
    store = new GraphologyStorage(file);
    await store.initialize();
    http.set('ok');
    jump((r as { notBefore: number }).notBefore);
    expect(await work()).toMatchObject({ jobStatus: 'cancelled', durable: false, generation: 1 });
    expect(journal(sidecar(), 'dump').jobs.map((j) => j.state)).toEqual(['cancelled', 'queued']);
    expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 });
    minutes(30);
    expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    expect((await ops('turn-1'))[0]!.state).toBe('cancelled');
    expect(http.calls).toBe(3); // 2 (turn-1 outage) + 1 (turn-2); turn-1 never re-extracted
  }, 120_000);

  it('R11: the synchronous default path (no worker scope) is unchanged: a 503 seals the first-attempt source-only terminal', async () => {
    const http = installProvider('503');
    const sync = nativeAutonomousPersonalCaptureContext(seed, {
      executionId: 'execution:sync',
      deadlineMs: 30_000,
      content: FIRST,
      extraParameters: {
        automaticMemoryProfile: 'explicit',
        automaticIntent: 'enabled',
        automaticTurn: 'sync-turn',
      },
    });
    const completed = await completeNativeAutonomousPersonalCaptureV4(sync, store);
    expect(completed.kind).toBe('original_turn');
    expect(http.calls).toBe(2);
    const [op] = await ops('sync-turn');
    expect(op).toMatchObject({
      state: 'committed',
      generation: 1,
      retryCount: 0,
      terminalReceipt: {
        kind: 'human_autonomous_source_deferred_committed',
        selection: { reason: 'provider_unavailable' },
      },
    });
    expect(op!.lastResumeCause).toBeUndefined();
    expect(op!.attempts.map((a) => a.disposition)).toEqual(['claim_won', 'committed']);
  }, 60_000);

  it('R12: export -> verify -> restore of a journal in backoff round-trips format 5 and the resume still completes', async () => {
    const http = installProvider('503');
    await admit('turn-1');
    const r = (await work()) as { notBefore: number };
    const python = verifyDeferredPython(TEST_PYTHON!);
    const digest = async () => {
      const result = await runTool(python, ['inspect', sidecar()], 10_000);
      expect(result.ok).toBe(true);
      return result.logicalSha256 as string;
    };
    await store.close();
    const live = await digest();
    const bundle = join(root, 'export-r85');
    expect(await exportDeferredStore(file, bundle, python)).toMatchObject({ ok: true });
    expect(await verifyDeferredExport(bundle, python)).toMatchObject({ ok: true });
    expect((await quarantineDeferredStore(file, python, { exportDir: bundle })).ok).toBe(true);
    expect(await restoreDeferredStore(file, bundle, python)).toEqual({
      ok: true,
      restored: ['graph', 'sidecar'],
    });
    expect(await digest()).toBe(live);
    expect(journal(sidecar(), 'dump')).toMatchObject({
      format: 5,
      jobs: [{ state: 'leased', expires: r.notBefore }],
    });
    store = new GraphologyStorage(file);
    await store.initialize();
    http.set('ok');
    jump(r.notBefore);
    expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 2 });
    expect(http.calls).toBe(3);
  }, 120_000);

  it('R14: a lost ACK between graph commit and journal complete is confirmed once on replay with no new extraction', async () => {
    const http = installProvider('ok');
    await admit('turn-1');
    const read = store.readDeferredOwnedSnapshotV1.bind(store);
    let confirms = 0;
    const spy = jest
      .spyOn(store, 'readDeferredOwnedSnapshotV1')
      .mockImplementation(async (fn, options) => {
        if (
          (options as { operation?: string }).operation === 'deferred_worker_confirm' &&
          ++confirms === 2
        )
          throw new Error('synthetic crash before journal ack');
        return read(fn as never, options as never);
      });
    await expect(work()).rejects.toThrow('synthetic crash before journal ack');
    spy.mockRestore();
    expect((await ops('turn-1'))[0]!.state).toBe('committed');
    expect(journal(sidecar(), 'dump').jobs[0]!.state).toBe('leased');
    minutes(3);
    expect(await work()).toMatchObject({
      jobStatus: 'committed',
      recovered: true,
      generation: 1,
      disposition: 'accepted',
    });
    expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    expect(http.calls).toBe(1);
    expect(await humanSources()).toHaveLength(1);
  }, 120_000);

  it('exhaustion: a crash on the final attempt is a truthful failed job (no fabricated terminal) and never wedges the successor', async () => {
    const http = installProvider('ok');
    await admit('turn-1');
    await admit('turn-2', SECOND);
    const crash = jest
      .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
      .mockRejectedValue(new Error('synthetic crash'));
    for (const generation of [1, 2, 3, 4]) {
      expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
      expect((await ops('turn-1'))[0]).toMatchObject({ state: 'leased', generation });
      minutes(30);
    }
    crash.mockRestore();
    expect(await work()).toMatchObject({ jobStatus: 'exhausted', durable: false, generation: 4 });
    expect(journal(sidecar(), 'dump').jobs.map((j) => j.state)).toEqual(['failed', 'queued']);
    const [stuck] = await ops('turn-1');
    expect(stuck).toMatchObject({ state: 'leased', generation: 4 });
    expect(stuck!.terminalReceipt).toBeUndefined();
    expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 });
    minutes(30);
    expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    expect(http.calls).toBe(1); // only turn-2; turn-1 never revived
    // Explicit operator recovery: the failed job may be cancelled (frees backpressure); never revived.
    expect(journal(sidecar(), 'cancel', 'turn-1')).toMatchObject({ ok: true });
    expect(journal(sidecar(), 'dump').jobs.map((j) => j.state)).toEqual(['cancelled', 'committed']);
  }, 180_000);

  it('negative: a cached partial provider stage is refused safely (no reuse, no provider call, no graph write)', async () => {
    const http = installProvider('ok');
    await admit('turn-1');
    const crash = jest
      .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
      .mockRejectedValueOnce(new Error('synthetic crash'));
    expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
    crash.mockRestore();
    expect(journal(sidecar(), 'prepare', 'turn-1', 0)).toMatchObject({ ok: true });
    minutes(30);
    const before = JSON.stringify(await ops('turn-1'));
    await expect(work()).rejects.toThrow('deferred cached-provider resume not implemented');
    expect(http.calls).toBe(0);
    expect(JSON.stringify(await ops('turn-1'))).toBe(before);
  }, 120_000);

  it('negative: a subject reassignment during backoff refuses the resume before any provider call', async () => {
    const http = installProvider('503');
    await admit('turn-1');
    const r = await work();
    jump((r as { notBefore: number }).notBefore);
    http.set('ok');
    const before = JSON.stringify(await ops('turn-1'));
    const time = new Date().toISOString();
    const subject = await store.addEntity({
      group_id: seed.binding.namespace,
      name: 'Other synthetic human',
      entity_type: 'person',
      attributes: {
        engram_extraction: {
          version: 2,
          source: 'manual',
          confidence: null,
          review_status: 'accepted',
          threshold_decision: 'manually_reviewed',
          extracted_at: time,
          episode_uuids: [],
          reviewed_at: time,
          reviewed_by: 'synthetic-reviewer',
        },
      },
    } as never);
    await store.automaticBindingCommand!({
      action: 'reassign',
      namespace: seed.binding.namespace,
      bindingId: seed.binding.bindingId,
      expectedRevision: seed.binding.revision,
      subjectId: subject.uuid,
      authorizedBy: 'synthetic-reviewer',
      reason: 'Synthetic reassignment during backoff',
    } as never);
    await expect(work()).rejects.toThrow();
    expect(http.calls).toBe(2);
    expect(JSON.stringify(await ops('turn-1'))).toBe(before);
  }, 120_000);

  it('negative: journal clock regression and a foreign actor are refused without a provider call', async () => {
    const http = installProvider('ok');
    await admit('turn-1');
    // Foreign actor/namespace: its stream has no job; nothing of ours is claimed.
    const other = await seedAutonomousPersonalCaptureSubject(store);
    const foreign = runDeferredWorker(
      ctx('worker', 'x', FIRST, {}, other),
      store,
      await admitted(),
    );
    expect(await foreign).toMatchObject({ jobStatus: 'no_claim' });
    // Clock regression: backend clock older than the journal's last observation.
    await work().catch(() => undefined); // advances the journal clock (commits turn-1)
    expect(http.calls).toBe(1);
    await admit('turn-2', SECOND);
    jest.setSystemTime(Date.now() - 10 * 60_000);
    await expect(work()).rejects.toThrow();
    expect(http.calls).toBe(1);
    expect(journal(sidecar(), 'dump').jobs[1]!.state).toBe('queued');
  }, 120_000);
});
