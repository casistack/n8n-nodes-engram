import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { verifyDeferredPython, type VerifiedDeferredPython } from '../../../src/deferred';
import {
  JOURNAL_RELAY_SOURCE,
  openJournalSession,
  STEP_CAP_MS,
  type JournalStepError,
} from '../../../src/deferred/JournalSession';
import { PYTHON_SKIP_REASON, tempRoot, TEST_PYTHON } from '../../helpers/deferredFixtures';

const describeWithPython = PYTHON_SKIP_REASON ? describe.skip : describe;

const AUTH = {
  store: 'a'.repeat(64),
  namespace: 'ns',
  issuer: 'iss',
  actor: 'act',
  bindingId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  subjectId: '22222222-2222-4222-8222-222222222222',
  fingerprint: 'c'.repeat(64),
};
const common = (filename: string) => ({
  filename,
  authority: AUTH,
  event: 'ev1',
  invocation: null,
  digest: 'd'.repeat(64),
  host: { workflow: 'wf', execution: 'ex', instance: 'in' },
  policy: 'f'.repeat(64),
});
const READ = [{ operation: 'read' }];
const errOf = (fn: () => unknown): JournalStepError | null => {
  try {
    fn();
  } catch (error) {
    return error as JournalStepError;
  }
  return null;
};
const procState = (pid: number): string => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
  } catch {
    return 'gone';
  }
};
const terminated = (pid: number | null): boolean =>
  pid !== null && ['Z', 'X', 'gone'].includes(procState(pid));
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

describeWithPython('journal session (TS port of the qualified c23 transport)', () => {
  let root: string;
  let python: VerifiedDeferredPython;
  let cpuStub: string;
  let spinStub: string;
  const mainKills: unknown[] = [];
  const realKill = process.kill;

  beforeAll(() => {
    root = tempRoot('engram-journal-session-');
    python = verifyDeferredPython(TEST_PYTHON!);
    cpuStub = path.join(root, 'cpu.py');
    fs.writeFileSync(
      cpuStub,
      'import signal,sys\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nfor line in sys.stdin.buffer:\n    while True:\n        pass\n',
    );
    spinStub = path.join(root, 'spin.py');
    fs.writeFileSync(
      spinStub,
      'import signal\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nwhile True:\n    pass\n',
    );
    process.kill = ((pid: number, signal?: string | number) => {
      mainKills.push({ pid, signal });
      return realKill.call(process, pid, signal);
    }) as typeof process.kill;
  });
  afterAll(() => {
    process.kill = realKill;
    fs.rmSync(root, { recursive: true, force: true });
  });
  afterEach(() => expect(mainKills).toEqual([]));

  it('keeps the qualified step cap', () => {
    expect(STEP_CAP_MS).toBe(5000);
  });

  it('runs the packaged session script: a fresh journal is refused at step 0, finish confirms an orderly close', () => {
    const session = openJournalSession({ python });
    const error = errOf(() =>
      session.runChain(common(path.join(root, 'fresh.sqlite')), READ, performance.now() + 20000),
    );
    expect(error?.journalStep).toBe(0);
    session.finish(performance.now() + 2000);
    expect(session.termination).toBe('closed');
    expect(terminated(session.pid)).toBe(true);
  });

  it('refuses unknown chains and malformed common fields without sending anything', () => {
    const session = openJournalSession({ python });
    expect(
      errOf(() =>
        session.runChain(common('/x'), [{ operation: 'finish' }], performance.now() + 1000),
      )?.journalStep,
    ).toBeNull();
    expect(
      errOf(() => session.runChain({ filename: '/x' }, READ, performance.now() + 1000))
        ?.journalStep,
    ).toBeNull();
    expect(session.state).toBe('open');
    session.finish(performance.now() + 2000);
    expect(session.termination).toBe('closed');
  });

  it('kills an overrunning step at the deadline bound and confirms termination before returning', () => {
    const session = openJournalSession({ python, command: cpuStub });
    const started = performance.now();
    const error = errOf(() => session.runChain(common('/x'), READ, performance.now() + 400));
    const elapsed = performance.now() - started;
    expect(error?.journalStep).toBeNull();
    expect(session.state).toBe('closed');
    expect(['closed', 'abandoned_before_spawn']).toContain(session.termination);
    expect(elapsed).toBeLessThan(400 + 1500);
    if (session.pid !== null) expect(terminated(session.pid)).toBe(true);
  });

  it('abandons a relay that never boots: no child can ever be spawned', () => {
    const marker = path.join(root, 'spawned');
    const slow =
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);\n' +
      JOURNAL_RELAY_SOURCE.replace(
        'try { child = spawn(',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); try { child = spawn(`,
      );
    const session = openJournalSession({ python, command: cpuStub, relaySource: slow });
    const error = errOf(() => session.runChain(common('/x'), READ, performance.now() + 200));
    expect(error?.journalStep).toBeNull();
    expect(session.termination).toBe('abandoned_before_spawn');
    sleep(1500);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('confirms a dead relay child through the pidfd reaper, never a bare PID kill', () => {
    const dying = JOURNAL_RELAY_SOURCE.replace(
      'Atomics.store(s, STATE, SPAWNED); bump();',
      "Atomics.store(s, STATE, SPAWNED); bump(); child.removeAllListeners('exit'); setTimeout(() => process.exit(7), 150);",
    );
    expect(dying).not.toBe(JOURNAL_RELAY_SOURCE);
    const session = openJournalSession({ python, command: spinStub, relaySource: dying });
    sleep(600);
    const pid = session.pid;
    expect(pid).not.toBeNull();
    expect(terminated(pid)).toBe(false);
    session.finish(performance.now() + 300);
    expect(session.termination).toBe('dead_relay_reaper');
    expect(terminated(pid)).toBe(true);
  });

  it('refuses before any thread or process exists when the interpreter is not a verified token', () => {
    const forged = { ...python } as VerifiedDeferredPython;
    expect(() => openJournalSession({ python: forged })).toThrow(/python_not_verified/);
  });
});
