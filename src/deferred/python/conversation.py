"""Private journal experiment. Caller holds the graph lock before journal entry.
The current grant comes from a trusted resolver, never an inbound message.
A reservation is the sole permission to start. A crash leaves an unresolved
reservation, never a second permit. No personal graph lookup or tool grant.
"""

import json
import re

from deferred_journal_v4 import _host
from worker_journal import canonical, checked_authority

from schema6 import JournalV6, _audit_envelope, MAX_AGGREGATE, MAX_PAYLOADS, MAX_AUDITS


def field(value, limit=512):
    if (
        type(value) is not str
        or not value.strip()
        or len(value.encode()) > limit
        or "\0" in value
    ):
        raise ValueError("invalid field")
    return value


def payload(content):
    if type(content) is not dict:
        raise ValueError("missing content")
    if set(content) == {"text"}:
        field(content["text"], 65536)
    elif set(content) == {"attachmentId", "kind"}:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", field(content["attachmentId"])):
            raise ValueError("invalid attachment reference")
        if content["kind"] not in ("image", "audio", "video", "document"):
            raise ValueError("invalid media type")
    else:
        raise ValueError("unsupported content")
    return canonical(content)


class ConversationJournal(JournalV6):
    def __init__(self, filename, store, resolve):
        self.resolve = resolve
        super().__init__(filename, store)
        if self.db.execute(
            "SELECT 1 FROM chat_only JOIN source USING(stream,event) LIMIT 1"
        ).fetchone():
            self.db.close()
            raise ValueError("conflicting routes")

    def _scope(self, host, expected):
        host = _host(host)
        grant = self.resolve(dict(host))
        required = {
            "store",
            "issuer",
            "actor",
            "namespace",
            "membership",
            "revision",
            "policy",
        }
        if (
            type(grant) is not dict
            or set(grant) != required
            or grant["store"] != self.store
        ):
            raise ValueError("conversation forbidden")
        for k in required - {"revision"}:
            field(grant[k])
        if type(grant["revision"]) is not int or grant["revision"] < 1:
            raise ValueError("invalid grant revision")
        if expected is not None and canonical(grant) != expected:
            raise ValueError("membership changed")
        return self.key(grant), canonical(grant), canonical(host)

    def admit_request(
        self, authority, wire, time_origin, producer, fault=None, limit=4
    ):
        # R342 invokes this hook after source insertion inside BEGIN IMMEDIATE.
        def guard(stage):
            if stage == "source":
                key = self.key(authority), json.loads(wire)["request"]["turn"]
                if self.db.execute(
                    "SELECT 1 FROM chat_only WHERE stream=? AND event=?", key
                ).fetchone():
                    raise ValueError("event already reserved for conversation")
            if fault:
                fault(stage)

        return super().admit_request(
            authority, wire, time_origin, producer, guard, limit
        )

    def reserve(self, host, event, content, *, expected=None):
        encoded = payload(content)
        with self.transaction():
            stream, grant, producer = self._scope(host, expected)
            key = stream, field(event)
            if self.db.execute(
                "SELECT 1 FROM source WHERE stream=? AND event=?", key
            ).fetchone():
                raise ValueError("event already reserved for personal capture")
            old = self.db.execute(
                "SELECT grant,payload,final FROM chat_only WHERE stream=? AND event=?",
                key,
            ).fetchone()
            if old:
                if old[:2] != (grant, encoded):
                    raise ValueError("event conflict")
                return "replay" if old[2] is not None else "unresolved"
            self.db.execute(
                "INSERT INTO chat_only(stream,event,grant,producer,payload,after_seq) SELECT ?,?,?,?,?,COALESCE(MAX(seq),0) FROM source WHERE stream=?",
                (*key, grant, producer, encoded, stream),
            )
            return "start"

    def finish_chat(self, host, event, answer, *, expected=None, audits=None):
        if audits is None:
            audits = []
        if not isinstance(audits, list) or len(audits) > MAX_AUDITS:
            raise ValueError("audit count")
        checked = [_audit_envelope(item, i) for i, item in enumerate(audits)]
        if len({x[0] for x in checked}) != len(checked) or sum(len(x[1].encode()) for x in checked) > MAX_AGGREGATE or sum(x[3] for x in checked) > MAX_PAYLOADS:
            raise ValueError("audit capacity")
        encoded = canonical(audits)
        with self.transaction():
            stream, grant, producer = self._scope(host, expected)
            key = stream, field(event), grant, producer
            row = self.db.execute(
                "SELECT final,audits FROM chat_only WHERE stream=? AND event=? AND grant=? AND producer=?",
                key,
            ).fetchone()
            if not row or row not in ((None,None), (field(answer, 65536),encoded)):
                raise ValueError("final conflict")
            if row[0] is None:
                self.db.execute(
                    "UPDATE chat_only SET final=?,audits=? WHERE stream=? AND event=?",
                    (answer, encoded, stream, event),
                )

    def completed_history(self, host, window=50, *, expected=None, personal=None):
        if type(window) is not int or not 1 <= window <= 50:
            raise ValueError("invalid history window")
        with self.transaction():
            stream, grant, _ = self._scope(host, expected)
            rows = self.db.execute(
                "SELECT after_seq,ordinal,payload,final FROM chat_only WHERE stream=? AND grant=? AND final IS NOT NULL ORDER BY ordinal DESC LIMIT ?",
                (stream, grant, (window + 1) // 2),
            ).fetchall()
            history = []
            if personal is not None:
                # Only the trusted resolver may opt in, for this exact chat grant.
                scope = json.loads(grant)
                authority = checked_authority(personal["authority"])
                policy = personal["policyHash"]
                if (self.key(authority) != stream
                        or type(personal["revision"]) is not int
                        or any(personal[k] != scope[k] for k in ("membership", "revision", "policy"))
                        or not re.fullmatch("[0-9a-f]{64}", policy)):
                    raise ValueError("invalid history authority")
                # Personal seq N precedes every chat admitted after N and before N+1.
                # Job state is deliberately irrelevant to completed dialogue.
                turns = self.db.execute("""
                    SELECT s.seq,s.body,c.final FROM source s
                    JOIN conversation c USING(stream,seq)
                    JOIN producer p USING(stream,seq)
                    WHERE s.stream=? AND s.authority=? AND p.workflow=? AND p.policy=?
                    AND c.state='final_recorded' AND c.final IS NOT NULL
                    ORDER BY s.seq DESC LIMIT ?
                """, (stream, canonical(authority), host["workflow"], policy, (window+1)//2))
                rows.extend((seq, 0, payload({"text": text}), final)
                            for seq, text, final in turns)
                rows.sort(key=lambda row: row[:2], reverse=True)
            for _, _, body, answer in reversed(rows[:(window+1)//2]):
                human = json.loads(body)
                if payload(human) != body:
                    raise ValueError("invalid stored payload")
                history.extend([("human", human), ("assistant", field(answer, 65536))])
            return history[-window:]

    def chat_for_personal(self, host, authority, event, invocation, digest, policy, window):
        """Read only completed chat preceding this authenticated personal admission."""
        if type(window) is not int or not 1 <= window <= 50:
            raise ValueError("invalid history window")
        with self.transaction():
            self._bound(authority, event, host, policy)
            stream, turn = self._invocation_row(authority, event, invocation, digest)
            key, grant, _ = self._scope(host, None)
            if key != stream:
                raise ValueError("wrong chat stream")
            rows = self.db.execute("""
                SELECT after_seq,payload,final FROM chat_only
                WHERE stream=? AND grant=? AND final IS NOT NULL
                AND json_extract(producer,'$.workflow')=? AND after_seq<?
                ORDER BY ordinal DESC LIMIT ?
            """, (stream, grant, host['workflow'], turn[0], (window+1)//2)).fetchall()
            result = []
            for seq, raw, final in reversed(rows):
                human = json.loads(raw)
                if payload(human) != raw:
                    raise ValueError("invalid stored payload")
                result.append((seq, human, field(final, 65536)))
            return result
