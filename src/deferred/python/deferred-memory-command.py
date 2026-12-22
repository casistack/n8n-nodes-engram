"""PRIVATE LAB (plan064 R34): producer-host-bound, fresh-policy-gated start/read/history/finish/finish_batch over
journal FORMAT 5 (format 4 rules + atomic final+audit turn batch). Exit 1 with {'ok':False} on any error.
R35 framing: every existing operation keeps the original 1 MiB stdin cap. Only 'finish_batch' may use the larger
BATCH_CAP, and only when stdin starts with the fixed selector line; the selector and the operation must agree both ways.
BATCH_CAP is the worst-case JSON transport size of the journal's own logical limits: every UTF-8 byte of the final and of
all audit envelopes may be escaped to at most 6 bytes by JSON.stringify (control chars -> \\u00XX), plus a fixed 64 KiB for
authority/host/event/policy/framing (each field is itself bounded to <= 512 bytes or 64 hex chars).

plan068 R42 'sequence': ONE interpreter runs a FIXED, whitelisted pair of the existing bound operations that the caller
issues back-to-back under the SAME graph lock and the SAME checked graph snapshot, with ONE shared identity
(filename/authority/event/invocation/digest/host/fresh policy). Only ('start','read') and ('read','history') are
accepted. Each step is the UNCHANGED bound method in its OWN transaction(s), exactly as when it was its own process; the
strict format-5 probe (version, schema text, owner, foreign_key_check, obligations) and the WAL-mode check are re-run
before every step after the first (the first is probed by the JournalV5 open, as before). The first failing step stops
the sequence (later steps never run) and is reported as {'ok':False,'failedStep':i}. Ordinary 1 MiB cap, no selector.

plan069 R43 per-step budget: the reviewed R15 contract bounds every journal subprocess (= one bound operation) by
min(5000 ms, remaining deadline). The caller keeps the aggregate min(n x 5000, remaining) subprocess timeout; in addition
each sequence step is now bounded by STEP_BUDGET_S, measured from process exec for step 0 (as a separate process was) and
from the start of the step (before its re-probe) for later steps. On overrun a watchdog thread hard-exits the process
with no output (os._exit), exactly like the former per-process kill: SQLite discards any uncommitted step transaction,
an already-committed earlier step stays committed, and the caller sees an UNOBSERVABLE failure (journalStep null =>
'outcome unknown' on start,read; 'rejected' with no grant on read,history). A thread is used (not SIGALRM) because the
sqlite3 module releases the GIL while blocked, whereas a Python signal handler would only run after the C call returns.
Ordinary (non-sequence) operations are unchanged."""
import os
import threading
import time
_T0 = time.monotonic()
import json  # noqa: E402
import sys  # noqa: E402
import deferred_journal_v5 as v5  # noqa: E402
from dispatch import open_journal as JournalV5, probe

ORDINARY_CAP = 1048576
SELECTOR = b'ENGRAM-LAB-FINISH-BATCH-V1\n'
BATCH_CAP = 6 * (v5.MAX_AGGREGATE + v5.MAX_FINAL) + 65536  # = 5177344 bytes (finite; derived, not configurable)
SEQUENCES = {('start', 'read'): ({'operation'}, {'operation'}), ('read', 'history'): ({'operation'}, {'operation', 'limit'})}
SEQUENCE_KEYS = {'operation', 'filename', 'authority', 'event', 'invocation', 'digest', 'host', 'policy', 'steps'}
STEP_BUDGET_S = 5.0  # = the former per-journal-subprocess cap (R15: min(5000 ms, remaining)); fixed, not configurable
OVERRUN_EXIT = 124


def _exec_elapsed():
    """Seconds since this process was exec'd (kernel start time, 10 ms ticks); falls back to time since module start."""
    try:
        with open('/proc/self/stat') as f:
            s = f.read()
        start = int(s[s.rindex(')') + 2:].split()[19]) / os.sysconf('SC_CLK_TCK')
        elapsed = time.clock_gettime(time.CLOCK_BOOTTIME) - start
        return max(elapsed, time.monotonic() - _T0)
    except Exception:
        return time.monotonic() - _T0


class _StepWatchdog:
    def __init__(self):
        self._timer = None

    def arm(self, seconds):
        self.disarm()
        if seconds <= 0:
            os._exit(OVERRUN_EXIT)
        t = threading.Timer(seconds, os._exit, (OVERRUN_EXIT,))
        t.daemon = True
        t.start()
        self._timer = t

    def disarm(self):
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None


def run(j, op, x):
    a, e, inv, d, h, r = x['authority'], x['event'], x['invocation'], x['digest'], x['host'], x['policy']
    if op == 'start':
        return {'started': j.start_bound(a, e, inv, d, h, r)}
    if op == 'read':
        return j.read_bound(a, e, inv, d, h, r)
    if op == 'history':
        return j.history_bound(a, e, inv, d, h, r, x['limit'])
    if op == 'finish':
        return j.finish_bound(a, e, inv, d, h, r, x['text'])
    if op == 'resolve':
        return j.resolve_source_bound(a, e, h, r, d, x['claim'])
    if op == 'finish_batch':
        return j.finish_batch_bound(a, e, inv, d, h, r, x['text'], x['audits'], x['skipped'])
    raise ValueError('unknown command')


def sequence_steps(x):
    steps = x.get('steps')
    if set(x) != SEQUENCE_KEYS or not isinstance(steps, list) or not all(isinstance(s, dict) for s in steps):
        raise ValueError('command framing')
    names = tuple(s.get('operation') for s in steps)
    if names not in SEQUENCES or any(set(s) != keys for s, keys in zip(steps, SEQUENCES[names])):
        raise ValueError('command framing')
    return steps


def sequence(x, steps):
    """Returns (results, failed_step). Never raises: framing was validated before. A step overrun never returns."""
    dog = _StepWatchdog()
    dog.arm(STEP_BUDGET_S - _exec_elapsed())  # step 0 (incl. open + probe) as one separate process was
    try:
        try:
            j = JournalV5(x['filename'], x['authority']['store'])
        except Exception:  # identical to the first operation failing to open/probe in its own process
            return None, 0
        results = []
        try:
            for i, s in enumerate(steps):
                try:
                    if i:
                        dog.arm(STEP_BUDGET_S)  # fresh per-step budget, covering the re-probe
                        probe(x['filename'], x['authority']['store'])
                        if j.db.execute('PRAGMA journal_mode').fetchone() != ('wal',):
                            raise ValueError('journal mode mismatch')
                    results.append(run(j, s['operation'], dict(x, **s)))
                except Exception:
                    return None, i
            return results, None
        finally:
            j.close()
    finally:
        dog.disarm()


try:
    prefix = sys.stdin.buffer.read(len(SELECTOR))
    batch = prefix == SELECTOR
    body = (sys.stdin.buffer.read(BATCH_CAP + 1) if batch
            else prefix + sys.stdin.buffer.read(ORDINARY_CAP + 1 - len(prefix)))
    if len(body) > (BATCH_CAP if batch else ORDINARY_CAP):
        raise ValueError('command capacity')
    x = json.loads(body)
    if not isinstance(x, dict) or (x.get('operation') == 'finish_batch') != batch:
        raise ValueError('command framing')
    if x['operation'] == 'sequence':
        steps = sequence_steps(x)
        results, failed = sequence(x, steps)
        if failed is not None:
            print(json.dumps({'ok': False, 'failedStep': failed}))
            sys.exit(1)
        print(json.dumps({'ok': True, 'result': {'steps': results}}, ensure_ascii=False))
        sys.exit(0)
    j = JournalV5(x['filename'], x['authority']['store'])
    try:
        print(json.dumps({'ok': True, 'result': run(j, x['operation'], x)}, ensure_ascii=False))
    finally:
        j.close()
except Exception:
    print(json.dumps({'ok': False}))
    sys.exit(1)
