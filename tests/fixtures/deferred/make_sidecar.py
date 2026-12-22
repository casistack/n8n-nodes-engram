"""Synthetic deferred-journal fixture (format 5 schema text, synthetic rows only).

argv: <sidecar path> [badformat]
Creates the journal in WAL mode with a queued source, a recorded final with an audit, and a fenced worker lease.
"""
import sqlite3
import sys

APP_ID = 0x45474C42
SCHEMA = (
    'CREATE TABLE owner(id INTEGER PRIMARY KEY CHECK(id=1),store TEXT NOT NULL)',
    'CREATE TABLE source(stream TEXT NOT NULL,seq INTEGER NOT NULL,event TEXT NOT NULL,body TEXT NOT NULL,digest TEXT NOT NULL,authority TEXT NOT NULL,PRIMARY KEY(stream,seq),UNIQUE(stream,event))',
    'CREATE TABLE conversation(stream TEXT NOT NULL,seq INTEGER NOT NULL,state TEXT NOT NULL,invocation TEXT,final TEXT,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))',
    'CREATE TABLE job(stream TEXT NOT NULL,seq INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))',
    'CREATE TABLE request(stream TEXT NOT NULL,seq INTEGER NOT NULL,wire TEXT NOT NULL,digest TEXT NOT NULL,policy TEXT NOT NULL,time_origin TEXT NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))',
    'CREATE TABLE worker_lease(stream TEXT NOT NULL,seq INTEGER NOT NULL,token INTEGER NOT NULL,expires INTEGER NOT NULL,prepared TEXT,receipt TEXT,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))',
    'CREATE TABLE worker_clock(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL)',
    'CREATE TABLE producer(stream TEXT NOT NULL,seq INTEGER NOT NULL,workflow TEXT NOT NULL,execution TEXT NOT NULL,instance TEXT NOT NULL,policy TEXT NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES source(stream,seq))',
    'CREATE TABLE turn_batch(stream TEXT NOT NULL,seq INTEGER NOT NULL,digest TEXT NOT NULL,audits INTEGER NOT NULL,skipped INTEGER NOT NULL,PRIMARY KEY(stream,seq),FOREIGN KEY(stream,seq) REFERENCES conversation(stream,seq))',
    'CREATE TABLE audit(stream TEXT NOT NULL,seq INTEGER NOT NULL,idx INTEGER NOT NULL,key TEXT NOT NULL,envelope TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(stream,seq,idx),UNIQUE(stream,key),FOREIGN KEY(stream,seq) REFERENCES turn_batch(stream,seq))',
)

target = sys.argv[1]
db = sqlite3.connect(target, isolation_level=None)
assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
db.execute('PRAGMA foreign_keys=ON')
db.execute('BEGIN')
for sql in SCHEMA:
    db.execute(sql)
db.execute('INSERT INTO owner VALUES(1,?)', ('a' * 64,))
db.execute('INSERT INTO worker_clock VALUES(1,0)')
for seq, ev, state, final, job in ((1, 'ev-1', 'admitted', None, 'queued'), (2, 'ev-2', 'final_recorded', 'synthetic final', 'committed')):
    db.execute('INSERT INTO source VALUES(?,?,?,?,?,?)', ('s1', seq, ev, 'synthetic body %d' % seq, '0' * 64, '{}'))
    db.execute('INSERT INTO conversation VALUES(?,?,?,?,?)', ('s1', seq, state, None, final))
    db.execute('INSERT INTO job VALUES(?,?,?)', ('s1', seq, job))
    db.execute('INSERT INTO producer VALUES(?,?,?,?,?,?)', ('s1', seq, 'wf', 'ex%d' % seq, 'inst', 'pol'))
db.execute('INSERT INTO turn_batch VALUES(?,?,?,?,?)', ('s1', 2, '1' * 64, 1, 0))
db.execute('INSERT INTO audit VALUES(?,?,?,?,?,?)', ('s1', 2, 0, 'automatic-audit-v2:' + '2' * 64, '{}', '3' * 64))
db.execute('INSERT INTO worker_lease VALUES(?,?,?,?,?,?)', ('s1', 1, 7, 99, 'prep', 'receipt'))
db.execute('PRAGMA application_id=%d' % APP_ID)
db.execute('PRAGMA user_version=%d' % (99 if len(sys.argv) > 2 else 5))
db.execute('COMMIT')
assert db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0
db.close()
