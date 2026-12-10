# Continuous memory

Observational memory uses one branch-local coordinator with two independent background lanes. The observer lane turns complete source entries into cited observations. The maintenance lane reflects over captured active observations and may then prune observations under the existing semantic policy. One observer and one maintenance job may run at the same time.

## Scheduling and progress

The coordinator wakes on session startup, foreground activity, idle settlement, and successful worker progress. Event handlers only schedule work and return. There is no catch-up mode, persistent queue, polling loop, or foreground memory prompt.

During activity, `observeAfterTokens` starts an observer drain from unobserved source growth. `reflectAfterTokens` starts maintenance from already-observed source growth when a physical observation batch remains unexamined. Startup and idle settlement can start below-threshold tails. Successful progress keeps only the lane already started draining; when the observer reaches the source tip, it also flushes the remaining reflection tail. Pending observer work is reported as source entries and estimated source tokens. Pending reflection work is reported as observation records.

Observation progress comes only from accepted `om.observations.recorded` entries or clean-empty `om.observation.coverage` receipts. Reflection examination progress comes from nonempty reflection records or `om.reflection.coverage`, each identifying the physical observation batch actually examined and its captured source watermark. Failures, cancellation, unresolved validation, rejected recording, and terminal output do not advance either watermark.

## Worker contract

The coordinator schedules the existing tool-using agent loops:

- Observer: `validate_source_entry_ids`, then `record_observations`.
- Reflector: `validate_supporting_observation_ids`, then `record_reflections`.

Both loops can correct validator typos or malformed arguments in place. Recorders remain authoritative over the whole captured allowed set. Observer recording-contract failures may retry the same immutable chunk up to three total attempts. Other terminal failures require a later external wake after the cooldown. There is no retry timer or repair agent.

## Compaction safety

While OM is enabled, Pi/manual/overflow compaction requires typed durable source coverage through Pi's concrete discard boundary and a verified deterministic projection. The projection preserves first-valid canonical records and temporarily includes valid crossing observations that cite discarded source, even when a projection-time tombstone applies. This output-only protection expires when the cut reaches the batch watermark and does not change durable memory or pruning. Unknown or invalid crossing provenance remains unsafe.

If coverage, provenance, or publication is unsafe, incomplete, unavailable, cancelled, or terminally failed, Pi visibly pauses or holds the request. It does not silently use native summarization. A retained native request may wait for one verified persisted OM publication. Eventual consistency permits a complete earlier context for active continuations without losing saved history, input, or tool results.

Native compaction is permitted only after explicit `/om:disable`, once native or retained work drains. `/om:enable` waits for settled work before restoring OM-only admission, and `/om:retry` retries blocked memory coordination. OM-requested proactive compaction uses the same coverage and branch-generation fences. `passive: true` disables proactive workers and OM-requested compaction, but does not disable OM or permit native compaction. Passive sessions pause when required durable coverage is absent and can fold safely from coverage already in the ledger without worker traffic.

## Status and views

`/om:status-bar` toggles the `om` widget for the current Runtime. It changes presentation only: it writes no setting or ledger entry and does not start, pause, or cancel work. `/om:status` reports the enabled, catching-up, paused, or disabled policy state; held work and pause reason; lane backlog and errors; pool pressure; publication state; and whether the latest compaction came from OM or from native compaction after explicit disable.

`/om:view` shows the last published OM snapshot. `/om:view full` shows current active memory after drops. A native compaction performed after explicit disable is reported separately, because active ledger state, the last OM snapshot, and the latest compaction are different facts.

## Lifecycle limits

`/new`, fork, and tree navigation are refused while OM holds unfinished required, recovery, or retained work. Retry after safe settlement, or use `/om:disable` and wait for native or retained work to drain. These transitions do not auto-abort queued work. Normal shutdown still aborts lanes and fences stale results. Each Runtime, including a child Runtime, owns independent state. Short-lived print/JSON or disposed child sessions may end with backlog; completing a foreground task is not an OM flush.
