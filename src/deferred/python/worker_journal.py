"""Laboratory format3: bound request + worker leases. Not a native worker/API/backend."""
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import sqlite3
import uuid

APP_ID = 0x45474C42  # EGLB: laboratory only, not an official storage format.
FIELDS = {'store','namespace','issuer','actor','bindingId','revision','subjectId','fingerprint'}


def canonical(data):
    return json.dumps(data,sort_keys=True,separators=(',',':'),ensure_ascii=False)


def checked_authority(value):
    if not isinstance(value,dict) or set(value)!=FIELDS:
        raise ValueError('authority shape')
    for key in FIELDS-{'revision'}:
        if not isinstance(value[key],str) or not value[key] or len(value[key].encode())>512:
            raise ValueError('authority field')
    for key in ('bindingId','subjectId'):
        if str(uuid.UUID(value[key]))!=value[key]:
            raise ValueError('authority UUID')
    if type(value['revision']) is not int or not 1<=value['revision']<=2147483647:
        raise ValueError('authority revision')
    for key in ('store','fingerprint'):
        if len(value[key])!=64 or any(c not in '0123456789abcdef' for c in value[key]):
            raise ValueError('authority fingerprint')
    return json.loads(canonical(value))


class Journal:
    def __init__(self,filename,store):
        if not isinstance(store,str) or len(store)!=64 or any(c not in '0123456789abcdef' for c in store):
            raise ValueError('store identity')
        path=Path(filename)
        # Existing files are inspected read-only before opening a writable connection.
        if path.exists():
            probe=sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True)
            try:
                if probe.execute('PRAGMA application_id').fetchone()[0]!=APP_ID or probe.execute('PRAGMA user_version').fetchone()[0]!=3:
                    raise ValueError('unsupported journal version')
                required={'owner','source','conversation','job','request','worker_lease','worker_clock'}
                tables={r[0] for r in probe.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if tables!=required:
                    raise ValueError('journal structure')
                if probe.execute('SELECT store FROM owner WHERE id=1').fetchone()!=(store,):
                    raise ValueError('store mismatch')
                if probe.execute('PRAGMA foreign_key_check').fetchone():
                    raise ValueError('journal reference corruption')
                missing=probe.execute('SELECT count(*) FROM source s LEFT JOIN conversation c USING(stream,seq) LEFT JOIN job j USING(stream,seq) LEFT JOIN request r USING(stream,seq) WHERE c.seq IS NULL OR j.seq IS NULL OR r.seq IS NULL').fetchone()[0]
                if missing:
                    raise ValueError('journal obligation missing')
                clock=probe.execute('SELECT last_ms FROM worker_clock WHERE id=1').fetchone()
                if clock is None or type(clock[0]) is not int or clock[0]<0:
                    raise ValueError('worker clock missing or invalid')
                broken=probe.execute("SELECT count(*) FROM job j LEFT JOIN worker_lease l USING(stream,seq) WHERE j.state IN ('leased','committed') AND l.seq IS NULL").fetchone()[0]
                if broken:
                    raise ValueError('worker lease obligation missing')
            finally:
                probe.close()
        self.db=sqlite3.connect(filename,timeout=5,isolation_level=None)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.execute('PRAGMA foreign_keys=ON')
        with self.transaction():
            self.db.execute('''CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1),store TEXT NOT NULL)''')
            old=self.db.execute('SELECT store FROM owner WHERE id=1').fetchone()
            if old and old[0]!=store:
                raise ValueError('store mismatch')
            self.db.execute('INSERT OR IGNORE INTO owner VALUES(1,?)',(store,))
            self.db.execute('''CREATE TABLE IF NOT EXISTS source(
              stream TEXT NOT NULL,seq INTEGER NOT NULL,event TEXT NOT NULL,body TEXT NOT NULL,
              digest TEXT NOT NULL,authority TEXT NOT NULL,PRIMARY KEY(stream,seq),UNIQUE(stream,event))''')
            self.db.execute('''CREATE TABLE IF NOT EXISTS conversation(
              stream TEXT NOT NULL,seq INTEGER NOT NULL,state TEXT NOT NULL,invocation TEXT,final TEXT,
              PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))''')
            self.db.execute('''CREATE TABLE IF NOT EXISTS job(
              stream TEXT NOT NULL,seq INTEGER NOT NULL,state TEXT NOT NULL,
              PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))''')
            self.db.execute('''CREATE TABLE IF NOT EXISTS request(
              stream TEXT NOT NULL,seq INTEGER NOT NULL,wire TEXT NOT NULL,digest TEXT NOT NULL,
              policy TEXT NOT NULL,time_origin TEXT NOT NULL,PRIMARY KEY(stream,seq),
              FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))''')
            self.db.execute('''CREATE TABLE IF NOT EXISTS worker_lease(
              stream TEXT NOT NULL,seq INTEGER NOT NULL,token INTEGER NOT NULL,expires INTEGER NOT NULL,
              prepared TEXT,receipt TEXT,PRIMARY KEY(stream,seq),
              FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))''')
            self.db.execute('''CREATE TABLE IF NOT EXISTS worker_clock(
              id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL)''')
            self.db.execute('INSERT OR IGNORE INTO worker_clock VALUES(1,0)')
            self.db.execute('PRAGMA application_id='+str(APP_ID))
            self.db.execute('PRAGMA user_version=3')
        self.store=store

    @contextmanager
    def transaction(self):
        self.db.execute('BEGIN IMMEDIATE')
        try:
            yield
            self.db.execute('COMMIT')
        except BaseException:
            self.db.execute('ROLLBACK')
            raise

    def key(self,authority):
        # Intentionally excludes subject/binding/revision. Reassignment is NOT a new upstream event.
        return hashlib.sha256(canonical({k:authority[k] for k in ('store','namespace','issuer','actor')}).encode()).hexdigest()

    def _admit_body(self,authority,event,body,fault=None,limit=4,replay_check=None):
        authority=checked_authority(authority)
        if authority['store']!=self.store:
            raise ValueError('store mismatch')
        if not isinstance(event,str) or not event or len(event.encode())>512:
            raise ValueError('event identity')
        if not isinstance(body,str) or not body or len(body.encode())>65536:
            raise ValueError('source capacity')
        stream=self.key(authority);digest=hashlib.sha256(body.encode()).hexdigest();encoded=canonical(authority)
        with self.transaction():
            old=self.db.execute('SELECT seq,body,digest,authority FROM source WHERE stream=? AND event=?',(stream,event)).fetchone()
            if old:
                if old[1:3]!=(body,digest):
                    raise ValueError('source conflict')
                if old[3]!=encoded:
                    raise ValueError('admitted authority changed')
                if replay_check:
                    replay_check()
                state=self.db.execute('SELECT state FROM job WHERE stream=? AND seq=?',(stream,old[0])).fetchone()
                if state is None:
                    raise ValueError('job obligation missing')
                return {'status':'admitted','enrichment':state[0],'stream':stream,'seq':old[0],'replay':True}
            queued=self.db.execute("SELECT count(*) FROM job WHERE stream=? AND state IN ('queued','failed','leased')",(stream,)).fetchone()[0]
            if queued>=limit:
                raise ValueError('backpressure')
            seq=self.db.execute('SELECT coalesce(max(seq),0)+1 FROM source WHERE stream=?',(stream,)).fetchone()[0]
            self.db.execute('INSERT INTO source VALUES(?,?,?,?,?,?)',(stream,seq,event,body,digest,encoded))
            if fault:
                fault('source')
            self.db.execute("INSERT INTO conversation VALUES(?,?,'admitted',NULL,NULL)",(stream,seq))
            self.db.execute("INSERT INTO job VALUES(?,?,'queued')",(stream,seq))
            if fault:
                fault('job')
            return {'status':'admitted','enrichment':'queued','stream':stream,'seq':seq,'replay':False}

    def start(self,authority,event,invocation,expected_digest=None):
        authority=checked_authority(authority)
        if authority['store']!=self.store or not isinstance(invocation,str) or not invocation:
            raise ValueError('start identity')
        stream=self.key(authority)
        with self.transaction():
            row=self.db.execute('SELECT s.seq,s.authority,s.body,s.digest,j.state FROM source s JOIN job j USING(stream,seq) WHERE s.stream=? AND s.event=?',(stream,event)).fetchone()
            if not row or row[1]!=canonical(authority):
                raise ValueError('admitted authority changed')
            if row[4]=='cancelled':
                raise ValueError('source cancelled')
            actual=hashlib.sha256(row[2].encode()).hexdigest()
            if actual!=row[3] or (expected_digest is not None and expected_digest!=actual):
                raise ValueError('admitted source changed')
            return self.db.execute("UPDATE conversation SET state='started',invocation=? WHERE stream=? AND seq=? AND state='admitted'",(invocation,stream,row[0])).rowcount==1

    def _invocation_row(self,authority,event,invocation,digest):
        authority=checked_authority(authority)
        if authority['store']!=self.store:
            raise ValueError('store mismatch')
        stream=self.key(authority)
        row=self.db.execute('SELECT s.seq,s.authority,s.body,s.digest,c.state,c.invocation,c.final,j.state FROM source s JOIN conversation c USING(stream,seq) JOIN job j USING(stream,seq) WHERE s.stream=? AND s.event=?',(stream,event)).fetchone()
        if not row or row[1]!=canonical(authority) or row[5]!=invocation or row[4] not in ('started','final_recorded') or row[7]=='cancelled':
            raise ValueError('invocation authority')
        if hashlib.sha256(row[2].encode()).hexdigest()!=digest or row[3]!=digest:
            raise ValueError('admitted source changed')
        return stream,row

    def read(self,authority,event,invocation,digest,max_bytes=262144):
        with self.transaction():
            stream,row=self._invocation_row(authority,event,invocation,digest)
            # Never expose another binding's source after reassignment, even within the same actor stream.
            records=self.db.execute("SELECT s.seq,s.body,j.state,s.digest FROM source s JOIN job j USING(stream,seq) WHERE s.stream=? AND s.authority=? AND j.state IN ('queued','failed','leased') ORDER BY s.seq",(stream,canonical(authority))).fetchall()
            if any(hashlib.sha256(r[1].encode()).hexdigest()!=r[3] for r in records):
                raise ValueError('pending source changed')
            pending=[r[:3] for r in records]
            if sum(len(r[1].encode()) for r in pending)>max_bytes:
                raise ValueError('pending context capacity')
            rows=self.db.execute("SELECT s.seq,s.body,c.final FROM source s JOIN conversation c USING(stream,seq) JOIN job j USING(stream,seq) WHERE s.stream=? AND s.authority=? AND s.seq<? AND j.state!='cancelled' ORDER BY s.seq DESC LIMIT 50",(stream,canonical(authority),row[0])).fetchall()
            history=[]
            for seq,body,final in reversed(rows):
                history.append({'sequence':seq,'role':'human','content':body})
                if final is not None:
                    history.append({'sequence':seq,'role':'ai','content':final})
            history=history[-50:]
            if sum(len(r['content'].encode()) for r in history)>1048576:
                raise ValueError('history context capacity')
            return {'source':row[2],'sequence':row[0],'pendingSources':pending,'failedSequences':[r[0] for r in pending if r[2]=='failed'],'freshness':'unresolved' if pending else 'settled','journalHistory':history}

    def finish(self,authority,event,invocation,digest,text):
        if not isinstance(text,str) or not text or len(text.encode())>65536:
            raise ValueError('final capacity')
        with self.transaction():
            stream,row=self._invocation_row(authority,event,invocation,digest)
            if row[6] is not None:
                if row[6]!=text:
                    raise ValueError('final conflict')
                return {'saved':True,'replay':True}
            self.db.execute("UPDATE conversation SET state='final_recorded',final=? WHERE stream=? AND seq=?",(text,stream,row[0]))
            return {'saved':True,'replay':False}

    def close(self):
        self.db.close()

    def admit_request(self,authority,wire,time_origin,fault=None,limit=4):
        """Caller must validate complete request/policy using the actual Zod preparation first."""
        authority=checked_authority(authority)
        if not isinstance(wire,str) or len(wire.encode())>524288 or time_origin not in ('admission','upstream'):
            raise ValueError('request capacity or time origin')
        record=json.loads(wire)
        if set(record)!={'version','admittedAt','request','requestHash','policyHash'} or record['version']!='lab-deferred-request-1':
            raise ValueError('request record')
        r=record['request'];source=r['source']
        if (r['namespace'],r['issuer'],r['actorReference'])!=(authority['namespace'],authority['issuer'],authority['actor']):
            raise ValueError('request actor mismatch')
        if source['eventTime']['mode']!='explicit':
            raise ValueError('source time unresolved')
        if time_origin=='admission' and source['eventTime']['value']!=record['admittedAt']:
            raise ValueError('source time mismatch')
        policy=record['policyHash']
        if not isinstance(policy,str) or len(policy)!=64 or any(c not in '0123456789abcdef' for c in policy):
            raise ValueError('policy fingerprint')
        stream=self.key(authority);event=r['turn'];body=source['content']
        def replay_check():
            old=self.db.execute('SELECT q.wire,q.time_origin FROM request q JOIN source s USING(stream,seq) WHERE s.stream=? AND s.event=?',(stream,event)).fetchone()
            if old is None:
                raise ValueError('request obligation missing')
            before=json.loads(old[0]);after=json.loads(wire)
            before.pop('admittedAt');after.pop('admittedAt')
            if time_origin=='admission':
                before['request']['source']['eventTime'].pop('value')
                after['request']['source']['eventTime'].pop('value')
                before.pop('requestHash');after.pop('requestHash')
            if old[1]!=time_origin or before!=after:
                raise ValueError('request conflict')
        digest=hashlib.sha256(wire.encode()).hexdigest()
        def insert(stage):
            if stage=='source':
                seq=self.db.execute('SELECT seq FROM source WHERE stream=? AND event=?',(stream,event)).fetchone()[0]
                self.db.execute('INSERT INTO request VALUES(?,?,?,?,?,?)',(stream,seq,wire,digest,policy,time_origin))
            if fault:
                fault(stage)
        return self._admit_body(authority,event,body,fault=insert,limit=limit,replay_check=replay_check)

    def _clock(self,now):
        if type(now) is not int or now<0:
            raise ValueError('invalid backend clock')
        last=self.db.execute('SELECT last_ms FROM worker_clock WHERE id=1').fetchone()
        if last is None or now<last[0]:
            raise ValueError('backend clock regression')
        self.db.execute('UPDATE worker_clock SET last_ms=? WHERE id=1',(now,))

    def _job(self,authority,event,policy):
        authority=checked_authority(authority)
        if authority['store']!=self.store:
            raise ValueError('store mismatch')
        stream=self.key(authority)
        row=self.db.execute('SELECT s.seq,s.authority,s.body,s.digest,q.wire,q.digest,q.policy,j.state FROM source s JOIN request q USING(stream,seq) JOIN job j USING(stream,seq) WHERE s.stream=? AND s.event=?',(stream,event)).fetchone()
        if not row or row[1]!=canonical(authority) or row[6]!=policy:
            raise ValueError('job authority or policy changed')
        if hashlib.sha256(row[2].encode()).hexdigest()!=row[3] or hashlib.sha256(row[4].encode()).hexdigest()!=row[5]:
            raise ValueError('job source changed')
        record=json.loads(row[4]);request=record['request']
        if request['source']['content']!=row[2] or request['turn']!=event or record['policyHash']!=policy or (request['namespace'],request['issuer'],request['actorReference'])!=(authority['namespace'],authority['issuer'],authority['actor']):
            raise ValueError('job request/source mismatch')
        return stream,row

    # R126: journal claim lease. Default (old callers, D<=60000) stays 90000. The trusted TS worker derives
    # min(180000, max(90000, D+30000)) from the policy-hashed descriptor so the fence covers the graph lease.
    CLAIM_LEASE_DEFAULT_MS=90000
    CLAIM_LEASE_MAX_MS=180000

    @classmethod
    def checked_lease_ms(cls,lease_ms):
        if type(lease_ms) is not int or lease_ms<cls.CLAIM_LEASE_DEFAULT_MS or lease_ms>cls.CLAIM_LEASE_MAX_MS:
            raise ValueError('invalid claim lease')
        return lease_ms

    def claim(self,authority,now,policy,lease_ms=CLAIM_LEASE_DEFAULT_MS):
        lease_ms=self.checked_lease_ms(lease_ms)
        authority=checked_authority(authority)
        if authority['store']!=self.store:
            raise ValueError('store mismatch')
        stream=self.key(authority)
        with self.transaction():
            self._clock(now)
            # Do not skip a stale predecessor automatically; explicit cancellation/review is required.
            row=self.db.execute("SELECT s.event FROM source s JOIN job j USING(stream,seq) WHERE s.stream=? AND j.state IN ('queued','leased') ORDER BY s.seq LIMIT 1",(stream,)).fetchone()
            if not row:
                return None
            event=row[0];stream,source=self._job(authority,event,policy);seq=source[0]
            lease=self.db.execute('SELECT token,expires,prepared FROM worker_lease WHERE stream=? AND seq=?',(stream,seq)).fetchone()
            if source[7]=='leased' and lease is None:
                raise ValueError('worker lease obligation missing')
            if lease and lease[1]>now:
                return None
            token=lease[0]+1 if lease else 1
            if token>2147483647:
                raise ValueError('fence capacity')
            expires=now+lease_ms
            self.db.execute('INSERT OR REPLACE INTO worker_lease VALUES(?,?,?,?,?,NULL)',(stream,seq,token,expires,lease[2] if lease else None))
            self.db.execute("UPDATE job SET state='leased' WHERE stream=? AND seq=?",(stream,seq))
            return {'stream':stream,'event':event,'sequence':seq,'token':token,'expires':expires,'record':json.loads(source[4]),'policy':policy,'prepared':lease[2] if lease else None}

    def _fence(self,ticket,authority,now,policy):
        self._clock(now)
        stream,source=self._job(authority,ticket['event'],policy)
        lease=self.db.execute('SELECT token,expires,prepared,receipt FROM worker_lease WHERE stream=? AND seq=?',(stream,source[0])).fetchone()
        if ticket['stream']!=stream or ticket['sequence']!=source[0] or not lease or lease[0]!=ticket['token'] or lease[1]<=now or source[7]!='leased':
            raise ValueError('stale worker fence')
        return stream,source,lease

    def assert_lease(self,ticket,authority,now,policy):
        with self.transaction():
            self._fence(ticket,authority,now,policy)
        return True

    def prepare(self,ticket,authority,now,policy,payload):
        if not isinstance(payload,str) or len(payload.encode())>65536:
            raise ValueError('prepared capacity')
        # Native provider/evidence DATA validation is the future fixed worker's responsibility.
        json.loads(payload)
        with self.transaction():
            stream,source,lease=self._fence(ticket,authority,now,policy)
            if lease[2] is not None and lease[2]!=payload:
                raise ValueError('prepared conflict')
            self.db.execute('UPDATE worker_lease SET prepared=? WHERE stream=? AND seq=?',(payload,stream,source[0]))

    def complete_observation(self,ticket,authority,now,policy,receipt):
        """DATA observation only: caller MUST verify actual native graph commit under graph lock."""
        if not isinstance(receipt,str) or len(receipt.encode())>65536:
            raise ValueError('receipt capacity')
        json.loads(receipt)
        with self.transaction():
            self._clock(now)
            stream,source=self._job(authority,ticket['event'],policy)
            old=self.db.execute('SELECT token,receipt FROM worker_lease WHERE stream=? AND seq=?',(stream,source[0])).fetchone()
            if source[7]=='committed':
                if not old or old[0]!=ticket['token'] or old[1]!=receipt:
                    raise ValueError('completion conflict')
                return {'replay':True}
            stream,source,lease=self._fence(ticket,authority,now,policy)
            self.db.execute('UPDATE worker_lease SET receipt=? WHERE stream=? AND seq=?',(receipt,stream,source[0]))
            self.db.execute("UPDATE job SET state='committed' WHERE stream=? AND seq=?",(stream,source[0]))
            return {'replay':False}

    def cancel(self,authority,event,now):
        authority=checked_authority(authority)
        if authority['store']!=self.store:
            raise ValueError('store mismatch')
        stream=self.key(authority)
        with self.transaction():
            self._clock(now)
            row=self.db.execute('SELECT seq,authority FROM source WHERE stream=? AND event=?',(stream,event)).fetchone()
            if not row or row[1]!=canonical(authority):
                raise ValueError('cancel authority')
            self.db.execute("UPDATE job SET state='cancelled' WHERE stream=? AND seq=?",(stream,row[0]))
