# Generated private experiment, not for packaging.
"""PRIVATE LAB journal FORMAT 5 (plan064 R34) = format 4 (producer-bound admission, unchanged rules) + an atomic,
bounded, idempotent TURN BATCH: the durable assistant final and ALL n8n-delivered, policy-enabled tool audits are
committed in ONE transaction together with the consumer gate (producer host + fresh current policy + invocation).

Versioning: user_version=5, application_id unchanged. Format-3 readers refuse (!=3), format-4 readers refuse (!=4)
and this class refuses every other version. No migration, no in-place version flip, no reset of older files.

Creation (fixes the known format-4 3->4 crash window for this NEW format only): the complete schema, owner row,
worker clock, application_id and user_version=5 are committed in ONE transaction into a private temporary file in the
same directory, which is fsynced and then published with os.link (atomic, never overwrites). A crash before the
link leaves no journal at the target path; a concurrent creator that loses the link race opens the winner's file
through the same strict probe. Existing files are only ever opened through the strict read-only probe.

Audits are DATA ONLY: unverified/proposed tool_output envelopes produced by the native prepareReplaySafeAudits. They
are never returned by read/history, never a final, never a fact. The journal never calls back into the graph."""
import hashlib
import json
import os
import re
import sqlite3
import tempfile
from pathlib import Path
import worker_journal as base
from deferred_journal_v4 import JournalV4

FORMAT = 7
SCHEMA = (
    ('chat_only', 'CREATE TABLE chat_only(\n  ordinal INTEGER PRIMARY KEY, after_seq INTEGER NOT NULL CHECK(after_seq>=0), stream TEXT NOT NULL, event TEXT NOT NULL,\n  grant TEXT NOT NULL, producer TEXT NOT NULL, payload TEXT NOT NULL,\n  final TEXT, audits TEXT, CHECK((final IS NULL) = (audits IS NULL)), UNIQUE(stream,event))'),
    ('owner', 'CREATE TABLE owner(id INTEGER PRIMARY KEY CHECK(id=1),store TEXT NOT NULL)'),
    ('source', 'CREATE TABLE source(stream TEXT NOT NULL,seq INTEGER NOT NULL,event TEXT NOT NULL,body TEXT NOT NULL,digest TEXT NOT NULL,authority TEXT NOT NULL,PRIMARY KEY(stream,seq),UNIQUE(stream,event))'),
    ('conversation', 'CREATE TABLE conversation(stream TEXT NOT NULL,seq INTEGER NOT NULL,state TEXT NOT NULL,invocation TEXT,final TEXT,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))'),
    ('job', 'CREATE TABLE job(stream TEXT NOT NULL,seq INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))'),
    ('request', 'CREATE TABLE request(stream TEXT NOT NULL,seq INTEGER NOT NULL,wire TEXT NOT NULL,digest TEXT NOT NULL,policy TEXT NOT NULL,time_origin TEXT NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))'),
    ('worker_lease', 'CREATE TABLE worker_lease(stream TEXT NOT NULL,seq INTEGER NOT NULL,token INTEGER NOT NULL,expires INTEGER NOT NULL,prepared TEXT,receipt TEXT,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))'),
    ('worker_clock', 'CREATE TABLE worker_clock(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL)'),
    ('producer', 'CREATE TABLE producer(stream TEXT NOT NULL,seq INTEGER NOT NULL,workflow TEXT NOT NULL,execution TEXT NOT NULL,instance TEXT NOT NULL,policy TEXT NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))'),
    ('turn_batch', 'CREATE TABLE turn_batch(stream TEXT NOT NULL,seq INTEGER NOT NULL,digest TEXT NOT NULL,audits INTEGER NOT NULL,skipped INTEGER NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES conversation(stream,seq))'),
    ('audit', 'CREATE TABLE audit(stream TEXT NOT NULL,seq INTEGER NOT NULL,idx INTEGER NOT NULL,key TEXT NOT NULL,envelope TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(stream,seq,idx),UNIQUE(stream,key),FOREIGN KEY(stream,seq) REFERENCES turn_batch(stream,seq))'),
)
REQUIRED = {name for name, _ in SCHEMA}
# Mirrors REPLAY_SAFE_AUDIT_LIMITS (perSave 32, payload 64 KiB, aggregate 512 KiB) + bounded metadata envelope.
MAX_AUDITS, MAX_PAYLOAD, MAX_PAYLOADS, MAX_ENVELOPE, MAX_AGGREGATE, MAX_SKIPPED, MAX_FINAL = 32, 65536, 524288, 65536 + 8192, 524288 + 32 * 8192, 999, 65536
KEY = re.compile(r'^automatic-audit-v2:[0-9a-f]{64}$')
META_KEYS = {'episode_kind', 'source_type', 'idempotency_key', 'source_message_id', 'conversation_id', 'sender_id', 'sender_name',
             'source_workflow_id', 'source_execution_id', 'quoted_message_id', 'trust_level', 'review_status', 'attributes'}


def _store(store):
    if not isinstance(store, str) or len(store) != 64 or any(c not in '0123456789abcdef' for c in store):
        raise ValueError('store identity')
    return store


def _fsync_dir(directory):
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create_format6(filename, store, fault=None):
    """One-transaction creation into a private temp file + atomic no-overwrite publish. Returns True if this call
    published the journal, False if another creator already had (its file is then strictly probed by the opener)."""
    _store(store)
    path = Path(filename)
    fd, tmp = tempfile.mkstemp(prefix='.' + path.name + '.create-', dir=str(path.parent))
    os.close(fd)
    try:
        db = sqlite3.connect(tmp, isolation_level=None)
        try:
            if db.execute('PRAGMA journal_mode=WAL').fetchone() != ('wal',):
                raise ValueError('journal mode unavailable')
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN IMMEDIATE')
            try:
                for _, sql in SCHEMA:
                    db.execute(sql)
                db.execute('INSERT INTO owner VALUES(1,?)', (store,))
                db.execute('INSERT INTO worker_clock VALUES(1,0)')
                db.execute('PRAGMA application_id=%d' % base.APP_ID)
                db.execute('PRAGMA user_version=%d' % FORMAT)
                if fault:
                    fault('schema')
                db.execute('COMMIT')
            except BaseException:
                db.execute('ROLLBACK')
                raise
            if db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone() != (0, 0, 0):
                raise ValueError('journal checkpoint incomplete')
        finally:
            db.close()
        fd = os.open(tmp, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        if fault:
            fault('publish')
        try:
            os.link(tmp, str(path))
            published = True
        except FileExistsError:
            published = False
        _fsync_dir(str(path.parent))
        return published
    finally:
        for p in (tmp, tmp + '-journal', tmp + '-wal', tmp + '-shm'):
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass


def probe_format6(filename, store):
    """Strict read-only validation of an EXISTING file: version, exact schema text, owner, references, obligations."""
    path = Path(filename)
    probe = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        if probe.execute('PRAGMA application_id').fetchone()[0] != base.APP_ID or probe.execute('PRAGMA user_version').fetchone()[0] != FORMAT:
            raise ValueError('unsupported journal version')
        rows = dict(probe.execute("SELECT name,sql FROM sqlite_master WHERE type='table'").fetchall())
        if set(rows) != REQUIRED or any(rows[name] != sql for name, sql in SCHEMA):
            raise ValueError('journal structure')
        extra = probe.execute("SELECT count(*) FROM sqlite_master WHERE type NOT IN ('table','index') OR (type='index' AND name NOT LIKE 'sqlite_autoindex_%')").fetchone()[0]
        if extra:
            raise ValueError('journal structure')
        if probe.execute('SELECT store FROM owner WHERE id=1').fetchone() != (store,) or probe.execute('SELECT count(*) FROM owner').fetchone()[0] != 1:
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
        batch = probe.execute("SELECT count(*) FROM conversation c LEFT JOIN turn_batch b USING(stream,seq) WHERE (c.state='final_recorded') != (b.seq IS NOT NULL) OR (c.state='final_recorded') != (c.final IS NOT NULL)").fetchone()[0]
        counted = probe.execute('SELECT count(*) FROM turn_batch b WHERE b.audits != (SELECT count(*) FROM audit a WHERE a.stream=b.stream AND a.seq=b.seq)').fetchone()[0]
        if batch or counted:
            raise ValueError('turn batch obligation missing')
    finally:
        probe.close()


def _audit_envelope(item, index):
    if not isinstance(item, dict) or set(item) != {'key', 'envelope'}:
        raise ValueError('audit shape')
    key, env = item['key'], item['envelope']
    if not isinstance(key, str) or not KEY.match(key) or not isinstance(env, str) or not env or len(env.encode()) > MAX_ENVELOPE:
        raise ValueError('audit capacity or key')
    data = json.loads(env)
    if base.canonical(data) != env or not isinstance(data, dict) or set(data) != {'content', 'metadata'} or not isinstance(data['content'], str):
        raise ValueError('audit envelope')
    if len(data['content'].encode()) > MAX_PAYLOAD:
        raise ValueError('audit capacity or key')
    m = data['metadata']
    if not isinstance(m, dict) or set(m) != META_KEYS:
        raise ValueError('audit envelope')
    if (m['episode_kind'], m['source_type'], m['trust_level'], m['review_status'], m['idempotency_key']) != ('tool_output', 'message', 'unverified', 'proposed', key):
        raise ValueError('audit envelope authority')
    a = m['attributes']
    if not isinstance(a, dict) or set(a) != {'engram_audit', 'engram_message'} or a['engram_audit'] is not True:
        raise ValueError('audit envelope authority')
    em = a['engram_message']
    if not isinstance(em, dict) or set(em) != {'original_role', 'original_message_id', 'tool_call_id'} or not isinstance(em['original_role'], str) or em['original_role'] == 'human':
        raise ValueError('audit envelope authority')
    return key, env, hashlib.sha256(env.encode()).hexdigest(), len(data['content'].encode())


class JournalV6(JournalV4):
    """Format 5. Inherits the qualified format-4 admission/producer/consumer-gate and format-3 worker contracts."""

    def __init__(self, filename, store, create_fault=None):  # pylint: disable=super-init-not-called
        _store(store)
        if not Path(filename).exists():
            create_format6(filename, store, fault=create_fault)
        probe_format6(filename, store)
        self.db = sqlite3.connect(filename, timeout=5, isolation_level=None)
        if self.db.execute('PRAGMA journal_mode').fetchone() != ('wal',):
            self.db.close()
            raise ValueError('journal mode mismatch')
        self.db.execute('PRAGMA synchronous=FULL'); self.db.execute('PRAGMA foreign_keys=ON')
        self.store = store

    def finish(self, *args, **kwargs):
        raise ValueError('format 5 final requires a turn batch')

    def cancel(self, authority, event, now):
        """R84 guard (schema unchanged): cancellation never rewrites a committed job (its receipt is the durable
        confirmation of a graph commit) and never revokes a job whose worker lease is still live (the holder may be
        mid-commit). Expired-lease or queued jobs cancel as before; an already-cancelled job is an idempotent no-op."""
        authority = base.checked_authority(authority)
        if authority['store'] != self.store:
            raise ValueError('store mismatch')
        stream = self.key(authority)
        with self.transaction():
            self._clock(now)
            row = self.db.execute('SELECT s.seq,s.authority,j.state,l.expires FROM source s JOIN job j USING(stream,seq) LEFT JOIN worker_lease l USING(stream,seq) WHERE s.stream=? AND s.event=?', (stream, event)).fetchone()
            if not row or row[1] != base.canonical(authority):
                raise ValueError('cancel authority')
            if row[2] == 'cancelled':
                return
            if row[2] == 'committed':
                raise ValueError('cancel refused: job committed')
            if row[2] == 'leased' and (row[3] is None or row[3] > now):
                raise ValueError('cancel refused: live worker lease')
            self.db.execute("UPDATE job SET state='cancelled' WHERE stream=? AND seq=?", (stream, row[0]))

    # R85 fenced worker dispositions (schema/format unchanged). Each runs in ONE transaction under the
    # current fence (token match, live lease, job leased) and increments the token, so the old holder
    # fails _fence immediately. None of them grants worker authority: no ticket/token is returned.
    MAX_BACKOFF_MS = 15 * 60 * 1000

    def _bump(self, stream, seq, lease, expires):
        token = lease[0] + 1
        if token > 2147483647:
            raise ValueError('fence capacity')
        self.db.execute('UPDATE worker_lease SET token=?,expires=? WHERE stream=? AND seq=?', (token, expires, stream, seq))

    def release_until(self, ticket, authority, now, policy, not_before):
        """Retryable worker outcome: keep the job leased (turn order preserved) but bound the wait. The
        stored expiry is clamp(not_before, now+1, now+15 min); r73 claim waits for it, then re-leases."""
        if type(not_before) is not int or not_before < 0:
            raise ValueError('release time')
        with self.transaction():
            stream, source, lease = self._fence(ticket, authority, now, policy)
            if lease[3] is not None:
                raise ValueError('release refused: receipt present')
            expires = min(max(not_before, now + 1), now + self.MAX_BACKOFF_MS)
            self._bump(stream, source[0], lease, expires)
            return {'released': True, 'notBefore': expires}

    def fail_exhausted(self, ticket, authority, now, policy):
        """Attempts exhausted without a durable graph terminal (e.g. crash on the final attempt): the job
        becomes 'failed' (existing state: never claimed again, reported as failed/pending, counted for
        backpressure until an operator cancels it). The successor turn becomes claimable."""
        with self.transaction():
            stream, source, lease = self._fence(ticket, authority, now, policy)
            if lease[3] is not None:
                raise ValueError('exhaust refused: receipt present')
            self._bump(stream, source[0], lease, now + 1)
            self.db.execute("UPDATE job SET state='failed' WHERE stream=? AND seq=?", (stream, source[0]))
            return {'failed': True}

    def cancel_observed(self, ticket, authority, now, policy, receipt):
        """Verified cancelled V4 operation (caller verified the graph under the graph lock): close the job
        as 'cancelled' with the observation recorded. The cancelled turn is never revived."""
        if not isinstance(receipt, str) or len(receipt.encode()) > 65536:
            raise ValueError('receipt capacity')
        json.loads(receipt)
        with self.transaction():
            stream, source, lease = self._fence(ticket, authority, now, policy)
            if lease[3] is not None:
                raise ValueError('cancel refused: receipt present')
            self._bump(stream, source[0], lease, now + 1)
            self.db.execute('UPDATE worker_lease SET receipt=? WHERE stream=? AND seq=?', (receipt, stream, source[0]))
            self.db.execute("UPDATE job SET state='cancelled' WHERE stream=? AND seq=?", (stream, source[0]))
            return {'cancelled': True}

    # R87 explicit operator resolution of a FAILED (exhausted) job. Schema/format unchanged.
    RESOLVE_RECEIPT_KEYS = {'sourceId', 'operationId', 'cancelledReceipt', 'policy', 'operatorAudit'}

    def resolve_failed(self, authority, event, now, policy, expected_seq, receipt):
        """failed -> cancelled ONLY. The caller has already committed (or observed) the graph cancelled terminal under
        the graph lock and supplies the CURRENT binding authority: _job refuses any authority/policy that differs from
        the admitted row (revoked/reassigned binding, other actor). Never requeues, never reopens. The source,
        request, producer and conversation rows are untouched. An identical repeat on the resolved job (lost ACK) is an
        idempotent replay; any other state or receipt is refused with no write."""
        if type(expected_seq) is not int or expected_seq < 1:
            raise ValueError('resolve sequence')
        if not isinstance(receipt, str) or len(receipt.encode()) > 65536:
            raise ValueError('receipt capacity')
        data = json.loads(receipt)
        if not isinstance(data, dict) or set(data) != self.RESOLVE_RECEIPT_KEYS or data['policy'] != policy or base.canonical(data) != receipt:
            raise ValueError('resolve receipt')
        if type(now) is not int or now < 0:
            raise ValueError('invalid backend clock')
        with self.transaction():
            # Clock regression is refused first; the clock is only advanced by an actual write (a replay writes nothing).
            last = self.db.execute('SELECT last_ms FROM worker_clock WHERE id=1').fetchone()
            if last is None or now < last[0]:
                raise ValueError('backend clock regression')
            stream, source = self._job(authority, event, policy)
            if source[0] != expected_seq:
                raise ValueError('resolve refused: sequence')
            lease = self.db.execute('SELECT token,expires,prepared,receipt FROM worker_lease WHERE stream=? AND seq=?', (stream, source[0])).fetchone()
            if source[7] == 'cancelled':
                if lease is not None and lease[3] == receipt:
                    return {'resolved': True, 'replay': True}
                raise ValueError('resolve refused: already cancelled')
            # R88: a write accepts only this mode's own operator action (the retired-binding mode has its own method).
            # Checked here so every earlier refusal (shape, sequence, replay, already cancelled) is unchanged.
            audit = data['operatorAudit']
            if not isinstance(audit, dict) or audit.get('action') != self._resolve_action:
                raise ValueError('resolve receipt')
            if source[7] != 'failed':
                raise ValueError('resolve refused: job not failed')
            if lease is None or lease[3] is not None or lease[1] > now:
                raise ValueError('resolve refused: lease')
            self._clock(now)
            self._bump(stream, source[0], lease, now + 1)
            self.db.execute('UPDATE worker_lease SET receipt=? WHERE stream=? AND seq=?', (receipt, stream, source[0]))
            self.db.execute("UPDATE job SET state='cancelled' WHERE stream=? AND seq=?", (stream, source[0]))
            return {'resolved': True, 'replay': False}

    _resolve_action = 'resolve_failed_turn'
    BINDING_KEYS = ('bindingId', 'revision', 'subjectId', 'fingerprint')

    def resolve_failed_retired(self, authority, event, now, policy, expected_seq, receipt):
        """R88 strict operator mode for a FAILED job admitted under an earlier binding revision that was since
        reassigned. `authority` is the job's ADMITTED (historical) authority, so _job still requires exact equality with
        the stored row. The caller proved, under the graph lock, that this historical reference belongs to the same
        binding as the CURRENT active reference (recomputed from the binding record) and that the graph operation was
        cancelled. Here the receipt's operator audit must name exactly that historical reference, the same bindingId
        with a strictly later current revision, and this actor/turn/sequence/operation. Same failed -> cancelled
        transition, fence bump and identical-receipt replay as resolve_failed; nothing is requeued or reopened."""
        checked = base.checked_authority(authority)
        try:
            data = json.loads(receipt) if isinstance(receipt, str) else None
        except ValueError:
            data = None
        audit = data.get('operatorAudit') if isinstance(data, dict) else None
        if not isinstance(audit, dict) or audit.get('action') != 'resolve_retired_binding_failed_turn':
            raise ValueError('resolve receipt')
        historical = audit.get('historicalBinding')
        current = audit.get('currentBinding')
        if historical != {k: checked[k] for k in self.BINDING_KEYS} or not isinstance(current, dict) or set(current) != set(self.BINDING_KEYS):
            raise ValueError('resolve receipt: historical binding')
        if current['bindingId'] != historical['bindingId'] or type(current['revision']) is not int or current['revision'] <= historical['revision']:
            raise ValueError('resolve receipt: current binding')
        if (audit.get('namespace'), audit.get('issuer'), audit.get('actorReference'), audit.get('turn'), audit.get('sequence'), audit.get('operationId')) != (checked['namespace'], checked['issuer'], checked['actor'], event, expected_seq, data.get('operationId')):
            raise ValueError('resolve receipt: identity')
        self._resolve_action = 'resolve_retired_binding_failed_turn'
        try:
            return self.resolve_failed(checked, event, now, policy, expected_seq, receipt)
        finally:
            del self._resolve_action

    def inspect_failed(self, actor):
        """READ-ONLY (no transaction, no clock): failed and cancelled jobs of one actor stream, plus the count that
        backpressure uses. Bodies are not returned; the source digest identifies the admitted turn."""
        if not isinstance(actor, dict) or set(actor) != {'store', 'namespace', 'issuer', 'actor'} or actor['store'] != self.store:
            raise ValueError('inspect identity')
        for key in ('namespace', 'issuer', 'actor'):
            if not isinstance(actor[key], str) or not actor[key] or len(actor[key].encode()) > 512:
                raise ValueError('inspect identity')
        stream = self.key(actor)
        rows = self.db.execute("SELECT s.seq,s.event,s.digest,s.authority,q.policy,j.state,l.receipt FROM source s JOIN request q USING(stream,seq) JOIN job j USING(stream,seq) LEFT JOIN worker_lease l USING(stream,seq) WHERE s.stream=? AND j.state IN ('failed','cancelled') ORDER BY s.seq", (stream,)).fetchall()
        blocking = self.db.execute("SELECT count(*) FROM job WHERE stream=? AND state IN ('queued','failed','leased')", (stream,)).fetchone()[0]
        return {'jobs': [{'sequence': r[0], 'turn': r[1], 'sourceDigest': r[2], 'authority': json.loads(r[3]), 'policy': r[4], 'state': r[5], 'receipt': r[6]} for r in rows],
                'blocking': blocking}

    def finish_bound(self, authority, event, invocation, digest, host, current_policy, text):
        """Ordinary final = a batch with no audits (same durable obligation as every format-5 final)."""
        return self.finish_batch_bound(authority, event, invocation, digest, host, current_policy, text, [], 0)

    def resolve_source_bound(self, authority, event, host, current_policy, raw_digest, claim):
        """R36 (wrapper compatibility, READ-ONLY). Resolve the admitted source digest that every later bound operation uses.
        The human region is derived ONLY from the ADMITTED, integrity-checked request mapping (Zod-validated at admission,
        wire digest + producer/request policy rechecked by the format-4 gate): full_body => region = whole source;
        application_region => UTF-16 code-unit [start,end) slice of the exact admitted source, strictly decoded (a split
        surrogate pair is refused). The consumer's declared mapping (claim) is only COMPARED, never used as an offset; the
        consumer's raw-human digest must equal sha256(admitted region). Unwrapped sources resolve to the unchanged digest."""
        if not isinstance(raw_digest, str) or len(raw_digest) != 64 or any(c not in '0123456789abcdef' for c in raw_digest):
            raise ValueError('raw human digest')
        if not isinstance(claim, dict) or claim.get('mode') not in ('full_body', 'application_region'):
            raise ValueError('source mapping claim')
        if claim['mode'] == 'full_body' and set(claim) != {'mode'}:
            raise ValueError('source mapping claim')
        if claim['mode'] == 'application_region' and (set(claim) != {'mode', 'start', 'end'} or type(claim['start']) is not int or type(claim['end']) is not int):
            raise ValueError('source mapping claim')
        with self.transaction():
            self._bound(authority, event, host, current_policy)
            stream = self.key(base.checked_authority(authority))
            row = self.db.execute('SELECT s.body,s.digest,s.authority,q.wire,j.state FROM source s JOIN request q USING(stream,seq) JOIN job j USING(stream,seq) WHERE s.stream=? AND s.event=?', (stream, event)).fetchone()
        if not row or row[2] != base.canonical(base.checked_authority(authority)) or row[4] == 'cancelled':
            raise ValueError('admitted authority changed')
        body, digest, wire = row[0], row[1], row[3]
        if hashlib.sha256(body.encode()).hexdigest() != digest:
            raise ValueError('admitted source changed')
        source = json.loads(wire)['request']['source']
        if source.get('content') != body:
            raise ValueError('admitted source changed')
        mapping = source.get('mapping')
        if not isinstance(mapping, dict) or mapping.get('mode') != claim['mode']:
            raise ValueError('source mapping changed')
        if mapping['mode'] == 'full_body':
            if set(mapping) != {'mode'}:
                raise ValueError('source mapping changed')
            raw = body
        else:
            region, wrapper = mapping.get('humanRegion'), mapping.get('applicationWrapper')
            if set(mapping) != {'mode', 'humanRegion', 'applicationWrapper'} or not isinstance(region, dict) or set(region) != {'start', 'end'} \
                    or not isinstance(wrapper, dict) or set(wrapper) != {'configurationFingerprint'}:
                raise ValueError('source mapping changed')
            start, end = region['start'], region['end']
            if (start, end) != (claim['start'], claim['end']):
                raise ValueError('source mapping changed')
            units = body.encode('utf-16-le', 'surrogatepass')
            if type(start) is not int or type(end) is not int or not 0 <= start < end <= len(units) // 2:
                raise ValueError('source mapping changed')
            try:
                raw = units[2 * start:2 * end].decode('utf-16-le', 'strict')
            except UnicodeDecodeError:
                raise ValueError('source mapping changed') from None
        if not raw or hashlib.sha256(raw.encode()).hexdigest() != raw_digest:
            raise ValueError('raw human mismatch')
        return {'sourceDigest': digest, 'rawDigest': raw_digest, 'mode': mapping['mode']}

    def finish_batch_bound(self, authority, event, invocation, digest, host, current_policy, text, audits, skipped, fault=None):
        """ATOMIC: consumer gate + invocation ownership + final + turn batch + ALL audits in ONE transaction.
        Identical repeat (lost ACK) => exact idempotent replay; any differing final/audits/skipped => conflict."""
        if not isinstance(text, str) or not text or len(text.encode()) > MAX_FINAL:
            raise ValueError('final capacity')
        if not isinstance(audits, list) or len(audits) > MAX_AUDITS or type(skipped) is not int or not 0 <= skipped <= MAX_SKIPPED or (audits and skipped):
            raise ValueError('batch capacity')
        checked = [_audit_envelope(a, i) for i, a in enumerate(audits)]
        if len({c[0] for c in checked}) != len(checked) or sum(len(c[1].encode()) for c in checked) > MAX_AGGREGATE or sum(c[3] for c in checked) > MAX_PAYLOADS:
            raise ValueError('batch capacity')
        batch_digest = hashlib.sha256(base.canonical({'final': text, 'audits': [[c[0], c[1]] for c in checked], 'skipped': skipped}).encode()).hexdigest()
        with self.transaction():
            self._bound(authority, event, host, current_policy)
            stream, row = self._invocation_row(authority, event, invocation, digest)
            if row[6] is not None:
                # R35: acknowledge a replay only if the ACTUAL persisted batch equals the requested one: stored final,
                # batch metadata (digest/count/skipped) AND every stored audit row (idx order, key, envelope, row digest).
                old = self.db.execute('SELECT digest,audits,skipped FROM turn_batch WHERE stream=? AND seq=?', (stream, row[0])).fetchone()
                stored = self.db.execute('SELECT idx,key,envelope,digest FROM audit WHERE stream=? AND seq=? ORDER BY idx', (stream, row[0])).fetchall()
                expected = [(i, k, e, d) for i, (k, e, d, _) in enumerate(checked)]
                if old is None or row[6] != text or tuple(old) != (batch_digest, len(checked), skipped) or stored != expected:
                    raise ValueError('final conflict')
                if any(hashlib.sha256(e.encode()).hexdigest() != d for _, _, e, d in stored):
                    raise ValueError('final conflict')
                return {'saved': True, 'replay': True, 'audits': len(checked), 'skipped': skipped}
            self.db.execute("UPDATE conversation SET state='final_recorded',final=? WHERE stream=? AND seq=?", (text, stream, row[0]))
            self.db.execute('INSERT INTO turn_batch VALUES(?,?,?,?,?)', (stream, row[0], batch_digest, len(checked), skipped))
            if fault:
                fault('final')
            for idx, (key, env, d, _) in enumerate(checked):
                self.db.execute('INSERT INTO audit VALUES(?,?,?,?,?,?)', (stream, row[0], idx, key, env, d))
            if fault:
                fault('audits')
            return {'saved': True, 'replay': False, 'audits': len(checked), 'skipped': skipped}

    def retire_queued(self, authority, review, now):
        """Only called by the offline graph-locked operator after historical proof."""
        event = review['turn']
        seq = review['expectedSequence']
        policy = review['expectedPolicy']
        with self.transaction():
            stream, row = self._job(authority, event, policy)
            if row[0] != seq or row[3] != review['expectedSourceHash']:
                raise ValueError('source mismatch')
            key = (stream, seq)
            final = self.db.execute(
                "SELECT p.policy FROM producer p JOIN conversation c USING(stream,seq) "
                "JOIN turn_batch b USING(stream,seq) WHERE p.stream=? AND p.seq=? "
                "AND c.state='final_recorded' AND c.final IS NOT NULL", key).fetchone()
            if final != (policy,):
                raise ValueError('unresolved turn')
            lease = self.db.execute(
                'SELECT token,expires,prepared,receipt FROM worker_lease WHERE stream=? AND seq=?', key
            ).fetchone()
            action = 'retire_queued_v1'
            if row[7] == 'cancelled' and lease and lease[:3] == (1, 0, None):
                saved = json.loads(lease[3])
                if saved['action'] == action and saved['review'] == review:
                    return saved
            head = self.db.execute(
                "SELECT min(seq) FROM job WHERE stream=? AND state IN ('queued','leased')",
                (stream,)).fetchone()
            if lease or row[7] != 'queued' or head != (seq,):
                raise ValueError('not untouched queue head')
            self._clock(now)
            receipt = {'action': action, 'at': now, 'review': review}
            self.db.execute('INSERT INTO worker_lease VALUES(?,?,1,0,NULL,?)',
                            (*key, base.canonical(receipt)))
            self.db.execute("UPDATE job SET state='cancelled' WHERE stream=? AND seq=?", key)
            return receipt
