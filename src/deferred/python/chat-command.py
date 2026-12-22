"""Private synthetic bridge. No unauthenticated fallback, no worker or graph route."""
import json
import sys
from conversation import ConversationJournal, canonical, field, payload

def main():
    raw = sys.stdin.buffer.readline(1048577)
    if len(raw) > 1048576 or not raw.endswith(b'\n'):
        raise ValueError('capacity')
    x = json.loads(raw)
    grant, host = x['grant'], x['host']
    event = field(x['event'])
    if x['op'] == 'personal_chat_read':
        from pathlib import Path
        if not Path(x['filename']).is_file():
            raise ValueError('missing journal')
        journal = ConversationJournal(x['filename'], grant['store'], lambda _:grant)
        try:
            return journal.chat_for_personal(host,x['authority'],event,x['invocation'],
                                             x['digest'],x['policy'],x['window'])
        finally:
            journal.close()
    body = payload(x['content'])
    op = x['op']
    if op not in ('start','read','finish'):
        raise ValueError('invalid operation')
    journal = ConversationJournal(x['filename'], grant['store'], lambda _:grant)
    try:
        key = journal.key(grant), event, canonical(grant), canonical(host), body
        if op == 'start':
            # Unresolved is considered only for the exact owner below. Never reopen a final.
            if journal.reserve(host,event,x['content']) not in ('start','unresolved'):
                raise ValueError('replay')
        row = journal.db.execute('SELECT final FROM chat_only WHERE stream=? AND event=? AND grant=? AND producer=? AND payload=?',key).fetchone()
        if row is None or (op != 'finish' and row[0] is not None):
            raise ValueError('invalid reservation')
        if op == 'finish':
            journal.finish_chat(host,event,x['text'],audits=x['audits'])
            return True
        return journal.completed_history(host,x['window'], personal=x.get('personalHistory'))
    finally:
        journal.close()

try:
    print(canonical(main()))
except Exception:
    sys.exit(1)
