# Concepts

This page defines the V3 vocabulary. See [Continuous memory](continuous-memory.md) for scheduling, safety, and lifecycle behavior.

## Ledger and projections

Memory is an append-only, branch-local ledger. Observations are timestamped source-backed events. Reflections are durable conclusions supported by observation IDs. Drops are tombstones that remove observations from active memory without deleting history.

A content record has a deterministic 12-character lowercase hex ID and an estimated token count. Observation provenance is `sourceEntryIds`; reflection provenance is `supportingObservationIds`. `coversUpToId` is a progress/projection watermark, not provenance.

Three projections remain distinct:

- **Last published OM memory:** the newest `om.folded` compaction snapshot, shown by `/om:view`.
- **Current active memory:** the ledger folded through the branch tip after drops, shown by `/om:view full`.
- **Historical memory:** recorded observations, including dropped records, available through exact-ID `recall`.

A native compaction performed after explicit OM disable does not become an OM snapshot. Status reports both facts.

## Workers

The **observer** processes complete source entries oldest first. It uses strict serialization, validates exact source IDs, and records accepted observations. A clean completed batch with no observations can record a content-free coverage receipt. Unsupported, truncated, failed, rejected, cancelled, or terminal work advances nothing.

The **reflector** examines a captured active-observation snapshot. It validates support IDs and records durable reflections. A successful examination with no new reflections records a reflection coverage receipt. This receipt acknowledges examination; it is not semantic support or permission to prune.

The **dropper** is maintenance after a nonempty successful reflection. It applies the existing semantic pruning policy only when the active observation pool exceeds its target. Drops never erase ledger history.

The one coordinator can run one observer and one maintenance job concurrently. Startup and idle settlement flush final remainders. Activity thresholds batch work but are not backlog units. See [How it works](how-it-works.md).

## Ledger entries

```ts
om.observations.recorded: {
  observations: Observation[];
  coversUpToId: string;
}

om.observation.coverage: {
  version: 1;
  coversUpToId: string;
}

om.reflections.recorded: {
  reflections: Reflection[];
  coversUpToId: string;
  observationEntryId?: string;
}

om.reflection.coverage: {
  version: 1;
  observationEntryId: string;
  coversUpToId: string;
}

om.observations.dropped: {
  observationIds: string[];
  coversUpToId: string;
}
```

`observationEntryId` names the successful observation-record batch examined by reflection. Older reflection records remain readable through conservative progress derivation. Coverage receipts do not render in memory or recall.

Compaction entries may contain:

```ts
details: {
  type: "om.folded";
  version: 1;
  fullFold: boolean;
  observations: Observation[];
  reflections: Reflection[];
}
```

## Source and safety

Source entries are Pi `message`, `custom_message`, and `branch_summary` entries. Memory and compaction metadata are not new source progress. Strict serialization preserves supported complete content and refuses unsupported or oversized entries rather than claiming coverage.

At compaction, OM proves coverage through Pi's concrete discard boundary and checks the actual projection. While OM is enabled, an unsafe or empty projection pauses compaction instead of delegating to Pi's native summarizer. Native compaction is permitted only after explicit OM disable and drain. Reflections are not required for source-coverage safety.

## Recall and relevance

`recall` accepts a specific memory ID and returns available source evidence from the current branch. It is not semantic search. Dropped observations remain recallable.

Relevance (`low`, `medium`, `high`, `critical`) guides pruning resistance but is not a permanent pin. Semantic pruning and pool limits are unchanged by continuous scheduling.

## Compatibility

V3 does not migrate V2 settings or memory records. Start a clean session when upgrading from V2. Existing V3 records and tombstones remain readable; continuous scheduling adds progress metadata without rewriting history.
