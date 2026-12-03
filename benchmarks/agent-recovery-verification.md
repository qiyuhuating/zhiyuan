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

## Reply deadlines and long-history Studio delivery

The Worker uses one reusable, unreferenced 30-second reply timer during a
burst. Expiry interrupts the Worker and uses the same unknown-outcome
path as a lost reply; it does not conclude that SQL rolled back. Native
work already in progress may still take time to unwind. A real Worker
fixture commits, withholds the reply without exiting, and proves that a
later write starts on a replacement and no uncertain row is replayed.

An ordinary Studio response now uses one post-turn session projection
both for its metadata and for title publication. Confirmed actions that
can append more messages after their execution retain their explicit
refresh. A late stop cannot relabel a successful handler result as
cancelled, or make an unconfirmed mutation retryable.

With the same built Core, six processes per Studio variant in ABBA
order, and a one-call loopback model, HTTP medians were:

| Prior saved transcript | Before (ms) | One post-turn projection (ms) |
| --- | ---: | ---: |
| 220 bytes | 134.33 | 142.02 |
| 4.46 MiB | 392.63 | 256.25 |
| 11.15 MiB | 562.98 | 453.55 |

The long fixture retains failed, model-only records in the JSONL log
without adding them to the prompt. The provider request sizes, results
and saved titles matched. Reproduce with
`node benchmarks/studio-long-history.mjs STUDIO_DIST CORE_DIST 64`.
These measurements do not guarantee faster cold empty sessions.

This verification covers Worker and Studio process boundaries and local
fixtures. It is not a power-loss durability test or a Windows/WebView2
release sign-off.

## Verified cloud regression results

- Final Linux Node 26.14.0 workspace: build and typecheck passed.
  Core 845, Studio 319, CLI 91 tests passed (1,255 total). Installed
  packages exercised CLI init, Studio HTTP and assets, HTTP replay
  protection, and the Agent tool loop.
- 720 injected Worker failure boundaries over one database: all 721
  Worker starts proceeded as expected, and reopen found exactly 1,081
  retained events with identical payloads and no invented queued events.
  Integrity and foreign-key checks passed. This is not a general
  resource-leak proof.
- Six concurrent Studio sessions completed 864 requests, with 16 server
  recreations. The 96 duplicated HTTP requests did not call the model
  or append another transcript request.
- Separate operating-system process test: discard the response body,
  send SIGKILL to the local test Studio child, start a new child, and
  retransmit the original request ID. Over 36 such cycles, exactly 36
  model calls and 36 transcript commits were observed. Every duplicate
  got 409 and the exact saved answer was still readable. Reproduce on
  POSIX with `node benchmarks/studio-process-recovery.mjs STUDIO_DIST CORE_DIST`.

The frozen mixed-format audit reader performance work lives in a separate
candidate. Do not infer an end-to-end write speedup from paginated read
timings; the five-millisecond main-loop target was not stable across all
long workloads.


The final Studio confirmation error adapter also retains the bounded
unknown-effect cause from a task wrapper. On a secondary failure while
saving a failed task snapshot, the originating error survives instead
of being replaced by the snapshot write error.

An additional diagnostic ran 1,920 requests across eight sessions and
27 server recreations, suppressing all 216 retransmissions. In that
synthetic process, after stopping Studio and disposing cached agents,
two explicit GC cycles changed used V8 heap from 217.2 to 42.6 MiB
and RSS from 445.8 to 371.4 MiB. This separates collected JS allocation
from remaining process residency; it does not prove either a native
leak or a memory reduction. Production paths do not force garbage
collection.

## Remaining performance and recovery work

The loopback replay compared 120 independent processes across 128, 256
and 512 tool calls. All arms agreed on tool output digests, request byte
counts and call counts; 128-call diagnostic request body hashes also
matched. Linux replay timings were mixed. In a matched before/after
watchdog check (four 256-call processes per arm and scope), full-history
tool P95 was 22.56 → 29.73 ms and window P95 was 26.34 → 25.24 ms.
These observations do not isolate a stable causal penalty or gain;
full-history main-loop P99 did not consistently clear 5 ms.

In separate 256-call main-isolate V8 profiles, generic audit traversal,
native serialization, OpenAI chat message encoding and garbage collection
were hot. That points to repeated producer-side history work and
allocation as the next profiling target, not another disk-read rewrite.
The setImmediate diagnostic overlapped GC with only 44–53 of 550–636
full-mode gaps; this does not identify the cause of every long gap.
A separate queue soak closed all 450 intentionally stalled Hono stream
subscriptions, delivered 39,150 ordered frames to healthy subscriptions
and found no serialization after subscribers detached.

A confirmed production workflow can still produce a successful initial
action followed by a thrown continuation failure. Verify that compound
outcome independently before claiming that every production workflow
is replay-safe. No multi-process writer lease or power-cut durability
guarantee was introduced.

The built desktop server bundle was additionally exercised on Linux
through its own authorized bootstrap and delegated Agent route. Losing
the first reply and recreating the bundle server did not start another
model call. This does not validate the Tauri shell or WebView2 on Windows.

A final concurrent restart check repeated 36 real Studio child exits,
this time killing each child while the successful HTTP response body
was still unread, then issuing three simultaneous duplicate POSTs to
its successor. All 108 duplicates were refused, the original result
was recoverable, and there were exactly 36 model calls and transcript
commits. The remote PR #18 head was rechecked at the original baseline;
all development changes remain on local cloud branches.
