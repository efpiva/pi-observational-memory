# How it works

This is the V3 runtime reference. [Continuous memory](continuous-memory.md) is the concise public contract.

## Runtime surfaces

`src/index.ts` creates one Runtime and registers:

- lifecycle wakes on `session_start`, `agent_start`, `turn_end`, and `agent_settled`;
- shutdown fencing and lifecycle admission for switch, fork, and tree replacement;
- proactive and `session_before_compact` compaction hooks;
- `/om:status`, `/om:disable`, `/om:enable`, `/om:retry`, `/om:status-bar`, `/om:view`, and `recall`.

There is no manual catch-up command or separate consolidation pipeline.

## Coordinator

A wake captures the current session ID/file, Runtime generation, branch prefix, source coverage, and relevant observation snapshot. The handler queues a coordinator pump and returns. At most one observer and one maintenance task are active. Repeated wakes coalesce; model calls in the two lanes may overlap.

During foreground activity, `observeAfterTokens` admits source work and `reflectAfterTokens` admits already-observed source growth when a physical observation batch remains unexamined. Startup and idle settlement can start both lanes below those thresholds. After a lane starts, successful progress keeps that lane draining bounded batches. When the observer reaches the source tip, it also requests a flush so the remaining reflection tail can run. Successful progress does not otherwise bypass thresholds for an unstarted lane. A batch target never moves while its model call is active.

Commit checks and ledger appends are synchronous. A result commits only if its generation, session, branch prefix, captured input, and lane ownership remain current. Normal shutdown aborts both controllers and invalidates late results. `/new`, fork, and tree navigation are refused while required, recovery, or retained work remains; they may proceed after safe settlement or explicit disable and drain.

A terminal lane error is visible and advances nothing. It can be retried only by a later external wake after 60 seconds. The other lane remains independent. No retry timer or persistent job queue exists.

## Observer lane

1. Select the oldest complete strict-serializable chunk after successful observation coverage, bounded by `observerChunkMaxTokens`.
2. Resolve the configured or session model through Pi's auth-selected request model and registered stream path.
3. Run `runObserverWithOutcome` with `validate_source_entry_ids` and `record_observations`.
4. Correct validator typos or malformed arguments inside the same agent loop.
5. Append one accepted `om.observations.recorded` batch, or a minimal `om.observation.coverage` receipt for a clean completed empty batch.
6. Recompute backlog and continue through the final tail while the lane owns a valid flush.

Recorder authority covers the whole captured allowed source set. Preflight is guidance, not a narrowed authorization subset. Recording-contract failures retry the same immutable chunk up to three total attempts. Stream, provider, abort, length, turn-limit, cancellation, unsupported source, and sticky recorder failures do not become coverage.

## Maintenance lane

1. Capture the current active observations, current reflections, and latest successful observation batch.
2. Run `runReflector` with `validate_supporting_observation_ids` and `record_reflections`.
3. Append accepted reflections with the examined `observationEntryId`, or `om.reflection.coverage` after a clean examination with no new reflections.
4. Only after a nonempty accepted reflection, run the existing dropper when the active pool is over `observationsPoolTargetTokens`.
5. Bound drop candidates to the captured snapshot and append only still-active IDs.

New observations can commit while reflection runs. They are not retroactively included in that pass or eligible for its cleanup.

## Compaction

OM-requested proactive compaction is reconsidered on idle settlement and successful memory progress. It runs only while idle, over `compactAfterTokens`, on the same generation/branch/frontier, with complete observation coverage. It never starts a special drain or waits for a lane.

Every `session_before_compact` hook evaluates Pi's prepared `firstKeptEntryId`:

1. Find the last source entry strictly before the cut.
2. Require successful observation or clean-empty coverage through that source.
3. Build the normal/full-fold projection under the existing pool policy.
4. Select first-valid canonical observations across the branch. If a valid crossing batch cites any source strictly before the cut, add that whole observation before the pool decision.
5. Temporarily protect those mandatory crossing observations from projection-time tombstones, and verify their exact canonical contents in the concrete output.
6. Return deterministic `om.folded` memory only when the result is nonempty.

The protection applies only to the compaction output at that cut. It does not change the ledger, durable drops, pruning, recall, or full-memory views, and it expires once the cut reaches the batch watermark. Unknown or invalid crossing provenance remains unsafe.

While OM is enabled, an unsafe, incomplete, unavailable, cancelled, or terminally failed assessment pauses or holds compaction. It never silently delegates to Pi's native summarizer. A retained native request may wait for one verified persisted OM publication. Complete earlier context can serve an active continuation without losing saved history, input, or tool results. Native compaction is permitted only after `/om:disable` and after retained or native work drains. `/om:enable` waits for settled work, and `/om:retry` retries blocked coordination.

## Status and publication

`/om:status-bar` toggles an RPC/TUI `om` widget below the editor. The preference is Runtime-local and resets on reload. It does not modify config, ledger state, notifications, debug logging, workers, or compaction.

The widget and `/om:status` use the same projection: policy state and held work, pending source entries/tokens, pending observation records for reflection, maintenance phase, pool pressure, bounded errors, latest publication, and compaction origin. In-flight captured inputs remain pending until committed.

`/om:view` is the last published OM snapshot. `/om:view full` is current active memory after drops. Native compaction after explicit disable and an older OM publication are shown separately.

## Worker integration

Observer, reflector, and dropper share Pi model/auth/environment setup, cloned auth-selected endpoints, registered provider streams, OpenCode headers, notification policy, and job-scoped debug context. Continuous scheduling does not change the selected worker model, thinking level, token limits, or pruning semantics.

## Passive and short-lived sessions

`passive: true` disables proactive workers and OM-requested compaction. It does not disable OM or authorize native compaction. A passive session pauses when required coverage is absent, but it can fold safely from already-durable coverage without worker traffic. Status, views, recall, and OM-only compaction admission remain active.

A child Runtime has independent lanes and ledger. Print/JSON or disposed child sessions may stop with backlog. Foreground completion is not a memory flush.

## Portable native qualification

The repository-owned native runner loads the selected source through a real Pi 0.85.1 RPC process and a copied offline controlled-provider fixture. It creates temporary cwd, agent, and preseeded session directories, then removes each case in `finally`. It never reads user settings, auth, extensions, skills, themes, context files, or private sessions.

Set these paths explicitly:

- `PI_EXECUTABLE`: the Pi 0.85.1 executable.
- `PI_PACKAGE_ROOT`: the matching Pi release `node_modules` directory used by the isolated temporary package and fixture.
- `OM_SOURCE_ROOT`: optional source tree to qualify; defaults to this checkout.

```bash
PI_EXECUTABLE=/absolute/path/to/pi \
PI_PACKAGE_ROOT=/absolute/path/to/pi-release/node_modules \
OM_SOURCE_ROOT=/absolute/path/to/pi-observational-memory \
node tests/native/continuous-om.mjs
```

The runner fails on another Pi version. Its oracles use RPC entries, UI events, controlled provider calls/tool feedback, native/custom compaction responses, and graceful `session_shutdown` abort evidence. SIGTERM is cleanup only, never a lifecycle oracle.
