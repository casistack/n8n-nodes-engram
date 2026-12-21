/* eslint-disable @typescript-eslint/no-explicit-any -- graph tampering fixtures in the D1 fail-closed case */
/**
 * plan087 R88 permanent regressions.
 *   D1: a claimed in-progress / backing-off / crashed / FAILED turn is shown ONCE in recent history (strong ledger +
 *       admitted-request identity join; never text). Malformed, foreign, revoked or ambiguous proofs keep both copies.
 *   D2: Admin -> Deferred Store -> Resolve Retired Binding Failed Turn: explicit privileged cancellation of a failed
 *       turn admitted under an earlier binding revision, proven from the current binding record.
 * Actual admission, worker, shipped format-5 journal, Admin node and Memory node on the embedded backend; mocked
 * provider and synthetic data only. Time moves with the fake system clock (real timers, deadlines and budgets
 * unchanged).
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
import { executeDeferredStoreOperation } from '../../src/deferred/DeferredNodeProperties';
import * as historyModule from '../../src/deferred/DeferredHistory';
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

describeWithPython(
  'R88 failed-turn history join and retired-binding resolution (embedded deferred store)',
  () => {
    let root: string;
    let file: string;
    let store: GraphologyStorage;
    let seed: AutonomousPersonalCaptureSeed;
    let executions = 0;

    beforeEach(async () => {
      root = tempRoot('engram-r88-');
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
    const admit = async (n: number, execution?: string, content: string = TEXT(n)) =>
      admitDeferredCapture(
        captureCtx('capture', `turn-${n}`, content, execution),
        store,
        await admitted(),
      );
    const work = async () =>
      runDeferredWorker(captureCtx('worker', 'worker-turn', TEXT(1)), store, await admitted());
    /** Fresh locked read (the Admin node writes through its own factory instance). */
    const freshGraph = () =>
      store.readDeferredOwnedSnapshotV1((graph) => structuredClone(graph), {
        operation: 'r88_test_read',
      });
    const ops = async (turn: string) =>
      (
        ((await freshGraph()).automatic_operations_v1?.operations ?? []) as unknown as V4Op[]
      ).filter((o) => o.version === 4 && o.identity.turn === turn);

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
    const resolveParams = (t: Turn, overrides: Record<string, unknown> = {}) => ({
      deferredFailedTurn: t.turn,
      deferredFailedSequence: t.sequence,
      deferredFailedOperationId: t.operationId,
      deferredFailedBindingRevision: t.bindingRevision,
      deferredFailedAuthorizedBy: 'synthetic-operator',
      deferredFailedReason: 'Synthetic crash loop on the final attempt',
      ...overrides,
    });
    const snapshot = () => ({
      graph: sha(file),
      journal: JSON.stringify(journalTables(sidecar())),
    });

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
    const memoryFor = async (turn: string, content: string, execution: string, window = 20) => {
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
        contextWindowLength: window,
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
      return supplied.response as DeferredMemory;
    };
    const memoryRead = async (turn: string, content: string, execution: string, window = 20) =>
      texts(
        ((await (await memoryFor(turn, content, execution, window)).loadMemoryVariables({}))
          .chat_history ?? []) as BaseMessage[],
      );

    // ---------------------------------------------------------------------------------------------------------------
    // D1: claimed in-flight / failed turns are shown once (strong identity join).
    // ---------------------------------------------------------------------------------------------------------------
    const count = (lines: string[], text: string) => lines.filter((l) => l.includes(text)).length;

    it('D1 failed (exhausted) turn: human shown once and its journal final once; still pending/failed, never system context', async () => {
      installProvider('ok');
      await admit(1, 'exec-1');
      const memory = await memoryFor('turn-1', TEXT(1), 'exec-1');
      await memory.loadMemoryVariables({});
      await memory.saveContext({ input: TEXT(1) }, { output: 'Synthetic final answer one.' });
      await exhaustHead();
      expect((await ops('turn-1'))[0]).toMatchObject({ state: 'leased', generation: 4 });
      expect(await admit(2, 'exec-2')).toMatchObject({ status: 'queued' });
      const read = split(await memoryRead('turn-2', TEXT(2), 'exec-2'));
      expect(read.conversation.filter((l) => l.includes(TEXT(1)))).toEqual([`human:${TEXT(1)}`]);
      expect(count(read.conversation, 'Synthetic final answer one.')).toBe(1);
      expect(read.pending).toMatchObject({ failedSequences: [1] });
      expect(JSON.stringify(read.pending).includes(TEXT(1))).toBe(true);
      expect(read.system.some((l) => l.includes(TEXT(1)))).toBe(false);
    }, 300_000);

    it('D1 crashed initial attempt (journal leased, graph gen 1) and retry backoff: shown once each', async () => {
      const http = installProvider('ok');
      await admit(1);
      const crash = jest
        .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
        .mockRejectedValueOnce(new Error('synthetic crash'));
      expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
      crash.mockRestore();
      expect((await ops('turn-1'))[0]).toMatchObject({ state: 'leased', generation: 1 });
      expect(await admit(2, 'exec-a')).toMatchObject({ status: 'queued' });
      const crashed = split(await memoryRead('turn-2', TEXT(2), 'exec-a'));
      expect(count(crashed.conversation, TEXT(1))).toBe(1);
      expect(crashed.pending).toMatchObject({ failedSequences: [] });
      // Retryable provider failure on the resumed attempt -> fenced backoff (journal leased).
      minutes(30);
      http.set('503');
      expect(await work()).toMatchObject({ jobStatus: 'retry_scheduled' });
      expect(await admit(3, 'exec-b')).toMatchObject({ status: 'queued' });
      const backoff = split(await memoryRead('turn-3', TEXT(3), 'exec-b'));
      expect(count(backoff.conversation, TEXT(1))).toBe(1);
      expect(count(backoff.conversation, TEXT(2))).toBe(1);
    }, 300_000);

    it('D1 window 1, window 2 and wider; out-of-order commit; same text in distinct turns', async () => {
      installProvider('ok');
      const SAME = 'Synthetic identical text in two turns.';
      await admit(1, undefined, SAME);
      await admit(2, undefined, SAME);
      await exhaustHead(); // turn-1 failed (graph source written); turn-2 claimable
      expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 }); // turn-2 commits after
      expect(await admit(3, 'exec-w')).toMatchObject({ status: 'queued' });
      const wide = split(await memoryRead('turn-3', TEXT(3), 'exec-w', 20));
      // One copy per distinct turn: failed turn-1 once (journal), committed turn-2 once; admission order kept.
      expect(wide.conversation.filter((l) => l.includes(SAME))).toEqual([
        `human:${SAME}`,
        `human:${SAME}`,
      ]);
      const two = split(await memoryRead('turn-3', TEXT(3), 'exec-w', 2));
      expect(two.conversation).toEqual([`human:${SAME}`, `human:${SAME}`]);
      const one = split(await memoryRead('turn-3', TEXT(3), 'exec-w', 1));
      expect(one.conversation).toEqual([`human:${SAME}`]);
    }, 300_000);

    it('D1 fails closed: malformed, foreign, revoked, ambiguous or altered proofs keep both copies and never throw', async () => {
      installProvider('ok');
      await admit(1);
      await exhaustHead();
      expect(await admit(2, 'exec-p')).toMatchObject({ status: 'queued' });
      const history = historyModule;
      const spy = jest.spyOn(history, 'mergeHistory');
      await memoryRead('turn-2', TEXT(2), 'exec-p');
      expect(spy).toHaveBeenCalled();
      const call = spy.mock.calls[spy.mock.calls.length - 1]![0];
      const { selectHistory, contentHash, ...data } = call;
      spy.mockRestore();
      const shown = (mutate: (graph: Record<string, any>) => void) => {
        const copy = { ...structuredClone(data), selectHistory, contentHash };
        mutate(copy.namespaceGraph as unknown as Record<string, any>);
        const out = history.mergeHistory(copy);
        return out.messages.filter((m) => m.content === TEXT(1)).length;
      };
      const op1 = (g: Record<string, any>) =>
        g.automatic_operations_v1.operations.find((o: any) => o.identity?.turn === 'turn-1');
      const ep1 = (g: Record<string, any>) =>
        g.episodes.find((e: any) => e.uuid === op1(g).identity.sourceId);
      expect(shown(() => undefined)).toBe(1);
      const cases: Array<[string, (g: Record<string, any>) => void]> = [
        ['revoked/reassigned binding', (g) => (op1(g).identity.binding.revision += 1)],
        ['foreign actor', (g) => (op1(g).identity.actorReference = 'synthetic-other-actor')],
        ['foreign namespace', (g) => (op1(g).identity.namespace = 'synthetic-other-ns')],
        ['other turn', (g) => (op1(g).identity.turn = 'turn-9')],
        ['begin hash', (g) => (op1(g).beginCallHash = 'a'.repeat(64))],
        ['descriptor', (g) => (op1(g).descriptor.invocationDeadlineMs += 1)],
        ['content hash', (g) => (op1(g).identity.contentHash = 'b'.repeat(64))],
        ['terminal state', (g) => (op1(g).state = 'committed')],
        ['malformed identity', (g) => (op1(g).identity = null)],
        ['malformed op', (g) => (op1(g).attempts = 'x')],
        [
          'ambiguous duplicate op',
          (g) =>
            g.automatic_operations_v1.operations.push({
              ...structuredClone(op1(g)),
              operationId: '00000000-0000-4000-8000-0000000000aa',
            }),
        ],
        ['episode time', (g) => (ep1(g).reference_time = '2001-01-01T00:00:00.000Z')],
        ['episode provenance', (g) => (ep1(g).source_message_id = 'synthetic-other-message')],
        ['episode owner annotation', (g) => (ep1(g).attributes = {})],
        ['episode body', (g) => (ep1(g).content = `${TEXT(1)} altered`)],
        ['duplicate episode', (g) => g.episodes.push(structuredClone(ep1(g)))],
      ];
      for (const [name, mutate] of cases) {
        let n = -1;
        expect(() => (n = shown(mutate))).not.toThrow();
        // plan087 R89 (deliberate): a graph copy attributed to another binding revision of this actor is withheld from
        // the current binding (identity boundary after reassignment); the journal copy stays exactly once.
        expect([name, n]).toEqual([name, name === 'revoked/reassigned binding' ? 1 : 2]);
      }
    }, 300_000);

    // ---------------------------------------------------------------------------------------------------------------
    // D2: Resolve Retired Binding Failed Turn.
    // ---------------------------------------------------------------------------------------------------------------
    type Ref = { bindingId: string; revision: number; subjectId: string; fingerprint: string };
    type RTurn = Turn & {
      historicalBinding: Ref | null;
      historicalBindingProven: boolean;
      retiredBindingEligible: boolean;
      retiredBindingBlockedBy: string | null;
    };
    const inspectR = async () =>
      (await admin('deferredInspectFailed')) as {
        turns: RTurn[];
        countedTowardLimit: number;
        currentBinding: Ref | null;
      };
    const refParams = (prefix: string, ref: Ref) => ({
      [`${prefix}BindingId`]: ref.bindingId,
      [`${prefix}Revision`]: ref.revision,
      [`${prefix}SubjectId`]: ref.subjectId,
      [`${prefix}Fingerprint`]: ref.fingerprint,
    });
    const retiredParams = (t: RTurn, current: Ref, overrides: Record<string, unknown> = {}) => ({
      deferredFailedTurn: t.turn,
      deferredFailedSequence: t.sequence,
      deferredFailedOperationId: t.operationId,
      ...refParams('deferredRetiredHistorical', t.historicalBinding!),
      ...refParams('deferredRetiredCurrent', current),
      deferredFailedAuthorizedBy: 'synthetic-operator',
      deferredFailedReason: 'Failed turns from before the binding reassignment',
      ...overrides,
    });
    const reassign = async (expectedRevision: number) => {
      const time = new Date().toISOString();
      const subject = await store.addEntity({
        group_id: seed.binding.namespace,
        name: `Other synthetic human ${expectedRevision}`,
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
      return store.automaticBindingCommand!({
        action: 'reassign',
        namespace: seed.binding.namespace,
        bindingId: seed.binding.bindingId,
        expectedRevision,
        subjectId: subject.uuid,
        authorizedBy: 'synthetic-reviewer',
        reason: 'Synthetic reassignment',
      } as never);
    };

    it('D2 four failed under revision 1 -> reassign -> inspect metadata -> explicit retired resolve of one -> new admission; no old fact/source leak', async () => {
      const http = installProvider('ok');
      for (const n of [1, 2, 3, 4]) await admit(n);
      for (let i = 0; i < 4; i += 1) await exhaustHead();
      const graphBeforeReassign = await freshGraph();
      await reassign(1);
      // The R87 blocker reproduced: the new binding is refused admission and Resolve Failed Turn cannot help.
      await expect(admit(5)).rejects.toThrow();
      const listed = await inspectR();
      expect(listed.countedTowardLimit).toBe(4);
      expect(listed.currentBinding).toMatchObject({
        bindingId: seed.binding.bindingId,
        revision: 2,
      });
      const current = listed.currentBinding!;
      expect(
        listed.turns.map((t) => [
          t.turn,
          t.blockedBy,
          t.retiredBindingEligible,
          t.retiredBindingBlockedBy,
        ]),
      ).toEqual([1, 2, 3, 4].map((n) => [`turn-${n}`, 'binding_mismatch', true, null]));
      const target = listed.turns[0]!;
      expect(target.historicalBinding).toEqual((await ops('turn-1'))[0]!.identity.binding);
      expect(target.historicalBindingProven).toBe(true);
      expect(JSON.stringify(listed).includes(TEXT(1))).toBe(false);
      const unchanged = snapshot();
      expect(
        await admin(
          'deferredResolveFailed',
          resolveParams(target, { deferredFailedBindingRevision: 2 }),
        ),
      ).toEqual({ ok: false, stage: 'check', reason: 'binding_mismatch' });
      expect(snapshot()).toEqual(unchanged);

      const tablesBefore = journalTables(sidecar());
      const result = await admin('deferredResolveRetiredFailed', retiredParams(target, current));
      expect(result).toMatchObject({
        ok: true,
        resolved: 'cancelled',
        replay: false,
        sequence: 1,
        turn: 'turn-1',
        operationId: target.operationId,
        sourceId: target.sourceId,
        durable: true,
        acceptedCoverage: 'none',
        sourcePreserved: true,
        historicalSourceProvenance: 'unchanged',
        pending: 'excluded',
        operatorAudit: {
          action: 'resolve_retired_binding_failed_turn',
          authorizedBy: 'synthetic-operator',
          historicalBinding: target.historicalBinding,
          currentBinding: current,
        },
      });
      expect(JSON.stringify(result).includes(TEXT(1))).toBe(false);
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
      expect(jobs(tablesAfter.job!)).toEqual(['cancelled', 'failed', 'failed', 'failed']);
      // Graph: only turn-1's op became cancelled; identity (historical binding), source episode and provenance unchanged.
      const graphAfter = await freshGraph();
      expect(graphAfter.episodes).toEqual(graphBeforeReassign.episodes);
      expect(graphAfter.edges).toEqual(graphBeforeReassign.edges);
      const [resolved] = await ops('turn-1');
      expect(resolved).toMatchObject({ state: 'cancelled', generation: 4 });
      expect(resolved!.identity.binding).toEqual(target.historicalBinding);
      for (const n of [2, 3, 4]) expect((await ops(`turn-${n}`))[0]!.state).toBe('leased');

      // Capacity: exactly one new admission under the current binding; the old turn is never revived.
      expect(await admit(5, 'exec-new5')).toMatchObject({ status: 'queued' });
      await expect(admit(6)).rejects.toThrow();
      expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 });
      expect(http.calls).toBe(1);
      expect((await ops('turn-1'))[0]).toEqual(resolved);
      const [fresh] = await ops('turn-5');
      expect(fresh!.identity.binding).toEqual(current);
      // Knowledge: no old turn produced a fact/claim; the current subject has no edge sourced from old turns.
      const oldSources = new Set(
        [1, 2, 3, 4].map(
          (n) => graphBeforeReassign.episodes.find((e) => e.content === TEXT(n))!.uuid,
        ),
      );
      for (const edge of graphAfter.edges)
        expect((edge.episodes ?? []).some((uuid: string) => oldSources.has(uuid))).toBe(false);
      // Repeat: idempotent replay, nothing written.
      const done = snapshot();
      expect(
        await admin('deferredResolveRetiredFailed', retiredParams(target, current)),
      ).toMatchObject({
        ok: true,
        replay: true,
      });
      expect(snapshot()).toEqual(done);
      // Inspect lists it as operator-resolved.
      expect((await inspectR()).turns[0]).toMatchObject({
        jobState: 'cancelled',
        resolvedByOperator: true,
      });
    }, 600_000);

    it('D2 refusals leave both stores byte-equal: wrong current/historical/foreign, live, queued, committed, current-binding job, revoked', async () => {
      installProvider('ok');
      await admit(1);
      await exhaustHead();
      await reassign(1);
      const listed = await inspectR();
      const current = listed.currentBinding!;
      const target = listed.turns[0]!;
      const refused = async (
        params: Record<string, unknown>,
        expected: Record<string, unknown>,
      ) => {
        const before = snapshot();
        await expect(admin('deferredResolveRetiredFailed', params)).resolves.toEqual(expected);
        expect(snapshot()).toEqual(before);
      };
      const check = (reason: string) => ({ ok: false, stage: 'check', reason });
      const H = target.historicalBinding!;
      await refused(
        retiredParams(target, current, { deferredFailedAuthorizedBy: '' }),
        check('invalid_input'),
      );
      await refused(
        retiredParams(target, current, { deferredFailedReason: ' ' }),
        check('invalid_input'),
      );
      await refused(
        retiredParams(target, { ...current, revision: 1 }),
        check('current_binding_changed'),
      );
      await refused(
        retiredParams(target, { ...current, fingerprint: 'c'.repeat(64) }),
        check('current_binding_changed'),
      );
      await refused(
        retiredParams(target, { ...current, subjectId: H.subjectId }),
        check('current_binding_changed'),
      );
      await refused(
        retiredParams(target, current, { deferredRetiredHistoricalFingerprint: 'd'.repeat(64) }),
        check('historical_binding_unproven'),
      );
      await refused(
        retiredParams(target, current, { deferredRetiredHistoricalSubjectId: current.subjectId }),
        check('historical_binding_unproven'),
      );
      // Historical = current reference: not a retired binding (Resolve Failed Turn is the path for current jobs).
      await refused(
        retiredParams(target, current, refParams('deferredRetiredHistorical', current)),
        check('historical_binding_unproven'),
      );
      await refused(
        retiredParams(target, current, { deferredFailedSequence: 2 }),
        check('sequence_mismatch'),
      );
      await refused(
        retiredParams(target, current, {
          deferredFailedOperationId: '00000000-0000-4000-8000-000000000000',
        }),
        check('operation_mismatch'),
      );
      await refused(
        retiredParams(target, current, { deferredFailedActorReference: 'synthetic-other-actor' }),
        check('binding_inactive'),
      );
      // A job admitted under the CURRENT binding is never resolvable through the retired mode.
      await admit(2);
      await refused(
        retiredParams(target, current, { deferredFailedTurn: 'turn-2', deferredFailedSequence: 2 }),
        check('job_not_failed'),
      );
      const crash = jest
        .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
        .mockRejectedValue(new Error('synthetic crash'));
      for (let generation = 1; generation <= 4; generation += 1) {
        expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
        minutes(30);
      }
      expect(await work()).toMatchObject({ jobStatus: 'exhausted', generation: 4 });
      crash.mockRestore();
      const own = (await inspectR()).turns.find((t) => t.turn === 'turn-2')!;
      expect(own).toMatchObject({
        eligible: true,
        retiredBindingEligible: false,
        retiredBindingBlockedBy: 'binding_current_use_resolve_failed_turn',
      });
      await refused(
        retiredParams(own, current, refParams('deferredRetiredHistorical', H)),
        check('binding_mismatch'),
      );
      // Committed and live: turn-3 committed; turn-4 claimed with a live lease.
      await admit(3);
      expect(await work()).toMatchObject({ jobStatus: 'committed', generation: 1 });
      await refused(
        retiredParams(target, current, { deferredFailedTurn: 'turn-3', deferredFailedSequence: 3 }),
        check('job_not_failed'),
      );
      await admit(4);
      const live = jest
        .spyOn(store, 'prepareAutonomousPersonalCaptureProviderV4')
        .mockRejectedValueOnce(new Error('synthetic crash'));
      expect(await work()).toMatchObject({ jobStatus: 'unconfirmed' });
      live.mockRestore();
      await refused(
        retiredParams(target, current, { deferredFailedTurn: 'turn-4', deferredFailedSequence: 4 }),
        check('job_not_failed'),
      );
      // Journal: a retired receipt cannot pass through the current-binding method, and vice versa (rows byte-equal).
      const rows = JSON.stringify(journalTables(sidecar()));
      const policy = (journalTables(sidecar()).request as unknown[][])[0]![4] as string;
      const canonicalJson = (v: unknown): string =>
        Array.isArray(v)
          ? `[${v.map(canonicalJson).join(',')}]`
          : v !== null && typeof v === 'object'
            ? `{${Object.keys(v)
                .sort()
                .map(
                  (k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`,
                )
                .join(',')}}`
            : JSON.stringify(v);
      const forged = canonicalJson({
        sourceId: target.sourceId,
        operationId: target.operationId,
        cancelledReceipt: {},
        policy,
        operatorAudit: {
          action: 'resolve_retired_binding_failed_turn',
          historicalBinding: H,
          currentBinding: current,
          namespace: seed.request.namespace,
          issuer: seed.request.issuer,
          actorReference: seed.request.actorReference,
          turn: 'turn-1',
          sequence: 1,
          operationId: target.operationId,
        },
      });
      expect(journalCall(sidecar(), 'resolve', 'turn-1', { receipt: forged })).toMatchObject({
        ok: false,
        error: 'resolve receipt',
      });
      expect(JSON.stringify(journalTables(sidecar()))).toBe(rows);
      // Revoked: the retired mode refuses (no active current binding).
      await store.automaticBindingCommand!({
        action: 'revoke',
        namespace: seed.binding.namespace,
        bindingId: seed.binding.bindingId,
        expectedRevision: 2,
        authorizedBy: 'synthetic-reviewer',
        reason: 'Synthetic revocation',
      } as never);
      await refused(retiredParams(target, current), check('binding_inactive'));
      expect((await ops('turn-1'))[0]!.state).toBe('leased');
    }, 600_000);

    it('D2 lost ACK: graph commit then crash; different audit refused; current revision change between holds refused then repaired; repeats no-op', async () => {
      installProvider('ok');
      await admit(1);
      await exhaustHead();
      await reassign(1);
      let listed = await inspectR();
      const target = listed.turns[0]!;
      const current2 = listed.currentBinding!;
      const read = GraphologyStorage.prototype.readDeferredOwnedSnapshotV1;
      // Hold 3 sees a binding change made after the graph commit (current revision changes between holds).
      let reassignedBetween = false;
      const spy = jest
        .spyOn(GraphologyStorage.prototype, 'readDeferredOwnedSnapshotV1')
        .mockImplementation(async function (this: GraphologyStorage, fn, options) {
          if (
            (options as { operation?: string }).operation === 'deferred_retired_resolve_confirm' &&
            !reassignedBetween
          ) {
            reassignedBetween = true;
            spy.mockRestore();
            await reassign(2);
          }
          return read.call(this, fn as never, options as never) as never;
        });
      expect(await admin('deferredResolveRetiredFailed', retiredParams(target, current2))).toEqual({
        ok: false,
        stage: 'journal',
        reason: 'current_binding_changed',
      });
      const [graphCancelled] = await ops('turn-1');
      expect(graphCancelled!.state).toBe('cancelled');
      expect((journalTables(sidecar()).job as unknown[][])[0]![2]).toBe('failed');
      listed = await inspectR();
      const current3 = listed.currentBinding!;
      expect(current3.revision).toBe(3);
      expect(listed.turns[0]).toMatchObject({
        historicalBindingProven: true,
        retiredBindingBlockedBy: 'graph_resolved_journal_pending',
      });
      // The stale current reference is refused before any write.
      const pending = snapshot();
      expect(await admin('deferredResolveRetiredFailed', retiredParams(target, current2))).toEqual({
        ok: false,
        stage: 'check',
        reason: 'current_binding_changed',
      });
      // A different audit cannot complete it.
      expect(
        await admin(
          'deferredResolveRetiredFailed',
          retiredParams(target, current3, { deferredFailedReason: 'Other reason' }),
        ),
      ).toEqual({ ok: false, stage: 'graph', reason: 'graph_resolved_with_different_audit' });
      expect(snapshot()).toEqual(pending);
      // Crash after the graph replay (lost ACK) with the fresh current reference, then the same request completes.
      const crash = jest
        .spyOn(GraphologyStorage.prototype, 'readDeferredOwnedSnapshotV1')
        .mockImplementation(async function (this: GraphologyStorage, fn, options) {
          if ((options as { operation?: string }).operation === 'deferred_retired_resolve_confirm')
            throw new Error('synthetic crash before journal resolution');
          return read.call(this, fn as never, options as never) as never;
        });
      await expect(
        admin('deferredResolveRetiredFailed', retiredParams(target, current3)),
      ).rejects.toThrow('synthetic crash before journal resolution');
      crash.mockRestore();
      expect(snapshot()).toEqual(pending);
      const recovered = await admin(
        'deferredResolveRetiredFailed',
        retiredParams(target, current3),
      );
      expect(recovered).toMatchObject({ ok: true, replay: false, resolved: 'cancelled' });
      expect(recovered.terminalReceipt).toEqual(graphCancelled!.terminalReceipt);
      expect((recovered.operatorAudit as { currentBinding: unknown }).currentBinding).toEqual(
        current3,
      );
      expect((await ops('turn-1'))[0]).toEqual(graphCancelled);
      const done = snapshot();
      expect(await admin('deferredResolveRetiredFailed', retiredParams(target, current3))).toEqual({
        ...recovered,
        replay: true,
      });
      expect(snapshot()).toEqual(done);
      // Duplicate final claims nothing: no worker claim, no provider call.
      expect(await work()).toMatchObject({ jobStatus: 'no_claim' });
    }, 600_000);
  },
);
