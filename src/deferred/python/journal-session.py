"""plan073 R48 PRIVATE LAB: per-hold journal SESSION over the UNCHANGED format-5 journal (deferred_journal_v5.py, c18).

One interpreter is started BEFORE the graph lock is taken (start-up + imports only; no journal file is touched until the
first request). Inside the hold the parent sends one request per journal STEP; the parent bounds every step from the
outside (min(5000 ms, remaining deadline), then SIGKILL and a confirmed reap before it returns), and the session exits
(and is reaped) before the parent releases the graph lock. The session is never reused across holds or executions.

Steps run the EXACT R43 bound methods with the EXACT R42/R43 sequence semantics:
* a CHAIN is one of the fixed whitelisted groups ('resolve',), ('start','read'), ('read','history'), ('read',) -- the same
  groups c20 ran as separate processes (resolve; start,read; read,history; consume read);
* step 0 of a chain opens a fresh JournalV5 (create-if-missing + strict probe_format5 + WAL check), exactly like a new
  R43 process; every later step re-runs probe_format5 and the WAL check before it runs; each bound method keeps its own
  transaction(s);
* a failing step closes the chain's connection and is reported as {'seq':n,'ok':False}; later steps of the chain are
  refused (the parent never sends them);
* the connection is closed after the last step of every chain (as the R43 process closed it on exit).
Writes other than 'start' (finish, finish_batch, admission, worker) are NOT accepted here; they stay in the R43 command.

Framing: one JSON object per line on stdin (<= 1 MiB = the R43 ORDINARY_CAP), one reply line on stdout (<= 4 MiB = the
R43 per-step maxBuffer). Any framing/protocol violation, a reply that cannot be encoded as strict UTF-8, or an oversize
reply exits with no reply (os._exit), which the parent maps to UNOBSERVABLE (journalStep null) exactly like an R43
crash/kill. The R43 in-process per-step watchdog is kept as defense in depth (the parent bound is authoritative)."""
import os
import threading
import time
import json  # noqa: E402
import sys  # noqa: E402
import deferred_journal_v5 as v5  # noqa: E402
from dispatch import open_journal as JournalV5, probe  # noqa: E402

ORDINARY_CAP = 1048576
REPLY_CAP = 4194304
STEP_BUDGET_S = 5.0
OVERRUN_EXIT = 124
PROTOCOL_EXIT = 125
CHAINS = {'resolve': ('resolve',), 'start,read': ('start', 'read'), 'read,history': ('read', 'history'), 'read': ('read',)}
STEP_KEYS = {'resolve': {'operation', 'claim'}, 'start': {'operation'}, 'read': {'operation'}, 'history': {'operation', 'limit'}}
COMMON_KEYS = {'filename', 'authority', 'event', 'invocation', 'digest', 'host', 'policy'}
REQUEST_KEYS = {'seq', 'chain', 'index', 'step'}


class _StepWatchdog:  # = R43 _StepWatchdog
    def __init__(self):
        self._timer = None

    def arm(self, seconds):
        self.disarm()
        t = threading.Timer(seconds, os._exit, (OVERRUN_EXIT,))
        t.daemon = True
        t.start()
        self._timer = t

    def disarm(self):
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None


def run(j, op, x):  # = R43 run() restricted to the read-side load operations
    a, e, inv, d, h, r = x['authority'], x['event'], x['invocation'], x['digest'], x['host'], x['policy']
    if op == 'start':
        return {'started': j.start_bound(a, e, inv, d, h, r)}
    if op == 'read':
        return j.read_bound(a, e, inv, d, h, r)
    if op == 'history':
        return j.history_bound(a, e, inv, d, h, r, x['limit'])
    if op == 'resolve':
        return j.resolve_source_bound(a, e, h, r, d, x['claim'])
    raise ValueError('unknown command')


def protocol_exit():
    os._exit(PROTOCOL_EXIT)


def reply(obj):
    try:
        line = json.dumps(obj, ensure_ascii=False).encode('utf-8') + b'\n'
    except Exception:  # e.g. a lone surrogate in a result: the step already ran => unobservable, as an R43 print failure
        protocol_exit()
    if len(line) > REPLY_CAP:
        protocol_exit()
    out = sys.stdout.buffer
    out.write(line)
    out.flush()


def main():
    dog = _StepWatchdog()
    inp = sys.stdin.buffer
    j = None  # open connection of the current chain
    chain = None  # (name, ops, next index, common)
    while True:
        line = inp.readline(ORDINARY_CAP + 2)
        if not line:
            break  # EOF: orderly end of the session
        if not line.endswith(b'\n') or len(line) - 1 > ORDINARY_CAP:
            protocol_exit()
        try:
            x = json.loads(line)
        except Exception:
            protocol_exit()
        dog.arm(STEP_BUDGET_S)
        if not isinstance(x, dict):
            protocol_exit()
        index = x.get('index')
        expected = REQUEST_KEYS | ({'common'} if index == 0 else set())
        if set(x) != expected or type(x['seq']) is not int or type(index) is not int or x['chain'] not in CHAINS:
            protocol_exit()
        ops, step = CHAINS[x['chain']], x['step']
        if not isinstance(step, dict) or index >= len(ops) or step.get('operation') != ops[index] or set(step) != STEP_KEYS[ops[index]]:
            protocol_exit()
        if index == 0:
            common = x['common']
            if chain is not None or not isinstance(common, dict) or set(common) != COMMON_KEYS:
                protocol_exit()
            chain = (x['chain'], ops, 0, common)
        elif chain is None or chain[0] != x['chain'] or chain[2] != index:
            protocol_exit()
        name, ops, _, common = chain
        payload = dict(common, **step)
        try:
            if index == 0:
                j = JournalV5(common['filename'], common['authority']['store'])  # = a fresh R43 process: open + probe
            else:
                probe(common['filename'], common['authority']['store'])
                if j.db.execute('PRAGMA journal_mode').fetchone() != ('wal',):
                    raise ValueError('journal mode mismatch')
            result = run(j, step['operation'], payload)
        except Exception:
            if j is not None:
                j.close()
            j, chain = None, None
            reply({'seq': x['seq'], 'ok': False})
            dog.disarm()
            continue
        last = index == len(ops) - 1
        if last:
            j.close()
            j, chain = None, None
        else:
            chain = (name, ops, index + 1, common)
        reply({'seq': x['seq'], 'ok': True, 'result': result})
        dog.disarm()
    if j is not None:
        j.close()


try:
    main()
except SystemExit:
    raise
except BaseException:
    protocol_exit()
sys.exit(0)
