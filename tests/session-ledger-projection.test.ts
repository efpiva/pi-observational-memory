import { describe, expect, it } from "vitest";

import {
	buildCompactionProjection,
	fullProjection,
	latestFullFoldBoundaryId,
	projectionOmitsCrossingDiscardedObservations,
	visibleProjection,
} from "../src/session-ledger/index.js";
import {
	compactionEntry,
	memoryDetails,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2CompactionDetails,
	reflection,
	reflectionsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

describe("session-ledger V3 projections", () => {
	it("full projection folds observations, reflections, and drops through the target", () => {
		const obs1 = observation("aaaaaaaaaaaa");
		const obs2 = observation("bbbbbbbbbbbb");
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1, obs2], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "om-eeeeeeeeeeee" }),
		];

		const projection = fullProjection(entries);

		expect(projection.observations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(projection.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
	});

	it("does not expose reflection coverage receipts in the full projection", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			{ type: "custom", id: "receipt", parentId: null, timestamp: "2026-05-02T10:00:00.000Z", customType: "om.reflection.coverage", data: { version: 1, observationEntryId: "batch-1", coversUpToId: "raw-1" } },
		];
		expect(fullProjection(entries)).toEqual({ observations: [], reflections: [] });
	});

	it("visible projection is empty when there is no V3 compaction", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-1" }),
		];

		expect(visibleProjection(entries)).toEqual({ observations: [], reflections: [] });
	});

	it("visible projection uses the latest valid om.folded compaction details", () => {
		const obs1 = observation("aaaaaaaaaaaa");
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const obs2 = observation("bbbbbbbbbbbb");
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-1", details: memoryDetails({ observations: [obs1], reflections: [] }) }),
			textCustomMessage("raw-2", "bbbb"),
			compactionEntry("cmp-2", { firstKeptEntryId: "raw-2", details: memoryDetails({ fullFold: true, observations: [obs2], reflections: [ref1] }) }),
		];

		expect(visibleProjection(entries)).toEqual({ observations: [obs2], reflections: [ref1] });
	});

	it("ignores old V2 compaction details for visible projection", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-v2", { firstKeptEntryId: "raw-1", details: oldV2CompactionDetails() }),
		];

		expect(visibleProjection(entries)).toEqual({ observations: [], reflections: [] });
	});

	it("finds the latest full-fold boundary", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-1", details: memoryDetails({ fullFold: true }) }),
			textCustomMessage("raw-2", "bbbb"),
			compactionEntry("cmp-2", { firstKeptEntryId: "raw-2", details: memoryDetails({ fullFold: false }) }),
			textCustomMessage("raw-3", "cccc"),
			compactionEntry("cmp-3", { firstKeptEntryId: "raw-3", details: memoryDetails({ fullFold: true }) }),
		];

		expect(latestFullFoldBoundaryId(entries)).toBe("raw-3");
	});

	it("first normal compaction includes observations by coverage and excludes maintenance streams", () => {
		const obs1 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-2"], tokenCount: 10 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];

		const result = buildCompactionProjection(entries, "raw-2", { observationsPoolMaxTokens: 100 });

		expect(result.fullFold).toBe(false);
		expect(result.observations.map((obs) => obs.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(result.reflections).toEqual([]);
		expect(result.details).toMatchObject({ type: "om.folded", version: 1, fullFold: false });
	});

	it("normal compaction projection includes current observations but keeps reflections and drops at latest full-fold boundary", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 5 });
		const obs2 = observation("bbbbbbbbbbbb", { tokenCount: 5 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			compactionEntry("cmp-full", { firstKeptEntryId: "raw-1", details: memoryDetails({ fullFold: true, observations: [obs1], reflections: [ref1] }) }),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [obs2], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-ffffffffffff", { reflections: [ref2], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-2", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];

		const result = buildCompactionProjection(entries, "raw-2", { observationsPoolMaxTokens: 100 });

		expect(result.fullFold).toBe(false);
		expect(result.observations.map((obs) => obs.id)).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
		expect(result.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
		expect(result.details).toMatchObject({ type: "om.folded", version: 1, fullFold: false });
	});

	it("full compaction projection applies reflections and drops through current boundary by coverage", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 80 });
		const obs2 = observation("bbbbbbbbbbbb", { tokenCount: 30 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			compactionEntry("cmp-full", { firstKeptEntryId: "raw-1", details: memoryDetails({ fullFold: true, observations: [obs1], reflections: [ref1] }) }),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [obs2], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-ffffffffffff", { reflections: [ref2], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-2", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];

		const result = buildCompactionProjection(entries, "raw-2", { observationsPoolMaxTokens: 100 });

		expect(result.fullFold).toBe(true);
		expect(result.observations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(result.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
		expect(result.details).toMatchObject({ type: "om.folded", version: 1, fullFold: true });
	});

	it("ignores dangling coversUpToId markers during projection", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 10 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "missing" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "missing" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "missing" }),
		];

		expect(() => fullProjection(entries, "raw-1")).not.toThrow();
		expect(fullProjection(entries, "raw-1")).toEqual({ observations: [], reflections: [] });
	});

	it("keeps the first covered observation and reflection for duplicate ids", () => {
		const firstObs = observation("aaaaaaaaaaaa", { content: "first observation" });
		const secondObs = observation("aaaaaaaaaaaa", { content: "second observation" });
		const firstRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "first reflection" });
		const secondRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "second reflection" });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs-1", { observations: [firstObs], coversUpToId: "raw-1" }),
			observationsRecordedEntry("om-obs-2", { observations: [secondObs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [firstRef], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-2", { reflections: [secondRef], coversUpToId: "raw-1" }),
		];

		const projection = fullProjection(entries, "raw-1");

		expect(projection.observations).toEqual([firstObs]);
		expect(projection.reflections).toEqual([firstRef]);
	});

	it.each([
		["normal", 10_000, false],
		["full", 20, true],
	] as const)("rescues canonical discarded-source observations in a crossing batch for %s projection", (_mode, threshold, expectedFullFold) => {
		const discardedOnly = observation("111111111111", { content: "discarded only", sourceEntryIds: ["discarded"], tokenCount: 10 });
		const mixed = observation("222222222222", { content: "mixed", sourceEntryIds: ["discarded", "retained"], tokenCount: 10 });
		const retainedOnly = observation("333333333333", { content: "retained only", sourceEntryIds: ["retained"], tokenCount: 10 });
		const equalityOnly = observation("444444444444", { content: "equality only", sourceEntryIds: ["kept"], tokenCount: 10 });
		const entries = [
			textCustomMessage("discarded", "D"),
			textCustomMessage("kept", "K"),
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("crossing", { observations: [discardedOnly, mixed, retainedOnly, equalityOnly], coversUpToId: "retained" }),
		];

		const result = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: threshold });

		expect(result.fullFold).toBe(expectedFullFold);
		expect(result.observations).toEqual([discardedOnly, mixed]);
		expect(result.details.observations).toEqual([discardedOnly, mixed]);
	});

	it("uses first-valid canonical crossing provenance and temporarily protects mandatory observations from drops", () => {
		const canonical = observation("111111111111", { content: "canonical", sourceEntryIds: ["discarded"], tokenCount: 7 });
		const duplicate = observation("111111111111", { content: "later substitute", sourceEntryIds: ["kept"], tokenCount: 99 });
		const ordinaryDropped = observation("222222222222", { content: "ordinary dropped", sourceEntryIds: ["discarded"], tokenCount: 3 });
		const entries = [
			textCustomMessage("discarded", "D"),
			observationsRecordedEntry("ordinary", { observations: [ordinaryDropped], coversUpToId: "discarded" }),
			textCustomMessage("kept", "K"),
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("crossing", { observations: [canonical], coversUpToId: "retained" }),
			observationsRecordedEntry("duplicate", { observations: [duplicate], coversUpToId: "kept" }),
			observationsDroppedEntry("drops", { observationIds: [canonical.id, ordinaryDropped.id], coversUpToId: "kept" }),
		];

		const protectedResult = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 1 });
		expect(protectedResult.observations).toEqual([canonical]);
		expect(fullProjection(entries).observations).toEqual([]);

		const expiredResult = buildCompactionProjection(entries, "retained", { observationsPoolMaxTokens: 1 });
		expect(expiredResult.observations).toEqual([]);
	});

	it("keeps an earlier covered canonical payload when a later crossing duplicate appears", () => {
		const canonical = observation("111111111111", { content: "covered canonical", sourceEntryIds: ["discarded"], tokenCount: 4 });
		const duplicate = observation("111111111111", { content: "crossing duplicate", sourceEntryIds: ["discarded"], tokenCount: 90 });
		const entries = [
			textCustomMessage("discarded", "D"),
			observationsRecordedEntry("covered", { observations: [canonical], coversUpToId: "discarded" }),
			textCustomMessage("kept", "K"),
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("crossing", { observations: [duplicate], coversUpToId: "retained" }),
		];

		const result = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 90 });
		expect(result.fullFold).toBe(false);
		expect(result.observations).toEqual([canonical]);
	});

	it("does not let a later malformed duplicate poison an earlier valid canonical observation", () => {
		const canonical = observation("111111111111", { content: "valid canonical", sourceEntryIds: ["discarded"] });
		const malformedDuplicate = observation("111111111111", { content: "malformed duplicate", sourceEntryIds: ["missing"] });
		const entries = [
			textCustomMessage("discarded", "D"),
			observationsRecordedEntry("canonical", { observations: [canonical], coversUpToId: "discarded" }),
			textCustomMessage("kept", "K"),
			observationsRecordedEntry("duplicate", { observations: [malformedDuplicate], coversUpToId: "missing" }),
		];

		const result = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 100 });
		expect(result.observations).toEqual([canonical]);
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", result)).toBe(false);
	});

	it("does not let a later valid duplicate repair invalid canonical crossing provenance", () => {
		const invalid = observation("111111111111", { content: "invalid canonical", sourceEntryIds: ["missing"] });
		const duplicate = observation("111111111111", { content: "valid duplicate", sourceEntryIds: ["discarded"] });
		const entries = [
			textCustomMessage("discarded", "D"),
			textCustomMessage("kept", "K"),
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("canonical", { observations: [invalid], coversUpToId: "retained" }),
			observationsRecordedEntry("duplicate", { observations: [duplicate], coversUpToId: "retained" }),
		];
		const result = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 100 });
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", result)).toBe(true);
		expect(result.observations).toEqual([]);
	});

	it.each([
		["missing watermark", "missing", ["discarded"]],
		["non-source watermark", "metadata", ["discarded"]],
		["future watermark", "future", ["discarded"]],
		["missing citation", "retained", ["missing"]],
		["non-source citation", "retained", ["metadata"]],
		["future citation", "retained", ["future"]],
		["citation beyond watermark", "retained", ["future"]],
		["one valid citation cannot mask a bad citation", "retained", ["discarded", "missing"]],
	] as const)("marks crossing projection unsafe for %s", (_name, watermark, sourceEntryIds) => {
		const candidate = observation("111111111111", { sourceEntryIds: [...sourceEntryIds] });
		const entries = [
			textCustomMessage("discarded", "D"),
			textCustomMessage("kept", "K"),
			{ type: "custom", id: "metadata", parentId: null, timestamp: "2026-05-02T10:00:00.000Z", customType: "other", data: {} },
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("crossing", { observations: [candidate], coversUpToId: watermark }),
			textCustomMessage("future", "future"),
		];
		const result = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 100 });
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", result)).toBe(true);
	});

	it.each([
		["non-source", "metadata"],
		["future", "future-source"],
	] as const)("rejects a covered-looking %s canonical watermark despite independent valid coverage", (_name, watermark) => {
		const candidate = observation("111111111111", { sourceEntryIds: ["discarded"] });
		const independentlyCovered = observation("222222222222", { sourceEntryIds: ["discarded"] });
		const entries = [
			textCustomMessage("discarded", "D"),
			observationsRecordedEntry("invalid-canonical", { observations: [candidate], coversUpToId: watermark }),
			{ type: "custom", id: "metadata", parentId: null, timestamp: "2026-05-02T10:00:00.000Z", customType: "other", data: {} },
			textCustomMessage("future-source", "future source"),
			observationsRecordedEntry("valid-coverage", { observations: [independentlyCovered], coversUpToId: "future-source" }),
			textCustomMessage("kept", "K"),
		];

		const result = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 100 });
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", result)).toBe(true);
	});

	it("requires each mandatory canonical observation exactly once in output and matching details", () => {
		const mandatory = observation("111111111111", { content: "canonical", sourceEntryIds: ["discarded"] });
		const entries = [
			textCustomMessage("discarded", "D"),
			textCustomMessage("kept", "K"),
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("crossing", { observations: [mandatory], coversUpToId: "retained" }),
		];
		const valid = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 100 });
		const changed = observation(mandatory.id, { ...mandatory, content: "changed" });

		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", { observations: [] })).toBe(true);
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", { observations: [changed] })).toBe(true);
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", { observations: [mandatory, mandatory] })).toBe(true);
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", { ...valid, details: { ...valid.details, observations: [] } })).toBe(true);
		expect(projectionOmitsCrossingDiscardedObservations(entries as any, "kept", valid)).toBe(false);
	});

	it("keeps temporary drop protection across a saved full fold and expires it at the watermark without mutating input", () => {
		const mandatory = observation("111111111111", { content: "canonical", sourceEntryIds: ["discarded"], tokenCount: 10 });
		const initialEntries = [
			textCustomMessage("discarded", "D"),
			textCustomMessage("kept", "K"),
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("crossing", { observations: [mandatory], coversUpToId: "retained" }),
			observationsDroppedEntry("drop", { observationIds: [mandatory.id], coversUpToId: "retained" }),
		];
		const saved = buildCompactionProjection(initialEntries, "kept", { observationsPoolMaxTokens: 1 });
		const entries = [
			...initialEntries,
			compactionEntry("saved-full-fold", { firstKeptEntryId: "kept", details: saved.details }),
		];
		const beforeJson = JSON.stringify(entries);
		const beforeValue = structuredClone(entries);

		const repeated = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: 1 });
		const advanced = buildCompactionProjection(entries, "retained", { observationsPoolMaxTokens: 1 });

		expect(repeated.observations).toEqual([mandatory]);
		expect(advanced.observations).toEqual([]);
		expect(entries).toEqual(beforeValue);
		expect(JSON.stringify(entries)).toBe(beforeJson);
	});

	it("uses >= observationsPoolMaxTokens for full-fold pressure", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 50 });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
		];

		expect(buildCompactionProjection(entries, "raw-1", { observationsPoolMaxTokens: 50 }).fullFold).toBe(true);
	});

});
