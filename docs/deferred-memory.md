# Deferred Memory (embedded storage, optional)

Deferred Memory lets a chat turn be acknowledged quickly while its long-term memory processing happens later, in a step you run explicitly. It is **disabled by default**. Existing workflows on legacy stores keep their default routes. Read the [activation and recovery guide](deferred-upgrade.md) before changing store ownership or enabling this feature.

## Requirements

- Embedded storage. Neo4j is not supported and is refused.
- Linux.
- Python 3.9 or later, with SQLite. You set the **absolute path** of the interpreter on each node that uses Deferred Memory. Engram does not search for an interpreter.
- Autonomous Personal Memory with **configured execution budgets** on both the Memory and the Admin node.
- Only one n8n process may write to a store at a time. Sharing one embedded store between several containers or n8n instances is not supported.

If any requirement is not met, Engram refuses the operation before it acknowledges anything. It never falls back to the immediate path.

## How it works

1. **Queue the turn.** An **Engram Admin** node with **Automatic Memory > Capture Human** and **Deferred Capture: Queue** records the human turn in the store's deferred journal. Its output is `status: "queued"`. A queued turn is **not** a verified fact.
2. **Read and answer.** The **Engram Memory** node with **Deferred Memory: Enabled** reads verified memory and recent conversation as usual. Queued turns that are not processed yet are shown to the model only as **pending, unverified input**, never as accepted memory. The agent's final answer is saved to the journal.
3. **Process queued turns.** An Admin node with **Deferred Capture: Process One Queued Turn** processes one queued turn for that actor with the configured extraction model. Run it on a schedule or after the chat workflow. Nothing runs in the background on its own.

A turn appears once in conversation history, together with the answer that was given at the time. This holds while the turn is queued, being processed, waiting for a retry, after it failed, and after it was processed. A turn that is not processed yet is also listed separately as pending, unverified input.

### Conversation history after a binding reassignment

Recent conversation history is shared within a namespace: messages from other actors in the same namespace and messages without actor attribution are shown as before. When an actor's binding is **reassigned** to a different subject, the current subject does not see that actor's own turns recorded under the earlier binding revision. These turns are hidden from conversation history, from the pending list and from the answers saved with them. They are not deleted or changed, and the earlier binding's records keep their provenance. Messages from that actor that cannot be attributed to a binding revision are also hidden after a reassignment. Accepted memories are only shown for the subject the binding currently names. The ordinary (non-deferred) Autonomous Personal Memory read follows the same rule. These hidden messages can make recent history shorter than the configured context window. If people must not see each other's conversation, give each person their own namespace.

## Before you enable it: make a restore point

Stop every n8n writer of the store, then run **Deferred Store > Export** to a new directory and **Verify Export**. Keep that export as your restore point; it is the only way back to a version without Deferred Memory that keeps the store exactly as it was (see [Rolling back](#rolling-back)).

## Turns that cannot be processed

If a provider is unavailable, **Process One Queued Turn** reports `retry_scheduled` and the same turn is retried later, up to four attempts in total. A turn whose final attempt is interrupted (for example the n8n execution is stopped, times out or crashes) is reported as `exhausted` and is never processed automatically again. It stays listed as a failed, unverified pending turn.

Each actor can have at most **four** turns waiting (queued, in progress or failed). When four failed turns accumulate, new turns for that actor are refused until you resolve one:

1. Run **Deferred Store > Inspect Failed Turns** with the actor's namespace, issuer and actor reference. It changes nothing and lists each failed turn with its sequence, turn, operation ID, the binding revision, and whether it can be resolved now (`eligible`) or why not (`blockedBy`).
2. Run **Deferred Store > Resolve Failed Turn** with the values listed for one turn, plus **Authorized By** and **Reason** for the audit record.

Resolve Failed Turn cancels exactly that turn:

- It is accepted only for a turn whose final attempt was interrupted, whose binding is still the actor's current active binding with the listed revision, and whose sequence and operation ID match. Anything else (a queued, running, processed or already cancelled turn, a revoked or reassigned binding, another actor) is refused and nothing changes.
- The turn is not processed, retried or re-extracted, and it never becomes memory.
- The original message, its source record and its time are kept. The turn no longer counts toward the four-turn limit and is no longer shown as pending. The original message remains in recent conversation history.
- The audit record (who, why, when) is stored with the cancellation.
- If the operation is interrupted, run it again with **the same values, including Authorized By and Reason**. It completes the cancellation, and running it again returns the same result without changing anything.

### Failed turns from before a binding reassignment

Failed turns recorded under an earlier revision of a binding that has since been **reassigned** still count toward the actor's limit. Resolve Failed Turn refuses them. Use **Deferred Store > Resolve Retired Binding Failed Turn** instead:

1. Run **Inspect Failed Turns**. For each failed turn it lists `historicalBinding` (the binding reference the turn was recorded under) and `historicalBindingProven`, and it lists the actor's `currentBinding`. `retiredBindingEligible` and `retiredBindingBlockedBy` show whether this operation applies now.
2. Run **Resolve Retired Binding Failed Turn** with the turn, sequence and operation ID, every field of the historical binding and every field of the current binding exactly as listed, plus **Authorized By** and **Reason**.

This operation follows the same rules as Resolve Failed Turn, plus these:

- The historical reference must be an earlier revision of the **same** binding, confirmed against the actor's current active binding. The current reference must match the binding as it is now. A turn recorded under the current binding, a revoked binding, a changed current binding, an unconfirmed historical reference or another actor is refused, and nothing changes.
- The turn keeps its original binding, source record and provenance. It is not reassigned to the current subject, not shown in the current binding's journal history, and it never becomes memory.
- The audit record stores both binding references.
- If the binding changes again while the operation runs, it is refused. Run it again with the new current reference and the same Authorized By and Reason; this completes the cancellation.

A failed turn recorded under a binding that has since been revoked cannot be resolved.

## Stores that use Deferred Memory

Once a store has deferred data, operations that would silently ignore that data are refused for it:

- the Memory node without Deferred Memory enabled;
- Admin operations other than Deferred Capture and **Deferred Store**;
- graph-only export and clearing or deleting episodes on that store.

Use the **Deferred Store** operations instead.

## Deferred Store operations (Admin)

Stop every n8n writer of the store, including queue-mode workers, before you run these.

| Operation                           | What it does                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Check Downgrade                     | Reports whether an earlier Engram release can be installed safely for this store. It reads the journal and the graph and changes nothing.                                |
| Export                              | Writes the graph and the deferred journal together into a **new** directory.                                                                                             |
| Verify Export                       | Checks every file, checksum and the journal contents of an export.                                                                                                       |
| Quarantine                          | After a verified export, moves the store and its journal aside into a preserved archive next to the store. Nothing is deleted.                                           |
| Restore                             | Restores a verified export into an empty store location. Queued turns, recorded answers and their processing state are kept.                                             |
| Recover                             | Completes or rolls back an operation that was interrupted, for example by a crash. Run it first if an operation reports a pending intent.                                |
| Inspect Failed Turns                | Lists an actor's failed turns and whether each can be resolved. Changes nothing.                                                                                         |
| Resolve Failed Turn                 | Cancels one failed turn so it no longer blocks new turns. See [Turns that cannot be processed](#turns-that-cannot-be-processed).                                         |
| Resolve Retired Binding Failed Turn | Cancels one failed turn recorded before a binding reassignment. See [Failed turns from before a binding reassignment](#failed-turns-from-before-a-binding-reassignment). |

Restore requires an empty location: no graph file, journal or pending operation for that store. To restore over an existing store, export and quarantine it first. The export directory is only read and stays valid, so you can verify it again or restore it elsewhere. After a restore, queued turns are processed as before.

## Rolling back

Releases up to 0.8.6 do not know about the deferred journal, and they are not supported on a store that holds turns processed with retries or failed turns resolved with Resolve Failed Turn or Resolve Retired Binding Failed Turn. This cannot be changed in releases that are already published.

There are exactly two supported ways back:

- **Restore the restore point** made before Deferred Memory was enabled. Everything remembered since then is **discarded**. With this release still installed and all writers stopped: **Export** and **Verify Export** the current store (keep it), **Quarantine** it with that export, **Restore** the restore point, then run **Check Downgrade**. Install the earlier release only when it reports `safeToDowngrade: true`.
- **Upgrade again** to this release or later. This keeps everything, including the deferred journal.

Never delete, reset or recreate the store or its journal to make an earlier release start, and never edit the journal file. Check Downgrade reads the graph as well as the journal: it reports `resumed_operations_present` for records that earlier releases do not support, and an empty store location whose quarantined archive holds such records (`quarantined_resumed_operations_present`) is not reported as safe. An unreadable or unsupported graph is never reported as safe.

When upgrading or downgrading, stop all writers, change every n8n instance and queue-mode worker that uses the store to the same version, then start them. Mixed versions using the same store are not supported: an earlier release may refuse the store, and it does not process turns that are waiting for a retry.
