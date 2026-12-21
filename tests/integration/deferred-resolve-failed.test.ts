/**
 * R87 permanent regressions: Admin -> Deferred Store -> Inspect Failed Turns / Resolve Failed Turn, and the
 * graph-aware downgrade check. Actual admission, worker, shipped format-5 journal, Admin node and Memory node on the
 * embedded backend; mocked provider and synthetic data only. Time moves with the fake system clock (real timers,
 * deadlines and budgets unchanged).
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { BaseMessage } from '@langchain/core/messages';
import type { IExecuteFunctions } from 'n8n-workflow';
import { admitDeferredStore } from '../../src/deferred/DeferredAdmission';
import { admitDeferredCapture, runDeferredWorker } from '../../src/deferred/DeferredCapture';
import type { DeferredMemory } from '../../src/deferred/DeferredMemory';
import {
  checkDeferredDowngrade,
  exportDeferredStore,
  quarantineDeferredStore,
  restoreDeferredStore,
  verifyDeferredExport,
  verifyDeferredPython,
} from '../../src/deferred';
import {
  deferredAdminNodeProperties,
  executeDeferredStoreOperation,
} from '../../src/deferred/DeferredNodeProperties';
import { EngramMemory } from '../../src/nodes/EngramMemory/EngramMemory.node';
import { GraphologyStorage } from '../../src/storage/GraphologyStorage';
import { DEFERRED_SIDECAR_SUFFIX } from '../../src/storage/DeferredSidecarGuard';
import { resolveStoragePath } from '../../src/utils/helpers';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../helpers/autonomousPersonalCaptureBackend';
import { installProvider, type V4Op } from '../helpers/autonomousPersonalResumeContract';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../helpers/deferredFixtures';

const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;
const WORKFLOW = 'wfresolve';
const INSTANCE = 'instance-resolve';
const MODEL = 'model:synthetic-memory';
const ROUTE = 'route:synthetic';
const PYDIR = join(__dirname, '../../src/deferred/python');
const TEXT = (n: number) => `Synthetic failed turn number ${n} says I prefer tea.`;

/** Every journal table, ordered (logical content; WAL bytes are not compared). */
function journalTables(file: string): Record<string, unknown[]> {
  const script = `
import sys,json,sqlite3
d=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
out={}
for (t,) in d.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
    out[t]=[list(r) for r in d.execute('SELECT * FROM "%s" ORDER BY 1,2' % t)]
d.close();print(json.dumps(out))`;
  const r = spawnSync(TEST_PYTHON!, ['-I', '-B', '-c', script, file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Record<string, unknown[]>;
}

/** Direct call of the shipped JournalV5 (private test seam only). */
function journalCall(
  file: string,
  action: 'exhaust' | 'cancel' | 'resolve',
  event: string,
  extra: Record<string, unknown> = {},
) {
  const script = `
import sys,json,sqlite3
sys.path.insert(0,${JSON.stringify(PYDIR)})
from deferred_journal_v5 import JournalV5
f,act,ev,extra=sys.argv[1],sys.argv[2],sys.argv[3],json.loads(sys.argv[4])
d=sqlite3.connect('file:'+f+'?mode=ro',uri=True)
store=d.execute('SELECT store FROM owner').fetchone()[0];last=d.execute('SELECT last_ms FROM worker_clock').fetchone()[0]
row=d.execute('SELECT s.stream,s.seq,s.authority,q.policy,l.token FROM source s JOIN request q USING(stream,seq) LEFT JOIN worker_lease l USING(stream,seq) WHERE s.event=?',(ev,)).fetchone();d.close()
j=JournalV5(f,store)
ticket={'stream':row[0],'event':ev,'sequence':row[1],'token':row[4] or 0}
try:
    if act=='exhaust': r=j.fail_exhausted(ticket,json.loads(row[2]),last+1,row[3])
    elif act=='cancel': r=j.cancel(json.loads(row[2]),ev,last+1)
    else: r=j.resolve_failed(json.loads(row[2]),ev,last+1,extra.get('policy',row[3]),extra.get('seq',row[1]),extra['receipt'])
    print(json.dumps({'ok':True,'result':r}))
except Exception as e:
    print(json.dumps({'ok':False,'error':str(e)}))
finally:
    j.close()`;
  const r = spawnSync(
    TEST_PYTHON!,
    ['-I', '-B', '-c', script, file, action, event, JSON.stringify(extra)],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as { ok: boolean; error?: string; result?: unknown };
}

const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const texts = (messages: BaseMessage[]) =>
  messages.map((message) => `${message._getType()}:${String(message.content)}`);

describeWithPython('R87 Resolve Failed Turn (embedded deferred store)', () => {
  let root: string;
  let file: string;
  let store: GraphologyStorage;
  let seed: AutonomousPersonalCaptureSeed;
  let executions = 0;

  beforeEach(async () => {
    root = tempRoot('engram-r87-resolve-');
    file = resolveStoragePath({ customStoragePath: root, workflowId: WORKFLOW });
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

  const sidecar = () => file + DEFERRED_SIDECAR_SUFFIX;
  const minutes = (n: number) => jest.setSystemTime(Date.now() + n * 60_000);
  const captureCtx = (
    role: 'capture' | 'worker',
    turn: string,
    content: string,
    execution?: string,
  ) => {
    executions += 1;
    const c = nativeAutonomousPersonalCaptureContext(seed, {
      executionId: execution ?? `execution:${role}:${executions}`,
      workflowId: WORKFLOW,
      instanceId: INSTANCE,
      deadlineMs: 30_000,
      content,
      model: MODEL,
      routeId: ROUTE,
      extraParameters: {
        automaticMemoryProfile: 'explicit',
        automaticIntent: 'enabled',
        automaticTurn: turn,
      },
    });
    const node = c.getNode();
    Object.assign(c, {
      getNode: () => ({
        ...node,
        parameters: {
          ...node.parameters,
          operation: 'captureHuman',
          automaticExecutionBudgetMode: 'configuredV1',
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
  const admit = async (n: number, execution?: string) =>
    admitDeferredCapture(
      captureCtx('capture', `turn-${n}`, TEXT(n), execution),
      store,
      await admitted(),
    );
  const work = async () =>
    runDeferredWorker(captureCtx('worker', 'worker-turn', TEXT(1)), store, await admitted());
  /** Fresh locked read (the Admin node writes through its own factory instance). */
  const freshGraph = () =>
    store.readDeferredOwnedSnapshotV1((graph) => structuredClone(graph), {
      operation: 'r87_test_read',
    });
  const ops = async (turn: string) =>
    (((await freshGraph()).automatic_operations_v1?.operations ?? []) as unknown as V4Op[]).filter(
      (o) => o.version === 4 && o.identity.turn === turn,
    );

  /** Drives the head queued turn to `failed` (crash on every attempt incl. the final one). */
  const exhaustHead = async () => {
    const crash = jest
      .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
      .mockRejectedValue(new Error('synthetic crash'));
    for (let generation = 1; generation <= 4; generation += 1) {
      expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
      minutes(30);
    }
    expect(await work()).toMatchObject({ jobStatus: 'exhausted', generation: 4, durable: false });
    crash.mockRestore();
  };

  const admin = async (operation: string, parameters: Record<string, unknown> = {}) => {
    const all: Record<string, unknown> = {
      backend: 'embedded',
      customStoragePath: root,
      deferredStoreWorkflowId: WORKFLOW,
      deferredFailedNamespace: seed.request.namespace,
      deferredFailedIssuer: seed.request.issuer,
      deferredFailedActorReference: seed.request.actorReference,
      ...parameters,
    };
    const ctx = {
      getNode: () => ({
        name: 'Engram Admin',
        typeVersion: 3,
        parameters: { resource: 'deferredStore', operation, deferredPythonPath: TEST_PYTHON },
      }),
      getNodeParameter: (name: string, _index: number, fallback: unknown) =>
        Object.prototype.hasOwnProperty.call(all, name) ? all[name] : fallback,
    } as unknown as Pick<IExecuteFunctions, 'getNode' | 'getNodeParameter'>;
    return (await executeDeferredStoreOperation(ctx, operation, 0)) as Record<string, unknown>;
  };
  type Turn = {
    sequence: number;
    turn: string;
    operationId: string;
    sourceId: string;
    eligible: boolean;
    blockedBy: string | null;
    bindingRevision: number;
    jobState: string;
    resolvedByOperator: boolean;
  };
  const inspect = async () =>
    (await admin('deferredInspectFailed')) as { turns: Turn[]; countedTowardLimit: number };
  const resolveParams = (t: Turn, overrides: Record<string, unknown> = {}) => ({
    deferredFailedTurn: t.turn,
    deferredFailedSequence: t.sequence,
    deferredFailedOperationId: t.operationId,
    deferredFailedBindingRevision: t.bindingRevision,
    deferredFailedAuthorizedBy: 'synthetic-operator',
    deferredFailedReason: 'Synthetic crash loop on the final attempt',
    ...overrides,
  });
  const snapshot = () => ({ graph: sha(file), journal: JSON.stringify(journalTables(sidecar())) });

  /** Conversation lines vs the pending/failed block vs system (governed) context of one memory read. */
  const split = (lines: string[]) => {
    const block = lines.find((line) => line.includes('"pendingUnverified"'))!;
    return {
      pending: JSON.parse(block.slice(block.indexOf('{'))) as Record<string, unknown>,
      conversation: lines.filter((line) => line !== block && !line.startsWith('system:')),
      system: lines.filter((line) => line.startsWith('system:')),
    };
  };
  /** Memory read in the SAME n8n execution that admitted `turn` (the journal is producer-bound). */
  const memoryRead = async (turn: string, content: string, execution: string) => {
    const parameters: Record<string, unknown> = {
      backend: 'embedded',
      customStoragePath: root,
      sessionIdType: 'customKey',
      sessionKey: seed.request.namespace,
      automaticIssuer: seed.request.issuer,
      automaticActor: seed.request.actorReference,
      automaticTurn: turn,
      automaticRawHuman: content,
      currentHumanQuery: content,
      automaticMemoryProfile: 'explicit',
      automaticIntent: 'enabled',
      extractionRouteId: ROUTE,
      extractionModel: MODEL,
      extractionTemperatureMode: 'providerDefault',
      extractionRequestLimit: 2,
      extractionDeadlineMs: 30_000,
      contextWindowLength: 20,
    };
    const ctx = {
      getNode: () => ({
        id: 'synthetic-memory-node',
        name: 'Engram Memory',
        type: 'n8n-nodes-engram.engramMemory',
        typeVersion: 3,
        parameters: {
          deferredMemoryMode: 'deferred',
          deferredPythonPath: TEST_PYTHON,
          automaticPreferenceInterpreter: 'autonomousPersonalV1',
          automaticExecutionBudgetMode: 'configuredV1',
        },
      }),
      getNodeParameter: (name: string, _index: number, fallback: unknown) =>
        Object.prototype.hasOwnProperty.call(parameters, name) ? parameters[name] : fallback,
      getWorkflow: () => ({ id: WORKFLOW }),
      getExecutionId: () => execution,
      getInstanceId: () => INSTANCE,
      getExecutionCancelSignal: () => undefined,
      getCredentials: async () => ({
        apiKey: 'synthetic-only-key',
        baseUrl: 'https://memory.invalid/v1',
      }),
      getWorkflowStaticData: () => ({}),
      logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
    } as unknown as IExecuteFunctions;
    const supplied = await new EngramMemory().supplyData.call(ctx, 0);
    return texts(
      ((await (supplied.response as DeferredMemory).loadMemoryVariables({})).chat_history ??
        []) as BaseMessage[],
    );
  };

  it('four failed turns refuse admission; inspect writes nothing; resolving one admits a new turn; source, provenance and history contract hold', async () => {
    const http = installProvider('ok');
    for (const n of [1, 2, 3, 4]) await admit(n);
    for (let i = 0; i < 4; i += 1) await exhaustHead();
    expect(http.calls).toBe(0);
    // Capacity: four failed jobs permanently refuse a fifth admission (the R86 blocker, reproduced).
    await expect(admit(5)).rejects.toThrow();
    const failedOps = await Promise.all([1, 2, 3, 4].map((n) => ops(`turn-${n}`)));
    expect(failedOps.map(([op]) => [op!.state, op!.generation])).toEqual([
      ['leased', 4],
      ['leased', 4],
      ['leased', 4],
      ['leased', 4],
    ]);

    // Inspect: read-only, byte-equal, every failed turn eligible with its identifiers.
    const before = snapshot();
    const listed = await inspect();
    expect(snapshot()).toEqual(before);
    expect(listed).toMatchObject({ ok: true, writes: 'none', countedTowardLimit: 4, limit: 4 });
    expect(listed.turns.map((t) => [t.turn, t.jobState, t.eligible, t.blockedBy])).toEqual([
      ['turn-1', 'failed', true, null],
      ['turn-2', 'failed', true, null],
      ['turn-3', 'failed', true, null],
      ['turn-4', 'failed', true, null],
    ]);
    const target = listed.turns[0]!;
    expect(target.operationId).toBe(failedOps[0]![0]!.operationId);

    const tablesBefore = journalTables(sidecar());
    const graphBefore = await freshGraph();
    const result = await admin('deferredResolveFailed', resolveParams(target));
    expect(result).toMatchObject({
      ok: true,
      resolved: 'cancelled',
      replay: false,
      sequence: target.sequence,
      turn: 'turn-1',
      operationId: target.operationId,
      sourceId: target.sourceId,
      generation: 4,
      durable: true,
      acceptedCoverage: 'none',
      terminalReceipt: { kind: 'cancelled', acceptedCoverage: 'none' },
      operatorAudit: {
        version: 1,
        action: 'resolve_failed_turn',
        authorizedBy: 'synthetic-operator',
        reason: 'Synthetic crash loop on the final attempt',
        sequence: target.sequence,
        operationId: target.operationId,
      },
      sourcePreserved: true,
      pending: 'excluded',
      recentHistory: 'graph_source_remains',
    });
    const audit = result.operatorAudit as { at: string };
    expect(audit.at).toBe((result.terminalReceipt as { terminalAt: string }).terminalAt);

    // Journal: exactly one job failed -> cancelled with the receipt; every source/request/producer/conversation row
    // (raw source text, request wire, provenance) is byte-identical; other jobs untouched.
    const tablesAfter = journalTables(sidecar());
    for (const table of [
      'source',
      'request',
      'producer',
      'conversation',
      'owner',
      'turn_batch',
      'audit',
    ])
      expect(tablesAfter[table]).toEqual(tablesBefore[table]);
    const jobs = (rows: unknown[]) => (rows as unknown[][]).map((r) => r[2]);
    expect(jobs(tablesBefore.job!)).toEqual(['failed', 'failed', 'failed', 'failed']);
    expect(jobs(tablesAfter.job!)).toEqual(['cancelled', 'failed', 'failed', 'failed']);
    const lease = (tablesAfter.worker_lease as unknown[][]).find((r) => r[1] === target.sequence)!;
    const receipt = JSON.parse(lease[5] as string) as Record<string, unknown>;
    expect(Object.keys(receipt).sort()).toEqual(
      ['cancelledReceipt', 'operationId', 'operatorAudit', 'policy', 'sourceId'].sort(),
    );
    expect(receipt.cancelledReceipt).toEqual(result.terminalReceipt);

    // Graph: same source episode (uuid/content/time/provenance), same op identity; only the op became cancelled.
    const graphAfter = await freshGraph();
    expect(graphAfter.episodes).toEqual(graphBefore.episodes);
    expect(graphAfter.edges).toEqual(graphBefore.edges);
    expect(graphAfter.entities).toEqual(graphBefore.entities);
    const [resolved] = await ops('turn-1');
    expect(resolved).toMatchObject({ state: 'cancelled', generation: 4 });
    expect(resolved!.identity).toEqual(failedOps[0]![0]!.identity);
    expect(graphAfter.episodes.filter((e) => e.uuid === target.sourceId)).toHaveLength(1);
    expect(graphAfter.episodes.find((e) => e.uuid === target.sourceId)!.content).toBe(TEXT(1));

    // Capacity released: exactly one new admission fits; the cancelled turn is never revived.
    expect(await admit(5)).toMatchObject({ status: 'queued', enrichment: 'queued' });
    await expect(admit(6)).rejects.toThrow();
    expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 });
    expect(http.calls).toBe(1); // only turn-5
    expect((await ops('turn-1'))[0]).toEqual(resolved);

    // Pending/failed work no longer lists the resolved turn; turns 2-4 (failed, unresolved) still are.
    expect(await admit(6, 'exec-history')).toMatchObject({ status: 'queued' });
    const seen = split(await memoryRead('turn-6', TEXT(6), 'exec-history'));
    expect(seen.pending).toMatchObject({ failedSequences: [2, 3, 4] });
    expect(JSON.stringify(seen.pending).includes(TEXT(1))).toBe(false);
    for (const n of [2, 3, 4]) expect(JSON.stringify(seen.pending).includes(TEXT(n))).toBe(true);
    expect(seen.system.some((line) => line.includes(TEXT(1)))).toBe(false); // never knowledge
    expect((await inspect()).turns[0]).toMatchObject({
      turn: 'turn-1',
      jobState: 'cancelled',
      resolvedByOperator: true,
      eligible: false,
      blockedBy: 'not_failed',
    });
  }, 300_000);

  it('lost ACK between graph and journal recovers with the same immutable receipt; repeats are byte-equal no-ops', async () => {
    installProvider('ok');
    await admit(1);
    await exhaustHead();
    const [target] = (await inspect()).turns;
    // Crash after the graph cancel commit, before the journal resolution.
    const read = GraphologyStorage.prototype.readDeferredOwnedSnapshotV1;
    const spy = jest
      .spyOn(GraphologyStorage.prototype, 'readDeferredOwnedSnapshotV1')
      .mockImplementation(async function (this: GraphologyStorage, fn, options) {
        if ((options as { operation?: string }).operation === 'deferred_failed_resolve_confirm')
          throw new Error('synthetic crash before journal resolution');
        return read.call(this, fn as never, options as never) as never;
      });
    await expect(admin('deferredResolveFailed', resolveParams(target!))).rejects.toThrow(
      'synthetic crash before journal resolution',
    );
    spy.mockRestore();
    const [graphCancelled] = await ops('turn-1');
    expect(graphCancelled!.state).toBe('cancelled');
    expect((journalTables(sidecar()).job as unknown[][])[0]![2]).toBe('failed');
    expect((await inspect()).turns[0]).toMatchObject({
      eligible: false,
      blockedBy: 'graph_resolved_journal_pending',
    });

    // A different audit cannot complete it (the audit is bound to the graph attempt); nothing changes.
    const pending = snapshot();
    expect(
      await admin(
        'deferredResolveFailed',
        resolveParams(target!, { deferredFailedReason: 'Other' }),
      ),
    ).toEqual({ ok: false, stage: 'graph', reason: 'graph_resolved_with_different_audit' });
    expect(snapshot()).toEqual(pending);

    // The identical request completes the journal with the graph's stored receipt.
    const recovered = await admin('deferredResolveFailed', resolveParams(target!));
    expect(recovered).toMatchObject({ ok: true, replay: false, resolved: 'cancelled' });
    expect(recovered.terminalReceipt).toEqual(graphCancelled!.terminalReceipt);
    expect((journalTables(sidecar()).job as unknown[][])[0]![2]).toBe('cancelled');

    // Further repeats: same result, nothing written.
    const done = snapshot();
    const again = await admin('deferredResolveFailed', resolveParams(target!));
    expect(again).toEqual({ ...recovered, replay: true });
    expect(snapshot()).toEqual(done);
  }, 300_000);

  it('refuses unauthorized, live, queued, committed, revoked, foreign and mismatched requests with byte-equal stores', async () => {
    installProvider('ok');
    await admit(1);
    await exhaustHead();
    await admit(2);
    const [target] = (await inspect()).turns;
    const refused = async (params: Record<string, unknown>, expected: Record<string, unknown>) => {
      const before = snapshot();
      await expect(admin('deferredResolveFailed', params)).resolves.toEqual(expected);
      expect(snapshot()).toEqual(before);
    };
    const check = (reason: string) => ({ ok: false, stage: 'check', reason });
    await refused(
      resolveParams(target!, { deferredFailedAuthorizedBy: '' }),
      check('invalid_input'),
    );
    await refused(resolveParams(target!, { deferredFailedReason: '   ' }), check('invalid_input'));
    await refused(
      resolveParams(target!, { deferredFailedSequence: target!.sequence + 1 }),
      check('sequence_mismatch'),
    );
    await refused(
      resolveParams(target!, { deferredFailedOperationId: '00000000-0000-4000-8000-000000000000' }),
      check('operation_mismatch'),
    );
    await refused(
      resolveParams(target!, { deferredFailedBindingRevision: target!.bindingRevision + 1 }),
      check('binding_revision'),
    );
    // Queued successor (turn-2) is not a failed job.
    await refused(
      resolveParams(target!, { deferredFailedTurn: 'turn-2', deferredFailedSequence: 2 }),
      check('job_not_failed'),
    );
    // Live leased job (turn-2 claimed, worker crashed, lease still live).
    const crash = jest
      .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
      .mockRejectedValueOnce(new Error('synthetic crash'));
    expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
    crash.mockRestore();
    await refused(
      resolveParams(target!, { deferredFailedTurn: 'turn-2', deferredFailedSequence: 2 }),
      check('job_not_failed'),
    );
    // Foreign actor: nothing of ours is visible.
    await refused(
      resolveParams(target!, { deferredFailedActorReference: 'synthetic-other-actor' }),
      check('binding_inactive'),
    );
    // A job forced to failed at generation 1 (private seam on the live lease) is not exhausted: the graph fence
    // refuses it and nothing is written in either store.
    expect(journalCall(sidecar(), 'exhaust', 'turn-2')).toMatchObject({ ok: true });
    minutes(30);
    const forced = (await inspect()).turns.find((t) => t.turn === 'turn-2')!;
    expect(forced).toMatchObject({
      jobState: 'failed',
      eligible: false,
      blockedBy: 'not_exhausted',
    });
    await refused(resolveParams(forced), { ok: false, stage: 'graph', reason: 'not_exhausted' });
    expect((await ops('turn-2'))[0]).toMatchObject({ state: 'leased', generation: 1 });
    // Committed job (turn-3) is not a failed job.
    await admit(3);
    expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 });
    await refused(
      resolveParams(target!, { deferredFailedTurn: 'turn-3', deferredFailedSequence: 3 }),
      check('job_not_failed'),
    );
    // Revoked binding: refused before any write.
    await store.automaticBindingCommand!({
      action: 'revoke',
      namespace: seed.binding.namespace,
      bindingId: seed.binding.bindingId,
      expectedRevision: seed.binding.revision,
      authorizedBy: 'synthetic-reviewer',
      reason: 'Synthetic revocation',
    } as never);
    await refused(resolveParams(target!), check('binding_inactive'));
    expect((await inspect()).turns[0]).toMatchObject({
      eligible: false,
      blockedBy: 'binding_inactive',
    });
    expect((await ops('turn-1'))[0]!.state).toBe('leased');
  }, 300_000);

  it('journal refuses forged receipts, wrong sequence/policy and a committed or privately cancelled job (rows byte-equal)', async () => {
    installProvider('ok');
    await admit(1);
    await exhaustHead();
    const before = JSON.stringify(journalTables(sidecar()));
    const policy = (journalTables(sidecar()).request as unknown[][])[0]![4] as string;
    const good = {
      sourceId: '00000000-0000-4000-8000-000000000001',
      operationId: '00000000-0000-4000-8000-000000000002',
      cancelledReceipt: {},
      operatorAudit: {},
      policy,
    };
    const canonical = (v: Record<string, unknown>) =>
      JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))));
    expect(journalCall(sidecar(), 'resolve', 'turn-1', { receipt: '{"x":1}' })).toMatchObject({
      ok: false,
      error: 'resolve receipt',
    });
    expect(
      journalCall(sidecar(), 'resolve', 'turn-1', {
        receipt: canonical({ ...good, policy: 'f'.repeat(64) }),
      }),
    ).toMatchObject({ ok: false });
    expect(
      journalCall(sidecar(), 'resolve', 'turn-1', { receipt: canonical(good), seq: 9 }),
    ).toMatchObject({ ok: false, error: 'resolve refused: sequence' });
    expect(JSON.stringify(journalTables(sidecar()))).toBe(before);
    // Private cancel of the failed job: an operator resolution then refuses (never treated as its own receipt).
    expect(journalCall(sidecar(), 'cancel', 'turn-1')).toMatchObject({ ok: true });
    const [target] = (await inspect()).turns;
    expect(target).toMatchObject({ jobState: 'cancelled', resolvedByOperator: false });
    const cancelled = snapshot();
    await expect(admin('deferredResolveFailed', resolveParams(target!))).resolves.toEqual({
      ok: false,
      stage: 'check',
      reason: 'already_cancelled',
    });
    expect(snapshot()).toEqual(cancelled);
    expect(journalCall(sidecar(), 'resolve', 'turn-1', { receipt: canonical(good) })).toMatchObject(
      { ok: false, error: 'resolve refused: already cancelled' },
    );
  }, 300_000);

  it('export -> verify -> quarantine -> restore keeps the resolution; repeat stays a no-op; downgrade check stays unsafe throughout', async () => {
    installProvider('ok');
    await admit(1);
    await exhaustHead();
    const [target] = (await inspect()).turns;
    const first = await admin('deferredResolveFailed', resolveParams(target!));
    expect(first).toMatchObject({ ok: true, replay: false });
    const python = verifyDeferredPython(TEST_PYTHON!);
    await store.close();
    const tables = JSON.stringify(journalTables(sidecar()));
    const graph = sha(file);
    // Live store: journal + resumed (generation 4) graph records.
    expect(await checkDeferredDowngrade(file, python)).toMatchObject({
      safeToDowngrade: false,
      reasons: ['deferred_sidecar_present', 'resumed_operations_present'],
      graph: { status: 'readable', resumedOperations: 1 },
    });
    const bundle = join(root, 'export-r87');
    expect(await exportDeferredStore(file, bundle, python)).toMatchObject({ ok: true });
    expect(await verifyDeferredExport(bundle, python)).toMatchObject({ ok: true });
    expect((await quarantineDeferredStore(file, python, { exportDir: bundle })).ok).toBe(true);
    // Quarantine cannot make the store look safe: the archived graph still holds the resumed records.
    expect(await checkDeferredDowngrade(file, python)).toMatchObject({
      safeToDowngrade: false,
      reasons: ['quarantined_resumed_operations_present'],
      quarantinedResumedOperations: 1,
    });
    expect(await restoreDeferredStore(file, bundle, python)).toEqual({
      ok: true,
      restored: ['graph', 'sidecar'],
    });
    expect(JSON.stringify(journalTables(sidecar()))).toBe(tables);
    expect(sha(file)).toBe(graph);
    store = new GraphologyStorage(file);
    await store.initialize();
    expect((await inspect()).turns[0]).toMatchObject({
      jobState: 'cancelled',
      resolvedByOperator: true,
    });
    const again = await admin('deferredResolveFailed', resolveParams(target!));
    expect(again).toEqual({ ...first, replay: true });
    expect(JSON.stringify(journalTables(sidecar()))).toBe(tables);
  }, 300_000);

  it('downgrade check reads the graph: sidecar absent + resumed graph is unsafe; malformed/unsupported fail closed; legacy clean stays safe', async () => {
    installProvider('ok');
    await admit(1);
    await exhaustHead();
    const python = verifyDeferredPython(TEST_PYTHON!);
    await store.close();
    // Copy only the graph into a fresh slot: no journal, but generation-4 records an older release refuses.
    const slot = join(root, 'graph-only');
    fs.mkdirSync(slot);
    const copy = join(slot, 'store.json');
    fs.copyFileSync(file, copy);
    expect(fs.existsSync(copy + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
    const before = sha(copy);
    expect(await checkDeferredDowngrade(copy, python)).toMatchObject({
      safeToDowngrade: false,
      reasons: ['resumed_operations_present'],
      graph: { status: 'readable', resumedOperations: 1 },
    });
    expect(sha(copy)).toBe(before); // read only
    const write = (name: string, text: string) => {
      const dir = join(root, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(join(dir, 'store.json'), text);
      return join(dir, 'store.json');
    };
    expect(await checkDeferredDowngrade(write('bad-json', '{"episodes": ['), python)).toMatchObject(
      {
        safeToDowngrade: false,
        reasons: ['graph_unreadable'],
      },
    );
    expect(await checkDeferredDowngrade(write('bad-shape', '[]'), python)).toMatchObject({
      safeToDowngrade: false,
      reasons: ['graph_unsupported'],
    });
    expect(
      await checkDeferredDowngrade(
        write(
          'bad-ledger',
          JSON.stringify({ episodes: [], automatic_operations_v1: { version: 2, operations: [] } }),
        ),
        python,
      ),
    ).toMatchObject({ safeToDowngrade: false, reasons: ['graph_unsupported'] });
    const graph = JSON.parse(fs.readFileSync(copy, 'utf8')) as {
      automatic_operations_v1: { operations: Array<Record<string, unknown>> };
    };
    graph.automatic_operations_v1.operations = graph.automatic_operations_v1.operations.map((op) =>
      op.version === 4 ? { ...op, generation: 'x' } : op,
    );
    expect(
      await checkDeferredDowngrade(write('bad-op', JSON.stringify(graph)), python),
    ).toMatchObject({
      safeToDowngrade: false,
      reasons: ['graph_unsupported'],
    });
    // Legacy clean store (no V4 records, no journal) and an absent store stay safe with the unchanged shape.
    expect(
      await checkDeferredDowngrade(
        write('legacy', JSON.stringify({ episodes: [], entities: [], edges: [] })),
        python,
      ),
    ).toEqual({ safeToDowngrade: true, reasons: [] });
    fs.mkdirSync(join(root, 'absent'));
    expect(await checkDeferredDowngrade(join(root, 'absent', 'store.json'), python)).toEqual({
      safeToDowngrade: true,
      reasons: [],
    });
    expect(fs.existsSync(join(root, 'absent', 'store.json'))).toBe(false);
  }, 300_000);

  it('rollback to the pre-activation restore point is reported safe; quarantine alone never is', async () => {
    const python = verifyDeferredPython(TEST_PYTHON!);
    await store.close();
    // Restore point taken before Deferred Memory was used: graph only, no journal.
    const pre = join(root, 'pre-activation');
    expect(await exportDeferredStore(file, pre, python)).toMatchObject({ ok: true });
    expect(await verifyDeferredExport(pre, python)).toMatchObject({ ok: true });
    store = new GraphologyStorage(file);
    await store.initialize();
    installProvider('ok');
    await admit(1);
    await exhaustHead();
    const [target] = (await inspect()).turns;
    expect(await admin('deferredResolveFailed', resolveParams(target!))).toMatchObject({
      ok: true,
    });
    await store.close();
    const current = join(root, 'current');
    expect(await exportDeferredStore(file, current, python)).toMatchObject({ ok: true });
    expect((await quarantineDeferredStore(file, python, { exportDir: current })).ok).toBe(true);
    expect(await checkDeferredDowngrade(file, python)).toMatchObject({
      safeToDowngrade: false,
      reasons: ['quarantined_resumed_operations_present'],
    });
    // Supported rollback (a): restore the pre-activation restore point; later memories are not in it.
    expect(await restoreDeferredStore(file, pre, python)).toEqual({
      ok: true,
      restored: ['graph'],
    });
    expect(await checkDeferredDowngrade(file, python)).toEqual({
      safeToDowngrade: true,
      reasons: [],
    });
    const restored = new GraphologyStorage(file);
    await restored.initialize();
    try {
      const graph = await restored.exportGraph();
      expect(graph.episodes.some((e) => e.content === TEXT(1))).toBe(false);
      expect(graph.automatic_operations_v1?.operations ?? []).toEqual([]);
    } finally {
      await restored.close();
    }
    store = new GraphologyStorage(file);
    await store.initialize();
    // The current export (supported path (b): upgrade again and restore it) is untouched and still verifies.
    expect(await verifyDeferredExport(current, python)).toMatchObject({ ok: true });
  }, 300_000);

  it('history truth: resolution removes the turn from pending/failed work and its journal history copy; the graph source copy remains', async () => {
    installProvider('ok');
    await admit(1);
    await exhaustHead();
    expect(await admit(2, 'exec-before')).toMatchObject({ status: 'queued' });
    const before = split(await memoryRead('turn-2', TEXT(2), 'exec-before'));
    expect(before.pending).toMatchObject({ failedSequences: [1] });
    expect(JSON.stringify(before.pending).includes(TEXT(1))).toBe(true);
    const shownBefore = before.conversation.filter((line) => line.includes(TEXT(1)));
    const [target] = (await inspect()).turns;
    expect(await admin('deferredResolveFailed', resolveParams(target!))).toMatchObject({
      ok: true,
      pending: 'excluded',
      recentHistory: 'graph_source_remains',
    });
    expect(await admit(3, 'exec-after')).toMatchObject({ status: 'queued' });
    const after = split(await memoryRead('turn-3', TEXT(3), 'exec-after'));
    expect(after.pending).toMatchObject({ failedSequences: [] });
    expect(JSON.stringify(after.pending).includes(TEXT(1))).toBe(false);
    // R88 D1 (deliberate change; was measured twice in R87, kept as failed evidence report/r88/runs/a2-r87e2e-unchanged
    // and reproduced by tests/integration/deferred-r88-failed-history-retired.test.ts). Before resolution the failed
    // turn is shown ONCE: its graph source copy is omitted only by the strong ledger + admitted-request identity join
    // and the journal copy stays. After: the journal copy is gone (cancelled jobs are skipped by the journal history)
    // and the graph source episode copy remains (the cancelled op is no longer in flight).
    expect(shownBefore).toEqual([`human:${TEXT(1)}`]);
    expect(after.conversation.filter((line) => line.includes(TEXT(1)))).toEqual([
      `human:${TEXT(1)}`,
    ]);
    for (const read of [before, after])
      expect(read.system.some((line) => line.includes(TEXT(1)))).toBe(false);
  }, 300_000);

  it('default off: no store or journal is created, and the Admin defaults are unchanged', async () => {
    const empty = tempRoot('engram-r87-empty-');
    try {
      const ctx = (operation: string) =>
        ({
          getNode: () => ({
            name: 'Engram Admin',
            typeVersion: 3,
            parameters: { resource: 'deferredStore', operation, deferredPythonPath: TEST_PYTHON },
          }),
          getNodeParameter: (name: string, _i: number, fallback: unknown) =>
            ({
              backend: 'embedded',
              customStoragePath: empty,
              deferredStoreWorkflowId: 'never-created',
              deferredFailedNamespace: 'n',
              deferredFailedIssuer: 'i',
              deferredFailedActorReference: 'a',
            })[name] ?? fallback,
        }) as unknown as Pick<IExecuteFunctions, 'getNode' | 'getNodeParameter'>;
      await expect(
        executeDeferredStoreOperation(ctx('deferredInspectFailed'), 'deferredInspectFailed', 0),
      ).rejects.toThrow('Memory store not found');
      await expect(
        executeDeferredStoreOperation(ctx('deferredResolveFailed'), 'deferredResolveFailed', 0),
      ).rejects.toThrow('Memory store not found');
      expect(fs.readdirSync(empty)).toEqual([]);
      // Store present but deferred memory never activated: refused, no journal created.
      const persist = resolveStoragePath({ customStoragePath: empty, workflowId: 'never-created' });
      const plain = new GraphologyStorage(persist);
      await plain.initialize();
      await plain.addEntity({ group_id: 'g', name: 'x', entity_type: 'person' } as never);
      await plain.close();
      expect(
        await executeDeferredStoreOperation(
          ctx('deferredInspectFailed'),
          'deferredInspectFailed',
          0,
        ),
      ).toEqual({ ok: false, reason: 'deferred_store_absent' });
      expect(fs.existsSync(persist + DEFERRED_SIDECAR_SUFFIX)).toBe(false);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
    const operation = deferredAdminNodeProperties.find(
      (p) => p.name === 'operation' && p.displayOptions?.show?.resource?.[0] === 'deferredStore',
    )!;
    expect(operation.default).toBe('deferredCheckDowngrade');
    const capture = deferredAdminNodeProperties.find((p) => p.name === 'automaticDeferredMode')!;
    expect(capture.default).toBe('disabled');
  });
});
