# Agent delivery and persistence boundaries

This work is based on PR #18 (`21bcd77`). The recovery changes do not
depend on the separate experimental SQLite preview representation.
No database migration, lower SQLite durability setting, or generic
automatic replay of Work actions is introduced.

## What counts as proof

| Boundary | What the caller knows | Safe behavior |
| --- | --- | --- |
| Episode write queued, not submitted | That audit batch did not reach the Worker | Reject it separately, discard its old dictionary epoch, let a later request open a new Worker. This says nothing about a prior Work side effect. |
| Episode write submitted, Worker exits before acknowledgement | The SQL transaction might have committed | Never replay the batch. For eligible lifecycle/action receipts, recover only from one exact stored receipt with the expected episode binding. |
| A write action ran, but its result receipt is unconfirmed | A user-visible Work effect might already exist | Surface the stronger host error instead of Pi's generic abort, preserve the Work, and suppress Studio's automatic retry affordance. |
| The transcript says `request_committed` | The chat result belongs to the conversation | Never append a contradictory failure. Keep the result and expose an audit-finalization warning if its secondary terminal receipt is unconfirmed. |
| Studio has durably accepted the same client ID | Retrying the transport may repeat model/tool execution | Reject that duplicate, reload the saved session in the UI, and require a new ID for a deliberate submission. |

Episode proof uses the existing ledger on a replacement Worker: exact
event type, timestamp, capability/action, payload JSON and Work binding
in one SQLite read. Multiple matches are ambiguous. It runs only after
an unacknowledged write with a supported receipt, not on the healthy
write path. An unavailable/missing/mismatched proof retains the original
unknown outcome. This is not a general exactly-once guarantee for
external effects, unsigned requests or arbitrary append batches.

Studio reserves the per-session slot before I/O and saves the request
before model execution. Its replay window is the current ID plus at most
32 earlier IDs; this does not promise protection for evicted IDs or two
independently running Studio processes on the same root. A terminal
snapshot write failing after a handler finishes must not rewrite the
handler's response. Studio keeps the in-process result and logs the
secondary persistence warning; after process loss an unconfirmed
snapshot remains conservatively recoverable rather than being replayed.

Derived transcript indexes are disposable. Read errors fall back to
the authoritative JSONL records. A valid last record from an older
export may lack a trailing newline; appending inserts a separator
without rewriting its bytes. This does not silently truncate a damaged
or unparseable record.

## Regression checks

- Real Worker exit before a transaction and after commit but before
  reply: queued operations are not replayed; a new Worker accepts a
  later write; reopened events preserve the original bytes.
- Commit acknowledgement interception at the store boundary: start,
  action and finish reconcile from exact rows; missing/mismatched rows
  remain unconfirmed.
- A rejected action receipt after a real file mutation: the Studio
  response and reopened session refuse blind retry; the new revision
  stays saved.
- Early audit startup failure records one transcript failure. Late
  audit finalization failure preserves the successful answer and
  cannot add a conflicting terminal event.
- Replayed ordinary Studio POSTs (latest and prior ID) after server
  recreation do not cause another model call or transcript request.
- Run `pnpm build`, `pnpm typecheck`, `pnpm test`, and
  `npm run verify:consumer` from the workspace root. The packaged
  smoke includes a local-model Studio reply-loss/recreation check.

## Streaming clients are not durable storage

Studio fan-out serializes each event once. It delivers in order with one
write in flight per connection and an application queue bounded by both
128 events and 512 KiB of encoded data (excluding lower-level transport
buffers). A stalled connection is closed instead of retaining an
unbounded write queue. Healthy subscribers continue; the Agent request
continues; the browser reconnects and its existing snapshot mechanism can
recover durable state. No promise is made to replay every live token.
The tests separately hit the item and byte limits and verify healthy
delivery and malformed-event isolation.
