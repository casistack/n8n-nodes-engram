import json
import sys
from dispatch import open_journal as Journal

# PRIVATE LAB format-5 command (plan064 R34: JournalV5; format-4 rules unchanged). Identical to the qualified format-3 worker command except: JournalV5, and
# 'admit' REQUIRES the producer host (actual native context) which is bound atomically with the source.
try:
    raw=sys.stdin.buffer.read(524289)
    if len(raw)>524288:
        raise ValueError('command capacity')
    x=json.loads(raw)
    if x['operation']=='admit' and x.get('mixed') is True:
        from conversation import ConversationJournal
        j=ConversationJournal(x['filename'],x['authority']['store'],lambda _:None)
    else:
        j=Journal(x['filename'],x['authority']['store'])
    try:
        op=x['operation']
        if op=='admit':
            result=j.admit_request(x['authority'],x['wire'],x['timeOrigin'],x['producer'])
        elif op=='claim':
            # R126: exact keys; leaseMs optional (absent => 90000 default) and range-checked by the journal.
            keys=set(x)-{'leaseMs'}
            if keys!={'operation','filename','authority','ticket','now','policy'} or x['ticket'] is not None:
                raise ValueError('claim command keys')
            result=j.claim(x['authority'],x['now'],x['policy'],x.get('leaseMs',j.CLAIM_LEASE_DEFAULT_MS))
        elif op=='assert':
            result={'valid':j.assert_lease(x['ticket'],x['authority'],x['now'],x['policy'])}
        elif op=='complete':
            result=j.complete_observation(x['ticket'],x['authority'],x['now'],x['policy'],x['receipt'])
        elif op=='release':
            result=j.release_until(x['ticket'],x['authority'],x['now'],x['policy'],x['notBefore'])
        elif op=='exhaust':
            result=j.fail_exhausted(x['ticket'],x['authority'],x['now'],x['policy'])
        elif op=='cancelObserved':
            result=j.cancel_observed(x['ticket'],x['authority'],x['now'],x['policy'],x['receipt'])
        elif op=='resolveFailed':
            result=j.resolve_failed(x['authority'],x['event'],x['now'],x['policy'],x['expectedSequence'],x['receipt'])
        elif op=='resolveFailedRetired':
            result=j.resolve_failed_retired(x['authority'],x['event'],x['now'],x['policy'],x['expectedSequence'],x['receipt'])
        elif op=='retireQueued':
            result=j.retire_queued(x['authority'],x['input'],x['now'])
        elif op=='inspectFailed':
            result=j.inspect_failed(x['actor'])
        else:
            raise ValueError('unknown command')
        print(json.dumps({'ok':True,'result':result},ensure_ascii=False))
    finally:
        j.close()
except Exception:
    print(json.dumps({'ok':False}))
    sys.exit(1)
