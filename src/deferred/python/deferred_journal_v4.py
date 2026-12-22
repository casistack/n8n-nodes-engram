"""PRIVATE LAB journal FORMAT 4 = format 3 (worker_journal, unchanged) + `producer` table binding every admitted
source ATOMICALLY (same transaction) to the actual producer host (workflow/execution/instance) and the
producer's node-derived policy. Explicit version: user_version=4.
CREATION CRASH WINDOW: a fresh file is first committed as an empty format-3 journal, then upgraded to 4 in a
second transaction. A crash in between leaves an EMPTY v3 file that every v4 opener refuses
('unsupported journal version'); it is never silently migrated. Operator removal of the empty file is required. Format-3 readers refuse v4 files
('unsupported journal version') and this class refuses v3 files: there is no silent migration.
"""
import hashlib
import json
from pathlib import Path
import sqlite3
import worker_journal as base

REQUIRED = {'owner', 'source', 'conversation', 'job', 'request', 'worker_lease', 'worker_clock', 'producer'}
FORMAT = 4


def _host(value):
    if not isinstance(value, dict) or set(value) != {'workflow', 'execution', 'instance'}:
        raise ValueError('producer host shape')
    for k in ('workflow', 'execution', 'instance'):
        if not isinstance(value[k], str) or not value[k] or len(value[k].encode()) > 512:
            raise ValueError('producer host field')
    return value


class JournalV4(base.Journal):
    def __init__(self, filename, store):  # pylint: disable=super-init-not-called
        if not isinstance(store, str) or len(store) != 64 or any(c not in '0123456789abcdef' for c in store):
            raise ValueError('store identity')
        path = Path(filename)
        if path.exists():
            probe = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
            try:
                if probe.execute('PRAGMA application_id').fetchone()[0] != base.APP_ID or probe.execute('PRAGMA user_version').fetchone()[0] != FORMAT:
                    raise ValueError('unsupported journal version')
                tables = {r[0] for r in probe.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if tables != REQUIRED:
                    raise ValueError('journal structure')
                if probe.execute('SELECT store FROM owner WHERE id=1').fetchone() != (store,):
                    raise ValueError('store mismatch')
                if probe.execute('PRAGMA foreign_key_check').fetchone():
                    raise ValueError('journal reference corruption')
                missing = probe.execute('SELECT count(*) FROM source s LEFT JOIN conversation c USING(stream,seq) LEFT JOIN job j USING(stream,seq) LEFT JOIN request r USING(stream,seq) LEFT JOIN producer p USING(stream,seq) WHERE c.seq IS NULL OR j.seq IS NULL OR r.seq IS NULL OR p.seq IS NULL').fetchone()[0]
                if missing:
                    raise ValueError('journal obligation missing')
                clock = probe.execute('SELECT last_ms FROM worker_clock WHERE id=1').fetchone()
                if clock is None or type(clock[0]) is not int or clock[0] < 0:
                    raise ValueError('worker clock missing or invalid')
                broken = probe.execute("SELECT count(*) FROM job j LEFT JOIN worker_lease l USING(stream,seq) WHERE j.state IN ('leased','committed') AND l.seq IS NULL").fetchone()[0]
                if broken:
                    raise ValueError('worker lease obligation missing')
            finally:
                probe.close()
            self.db = sqlite3.connect(filename, timeout=5, isolation_level=None)
            self.db.execute('PRAGMA journal_mode=WAL'); self.db.execute('PRAGMA synchronous=FULL'); self.db.execute('PRAGMA foreign_keys=ON')
            self.store = store
            return
        # Fresh file only: create the unchanged format-3 schema via the qualified base, then mark it format 4
        # with the producer table in ONE transaction before any source exists (not a migration of live data).
        base.Journal.__init__(self, filename, store)
        with self.transaction():
            if self.db.execute('SELECT count(*) FROM source').fetchone()[0] != 0:
                raise ValueError('refusing to upgrade a non-empty journal')
            self.db.execute('''CREATE TABLE producer(
              stream TEXT NOT NULL,seq INTEGER NOT NULL,workflow TEXT NOT NULL,execution TEXT NOT NULL,instance TEXT NOT NULL,policy TEXT NOT NULL,
              PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))''')
            self.db.execute('PRAGMA user_version=%d' % FORMAT)

    def admit_request(self, authority, wire, time_origin, producer, fault=None, limit=4):
        """Format-4 admission: identical format-3 checks + producer host/policy row in the SAME transaction."""
        host = _host(producer)
        policy = json.loads(wire)['policyHash'] if isinstance(wire, str) else None

        def bind(stage):
            if stage == 'source':
                stream = self.key(base.checked_authority(authority))
                seq = self.db.execute('SELECT seq FROM source WHERE stream=? AND event=?', (stream, json.loads(wire)['request']['turn'])).fetchone()[0]
                self.db.execute('INSERT INTO producer VALUES(?,?,?,?,?,?)', (stream, seq, host['workflow'], host['execution'], host['instance'], policy))
            if fault:
                fault(stage)
        return base.Journal.admit_request(self, authority, wire, time_origin, fault=bind, limit=limit)

    def _bound(self, authority, event, host, current_policy):
        """Consumer gate. The policy is NOT supplied by the consumer: the admitted request policy must equal the
        producer-bound policy (both written atomically from the producer's node-derived descriptor), the consumer's
        FRESH current policy (actual node config + credentials, shared native helpers) must equal it, and the
        consumer host must be the producer host.
        TRANSACTION PROTOCOL (not one atomic unit): this gate and the format-3 base mutation run in separate
        transactions. Safe because producer/request rows are immutable after admission (no UPDATE path exists),
        the base start/read/finish re-verify authority, body digest and cancellation in their own transaction,
        and callers hold the graph lock across both (graph -> journal)."""
        host = _host(host)
        stream = self.key(base.checked_authority(authority))
        row = self.db.execute('SELECT p.workflow,p.execution,p.instance,p.policy,q.policy,q.wire,q.digest FROM source s JOIN producer p USING(stream,seq) JOIN request q USING(stream,seq) WHERE s.stream=? AND s.event=?', (stream, event)).fetchone()
        if not row:
            raise ValueError('producer binding missing')
        if (row[0], row[1], row[2]) != (host['workflow'], host['execution'], host['instance']):
            raise ValueError('consumer host is not the producer host')
        if hashlib.sha256(row[5].encode()).hexdigest() != row[6]:
            raise ValueError('job source changed')
        record = json.loads(row[5])
        if not (row[3] == row[4] == record['policyHash']):
            raise ValueError('policy changed')
        if not isinstance(current_policy, str) or current_policy != record['policyHash']:
            raise ValueError('policy changed')

    def start_bound(self, authority, event, invocation, digest, host, current_policy):
        with self.transaction():
            self._bound(authority, event, host, current_policy)
        return base.Journal.start(self, authority, event, invocation, digest)

    def read_bound(self, authority, event, invocation, digest, host, current_policy):
        with self.transaction():
            self._bound(authority, event, host, current_policy)
        return base.Journal.read(self, authority, event, invocation, digest)

    def finish_bound(self, authority, event, invocation, digest, host, current_policy, text):
        with self.transaction():
            self._bound(authority, event, host, current_policy)
        return base.Journal.finish(self, authority, event, invocation, digest, text)

    def history_bound(self, authority, event, invocation, digest, host, current_policy, limit):
        """Bound (producer host + fresh policy + invocation ownership) read of previous deferred turns. R21: LOSSLESS
        trusted rows (raw stored authority, body digest, request wire + digest, producer policy, raw worker receipt) with
        per-row integrity (sha256(body)==digest, sha256(wire)==request digest, request policy==producer policy==wire
        policyHash, wire turn==event). The receipt is returned RAW (never reshaped); the JS join verifies its full identity
        against the authenticated graph operation/source. Read-only; oldest..newest of the last `limit` turns."""
        if type(limit) is not int or not 1 <= limit <= 1000:
            raise ValueError('history limit')
        with self.transaction():
            self._bound(authority, event, host, current_policy)
            stream, row = self._invocation_row(authority, event, invocation, digest)
            rows = self.db.execute("SELECT s.seq,s.event,s.body,s.digest,s.authority,q.wire,q.digest,q.policy,p.policy,c.final,j.state,l.receipt FROM source s JOIN request q USING(stream,seq) JOIN producer p USING(stream,seq) JOIN conversation c USING(stream,seq) JOIN job j USING(stream,seq) LEFT JOIN worker_lease l USING(stream,seq) WHERE s.stream=? AND s.authority=? AND s.seq<? AND j.state!='cancelled' ORDER BY s.seq DESC LIMIT ?", (stream, base.canonical(base.checked_authority(authority)), row[0], limit)).fetchall()
        out = []
        for seq, ev, body, bdigest, stored_authority, wire, wdigest, qpolicy, ppolicy, final, state, receipt in reversed(rows):
            record = json.loads(wire)
            if hashlib.sha256(body.encode()).hexdigest() != bdigest or hashlib.sha256(wire.encode()).hexdigest() != wdigest:
                raise ValueError('history integrity')
            if not (qpolicy == ppolicy == record['policyHash']) or record['request']['turn'] != ev:
                raise ValueError('history integrity')
            if state == 'committed':
                if not isinstance(receipt, str):
                    raise ValueError('receipt join invalid')
            elif receipt is not None:
                raise ValueError('receipt join invalid')
            out.append({'sequence': seq, 'event': ev, 'admittedAt': record['admittedAt'], 'human': body, 'final': final, 'jobState': state,
                        'bodyDigest': bdigest, 'authority': stored_authority, 'wire': wire, 'producerPolicy': ppolicy, 'receiptRaw': receipt})
        return out
