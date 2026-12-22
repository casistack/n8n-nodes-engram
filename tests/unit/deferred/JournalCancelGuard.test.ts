/**
 * R84 regression (R9 / R83 F4): format-5 Journal.cancel must never rewrite a committed job nor revoke a live
 * worker lease. Queued jobs still cancel and unblock the successor. Synthetic store, mocked provider, no network.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { IExecuteFunctions } from 'n8n-workflow';
import { admitDeferredStore } from '../../../src/deferred/DeferredAdmission';
import { admitDeferredCapture, runDeferredWorker } from '../../../src/deferred/DeferredCapture';
import { GraphologyStorage } from '../../../src/storage/GraphologyStorage';
import { DEFERRED_SIDECAR_SUFFIX } from '../../../src/storage/DeferredSidecarGuard';
import {
  nativeAutonomousPersonalCaptureContext,
  seedAutonomousPersonalCaptureSubject,
  type AutonomousPersonalCaptureSeed,
} from '../../helpers/autonomousPersonalCaptureBackend';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../../helpers/deferredFixtures';

const PYDIR = join(__dirname, '../../../src/deferred/python');
const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;

const okBody = (init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
  const prompt = JSON.parse(body.messages[1]!.content) as { units: Array<{ unitId: string }> };
  return JSON.stringify({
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
  });
};

type Jobs = { ok: boolean; error?: string; jobs: Array<[number, string, string]> };

/** Calls the shipped JournalV5.cancel for `event` (optionally with a clock offset) and dumps job states. */
function cancel(file: string, event: string, offsetMs = 1): Jobs {
  const script = `
import sys,json,sqlite3
sys.path.insert(0,${JSON.stringify(PYDIR)})
from deferred_journal_v5 import JournalV5
f,ev,off=sys.argv[1],sys.argv[2],int(sys.argv[3])
d=sqlite3.connect('file:'+f+'?mode=ro',uri=True)
store=d.execute('SELECT store FROM owner').fetchone()[0];last=d.execute('SELECT last_ms FROM worker_clock').fetchone()[0]
auth=json.loads(d.execute('SELECT authority FROM source WHERE event=?',(ev,)).fetchone()[0]);d.close()
out={'ok':True}
j=JournalV5(f,store)
try:
    j.cancel(auth,ev,last+off)
except ValueError as e:
    out={'ok':False,'error':str(e)}
j.close()
d=sqlite3.connect('file:'+f+'?mode=ro',uri=True)
out['jobs']=[list(r) for r in d.execute('SELECT s.seq,s.event,j.state FROM source s JOIN job j USING(stream,seq) ORDER BY s.seq')];d.close()
print(json.dumps(out))`;
  const r = spawnSync(TEST_PYTHON!, ['-I', '-B', '-c', script, file, event, String(offsetMs)], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Jobs;
}

describeWithPython('R84 format-5 cancel guard', () => {
  let root: string;
  let file: string;
  let store: GraphologyStorage;
  let seed: AutonomousPersonalCaptureSeed;

  beforeEach(async () => {
    root = tempRoot('engram-r84-cancel-');
    file = join(root, 'store.json');
    store = new GraphologyStorage(file);
    await store.initialize();
    seed = await seedAutonomousPersonalCaptureSubject(store);
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      async (_i, init) =>
        new Response(okBody(init), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ctx = (role: 'capture' | 'worker', turn: string, content: string): IExecuteFunctions => {
    const c = nativeAutonomousPersonalCaptureContext(seed, {
      executionId: `execution:${role}`,
      workflowId: 'workflow:deferred',
      instanceId: 'instance:deferred',
      deadlineMs: 30_000,
      content,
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

  it('queued cancel unblocks the successor; cancel of a committed job is refused and leaves it committed', async () => {
    await admitDeferredCapture(
      ctx('capture', 'turn-1', 'I prefer concise explanations.'),
      store,
      await admitted(),
    );
    await admitDeferredCapture(
      ctx('capture', 'turn-2', 'I live in Lisbon.'),
      store,
      await admitted(),
    );
    const first = cancel(sidecar(), 'turn-1');
    expect(first).toMatchObject({ ok: true });
    const next = await runDeferredWorker(
      ctx('worker', 'turn-2', 'I live in Lisbon.'),
      store,
      await admitted(),
    );
    expect(next).toMatchObject({ jobStatus: 'committed' });
    const refused = cancel(sidecar(), 'turn-2');
    expect(refused).toMatchObject({ ok: false, error: 'cancel refused: job committed' });
    expect(refused.jobs.map((j) => j[2])).toEqual(['cancelled', 'committed']);
    expect(cancel(sidecar(), 'turn-1')).toMatchObject({ ok: true }); // idempotent
  }, 60_000);

  it('cancel of a job under a live worker lease is refused; after lease expiry it cancels', async () => {
    await admitDeferredCapture(
      ctx('capture', 'turn-1', 'I prefer concise explanations.'),
      store,
      await admitted(),
    );
    jest
      .spyOn(store, 'completeAutonomousPersonalCaptureForNativeV4')
      .mockRejectedValueOnce(new Error('simulated crash before commit'));
    await runDeferredWorker(
      ctx('worker', 'turn-1', 'I prefer concise explanations.'),
      store,
      await admitted(),
    ).catch(() => undefined); // crash outcome itself is covered elsewhere; only the journal lease matters here
    const live = cancel(sidecar(), 'turn-1');
    expect(live).toMatchObject({ ok: false, error: 'cancel refused: live worker lease' });
    expect(live.jobs.map((j) => j[2])).toEqual(['leased']);
    const expired = cancel(sidecar(), 'turn-1', 90_001); // journal lease is 90 s; virtual journal clock only
    expect(expired).toMatchObject({ ok: true });
    expect(expired.jobs.map((j) => j[2])).toEqual(['cancelled']);
  }, 60_000);
});
