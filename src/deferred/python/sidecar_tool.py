"""Engram deferred-memory helper: capability preflight and lifecycle inspection for the deferred journal.

Subcommands (argv[1]); every result is one JSON object on stdout, exit 0 = ran (the result may still say ok:false).
  caps                         -> interpreter capability report (version, pidfd_open, pidfd_send_signal, sqlite, /proc)
  canary <nonce>               -> prints {"ready":true,"pid":N} then blocks reading stdin (ended by the preflight reaper)
  inspect <sidecar>            -> read-only (mode=ro URI, no WAL checkpoint): format, integrity, counts, pending, logical digest
  backup <sidecar> <dest>      -> SQLite online backup into a new file (O_EXCL), fsync, then inspect(dest)
  stage <export copy> <dest>   -> restore only: online backup into a new file (O_EXCL), converted to WAL mode and
                                  checkpointed (TRUNCATE) as the journal creator does, fsync, inspect; source read-only
  checkpoint <sidecar>       -> lifecycle only, under the graph lock: PRAGMA wal_checkpoint(TRUNCATE); ok only if not
                                  busy and the logical digest is unchanged. Writes the main db file (no logical change).
Exit 2 = usage. inspect/backup never write <sidecar> content (a mode=ro open may create an empty -wal); never deletes.
Paths are passed to SQLite as fully percent-encoded file: URIs, so '%', '?' and '#' in a path cannot select another file.
"""
import hashlib
import json
import os
import signal
import sqlite3
import sys
from urllib.parse import quote

APP_ID = 0x45474C42  # application_id written by the deferred journal
KNOWN_FORMATS = (5, 6, 7)
TERMINAL_JOB = ('committed', 'cancelled')


def out(obj):
    sys.stdout.write(json.dumps(obj, sort_keys=True, separators=(',', ':')))
    sys.stdout.flush()


def caps():
    v = sys.version_info
    out({'version': [v[0], v[1], v[2]], 'pidfd_open': hasattr(os, 'pidfd_open'),
         'pidfd_send_signal': hasattr(signal, 'pidfd_send_signal'), 'proc': os.path.exists('/proc/self/stat'),
         'sqlite': sqlite3.sqlite_version, 'wal': True})
    return 0


def canary(nonce):
    out({'ready': True, 'pid': os.getpid(), 'nonce': nonce})
    sys.stdout.write('\n')
    sys.stdout.flush()
    sys.stdin.buffer.read()  # blocks until killed or stdin closed
    return 0


def _uri(path, mode):
    return 'file:%s?mode=%s' % (quote(os.path.abspath(path), safe='/'), mode)


def _ro(path):
    if os.path.islink(path) or not os.path.isfile(path):
        raise ValueError('sidecar not a regular file')
    return sqlite3.connect(_uri(path, 'ro'), uri=True, isolation_level=None)


def _inspect(path):
    db = _ro(path)
    try:
        app = db.execute('PRAGMA application_id').fetchone()[0]
        fmt = db.execute('PRAGMA user_version').fetchone()[0]
        if app != APP_ID or fmt not in KNOWN_FORMATS:
            return {'ok': False, 'reason': 'sidecar_format_unknown', 'applicationId': app, 'format': fmt}
        db.execute('BEGIN')  # one read snapshot for every count and the digest
        integrity = db.execute('PRAGMA integrity_check').fetchall()
        fk = db.execute('PRAGMA foreign_key_check').fetchall()
        tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        h = hashlib.sha256()
        counts = {}
        for t in tables:
            rows = sorted(json.dumps(list(r), separators=(',', ':'), ensure_ascii=False) for r in db.execute('SELECT * FROM "%s"' % t.replace('"', '""')))
            counts[t] = len(rows)
            h.update(('T:%s:%d\n' % (t, len(rows))).encode())
            for r in rows:
                h.update(r.encode() + b'\n')
        pending_conv = db.execute("SELECT count(*) FROM conversation WHERE state!='final_recorded'").fetchone()[0]
        if fmt in (6, 7):
            pending_conv += db.execute('SELECT count(*) FROM chat_only WHERE final IS NULL').fetchone()[0]
        pending_job = db.execute("SELECT count(*) FROM job WHERE state NOT IN (?,?)", TERMINAL_JOB).fetchone()[0]
        open_fence = db.execute('SELECT count(*) FROM worker_lease WHERE prepared IS NOT NULL OR receipt IS NOT NULL').fetchone()[0]
        db.execute('COMMIT')
        ok = integrity == [('ok',)] and not fk
        return {'ok': ok, 'reason': None if ok else 'sidecar_integrity', 'applicationId': app, 'format': fmt,
                'counts': counts, 'pending': {'conversation': pending_conv, 'job': pending_job, 'leaseWithFence': open_fence},
                'logicalSha256': h.hexdigest()}
    finally:
        db.close()


def inspect(path):
    try:
        out(_inspect(path))
    except (sqlite3.Error, ValueError, OSError) as e:
        out({'ok': False, 'reason': 'sidecar_unreadable', 'error': type(e).__name__})
    return 0


def backup(src, dest):
    try:
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)  # never overwrite
        os.close(fd)
        s = _ro(src)
        d = sqlite3.connect(dest, isolation_level=None)
        try:
            s.backup(d)  # consistent snapshot including committed WAL frames; source untouched
            d.execute('PRAGMA journal_mode=DELETE')
        finally:
            d.close()
            s.close()
        fd = os.open(dest, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        res = _inspect(dest)
        res['dest'] = os.path.basename(dest)
        out(res)
    except FileExistsError:
        out({'ok': False, 'reason': 'backup_dest_exists'})
    except (sqlite3.Error, ValueError, OSError) as e:
        out({'ok': False, 'reason': 'backup_failed', 'error': type(e).__name__})
    return 0


def _fsync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def stage(src, dest):
    """Restore staging: online backup of a (read-only) export copy into a new private file, then convert the new file
    to the journal's live WAL mode exactly as create_format5 does (journal_mode=WAL, wal_checkpoint(TRUNCATE)). The
    source is opened read-only and never converted. Ok only if the staged file is format 5, in WAL mode, fully
    checkpointed (no -wal content), fsynced, and its logical digest equals the source's."""
    try:
        before = _inspect(src)
        if not before.get('ok'):
            out({'ok': False, 'reason': before.get('reason') or 'sidecar_unreadable'})
            return 0
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)  # never overwrite
        os.close(fd)
        s = _ro(src)
        d = sqlite3.connect(dest, isolation_level=None)
        try:
            s.backup(d)
            if d.execute('PRAGMA journal_mode=WAL').fetchone() != ('wal',):
                raise ValueError('journal mode unavailable')
            # SQLite 3.37 opens the WAL lazily after a mode switch. Read the staged
            # header before checkpointing and require the original journal format.
            if d.execute('PRAGMA user_version').fetchone() != (before['format'],):
                raise ValueError('staged journal format changed')
            if d.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone() != (0, 0, 0):
                raise ValueError('journal checkpoint incomplete')
        finally:
            d.close()
            s.close()
        _fsync(dest)
        res = _inspect(dest)
        d = sqlite3.connect(_uri(dest, 'ro'), uri=True, isolation_level=None)
        try:
            mode = d.execute('PRAGMA journal_mode').fetchone()[0]
        finally:
            d.close()
        # Derived files of the staged copy: only an empty -wal (all frames checkpointed) and the -shm index may exist;
        # they belong to this new private file and are removed so the rename moves one self-contained file.
        wal = dest + '-wal'
        if os.path.exists(wal) and os.path.getsize(wal) != 0:
            out({'ok': False, 'reason': 'stage_wal_not_empty'})
            return 0
        for derived in (wal, dest + '-shm'):
            if os.path.exists(derived):
                os.unlink(derived)
        _fsync(os.path.dirname(os.path.abspath(dest)))
        if mode != 'wal':
            out({'ok': False, 'reason': 'stage_mode', 'mode': mode})
            return 0
        if res.get('ok') and res['logicalSha256'] != before['logicalSha256']:
            res = {'ok': False, 'reason': 'stage_logical_mismatch'}
        res['dest'] = os.path.basename(dest)
        res['mode'] = mode
        out(res)
    except FileExistsError:
        out({'ok': False, 'reason': 'stage_dest_exists'})
    except (sqlite3.Error, ValueError, OSError) as e:
        out({'ok': False, 'reason': 'stage_failed', 'error': type(e).__name__})
    return 0


def checkpoint(path):
    try:
        before = _inspect(path)
        if not before.get('ok'):
            out({'ok': False, 'reason': before.get('reason') or 'sidecar_unreadable'})
            return 0
        db = sqlite3.connect(_uri(path, 'rw'), uri=True, isolation_level=None, timeout=0)
        try:
            busy, log, done = db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
        finally:
            db.close()
        after = _inspect(path)
        ok = busy == 0 and after.get('ok') and after['logicalSha256'] == before['logicalSha256']
        out({'ok': bool(ok), 'reason': None if ok else 'checkpoint_incomplete', 'busy': busy, 'log': log, 'checkpointed': done,
             'logicalSha256': after.get('logicalSha256')})
    except (sqlite3.Error, ValueError, OSError) as e:
        out({'ok': False, 'reason': 'checkpoint_failed', 'error': type(e).__name__})
    return 0


def main(argv):
    if len(argv) == 3 and argv[1] == 'checkpoint':
        return checkpoint(argv[2])
    if len(argv) == 2 and argv[1] == 'caps':
        return caps()
    if len(argv) == 3 and argv[1] == 'canary':
        return canary(argv[2])
    if len(argv) == 3 and argv[1] == 'inspect':
        return inspect(argv[2])
    if len(argv) == 4 and argv[1] == 'backup':
        return backup(argv[2], argv[3])
    if len(argv) == 4 and argv[1] == 'stage':
        return stage(argv[2], argv[3])
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
