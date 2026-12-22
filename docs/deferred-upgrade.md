# Deferred memory activation and recovery

## Installation and activation are separate
See [Deferred Memory](deferred-memory.md) for budget configuration, worker operation and failed-turn recovery. Use configured execution budgets on personal Capture and Memory. Python 3.9 or later is required.

Keep legacy workflows on their original stores with Deferred Memory and Deferred Capture disabled. Existing explicit settings still apply. Do not enable deferred operation for Neo4j. For embedded operation use one trusted execution process, controlled workflow editors, a persistent local Linux filesystem with atomic rename, hard links and directory sync, and a verified absolute Python interpreter with SQLite, pidfd and proc support. Confirm preflight as the service account. Do not use wait/resume, untrusted workflow editors or cross-process turn routing.

Stop ingress and schedules before activation. Inventory every reader and writer sharing the graph. Keep its original workflow ID, absolute path, ownership and identity mapping. Verify historical recall and bindings on an isolated restored copy. Legacy readers can be refused once the journal exists. Do not alter SQLite version fields. A pre-existing experimental journal needs separate review. Do not convert it in place.

## Identity boundary

Use a trusted membership producer immediately before Engram Authorisation. Restrict the policy credential to its exact workflow ID, producer name and output zero, issuer, namespace, permitted routes, consumer names and minimum revision. Require one verified current decision per execution. Use a stable unique event ID and canonical actor, reject stale or conflicting aliases, verify attachment origin and event scope, and enforce privileged calls independently in each child workflow. No AI output, message text, session ID or shared parent workflow ID grants permission. Preserve separate tool sets. Do not enable if the issuer cannot enforce these conditions.

Only on a brand-new authority domain with a verified graph and no prior revocations, provision once as the service account from the installed package directory.

    node -e "require('./dist/deferred/MembershipLedger').provisionMembership(process.argv[1])" /absolute/path/workflowId-engram.json

Verify the adjacent .membership-v1 ledger has mode 0600. Never initialise over lost or uncertain revocations. For existing authority, independently verify the latest ledger and issuer checkpoint before authorising any read.

Configure personal Admin Capture with Deferred Capture set to Queue and its Memory set to Enabled. Set fallback Memory to Conversation Only. Require Engram Authorisation on each of those three nodes. Grant shared history only explicitly. Keep each branch's prompts, credentials and tools distinct. Set the separate worker to Process One Queued Turn using the original workflow ID, matching binding, policy, credentials and Python path. Start manually. Check duplicate refusal, guest isolation, history order, one final, audits, graph recall and worker receipts. A queued source is not an accepted fact. Never retry a denied turn under another identity.

## Mandatory revocation before reassignment

A previously issued membership decision does not contain a graph binding fingerprint. Never reassign a live actor. Stop ingress, decision issuance, workers and replay sources. Drain or fence every in-flight execution and inventory all aliases, issuers, namespaces and prior memberships. For each old membership, use the trusted revoke route at its highest issued revision and require the Revoked output. Verify the durable ledger against the issuer. Refuse delayed decisions on both routes. Stop if any membership is unknown or unconfirmed.

Review pending jobs under the original identity. Never transfer work. Change the graph binding only after all old grants are fenced. A graph revocation is terminal. For a replacement prefer a distinct actor and isolated namespace. Recheck retired decisions after the change, then issue fresh membership only to the verified new owner. Verify that prior private history and facts are inaccessible. Reopen traffic only after every check passes. A binding_revoked worker result stops polling that binding. It does not mean the queue drained. Treat unconfirmed results as a stop requiring investigation.

## Backup and rollback

1. Stop all writers and workers. Record unresolved leases, delivery outcomes, sources, receipts and final turns. Preserve the application image, package, workflow definitions, n8n database, credential records and separately protected encryption key. For Neo4j use a consistent database-native backup.
2. For embedded deferred stores use Admin → Deferred Store → Export to a fresh restricted directory with the original Memory Workflow ID, storage directory and Python path. Run Verify Export. Preserve the manifest, graph checksum and logical journal digest. Back up the latest membership ledger and independent issuer revocation checkpoint separately outside the backup failure domain. Never copy only the running SQLite file.
3. Before any writes, roll back the image and saved configuration only after verifying unchanged data and compatibility. Require Check Downgrade to confirm safety for a deferred store. Do not use old binaries with a new journal.
4. After any writes, stop traffic, preserve the latest state and recover forward with compatible software. If export fails, preserve the complete stopped volume and escalate. Restore the newest verified pair to an empty disconnected target at the same paths. Quarantine requires review and a matching verified export. Recover handles interrupted lifecycle operations. Do not clear intent files manually.
5. Reconcile the latest independent ledger and all subsequent graph revocations before starting readers or workers. Verify database and key recovery, credentials, record IDs, original facts, job state, replay, history, audits and denial of stale access. Keep offline on missing evidence or discrepancies. Never roll back permissions or overwrite post-backup writes.
