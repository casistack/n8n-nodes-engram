"""Keep original format 5 on existing/default stores. Never convert files."""
import sqlite3
from pathlib import Path
import deferred_journal_v5 as old
import schema6
from conversation import ConversationJournal


def version6(filename):
    p = Path(filename)
    if not p.exists():
        return False
    if p.is_symlink() or not p.is_file():
        raise ValueError('invalid journal')
    db = sqlite3.connect(p.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        return db.execute('PRAGMA user_version').fetchone() == (7,)
    finally:
        db.close()


def open_journal(filename, store):
    if version6(filename):
        return ConversationJournal(filename, store, lambda _: None)
    return old.JournalV5(filename, store)


def probe(filename, store):
    if version6(filename):
        return schema6.probe_format6(filename, store)
    return old.probe_format5(filename, store)
