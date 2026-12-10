import { describe, expect, it } from "vitest";

import {
	entryIndexById,
	isSourceEntry,
	latestCoverageIndex,
	latestReflectionReviewIndex,
	observedSourceTokensSinceReflectionReview,
	observationCoverageThroughPreparedBoundary,
	rawTokensAfterIndex,
	reflectionBacklog,
	rawTokensSinceLastCompaction,
	rawTokensSinceObservationCoverage,
} from "../src/session-ledger/index.js";
import {
	V3_OBSERVATIONS_DROPPED,
	V3_OBSERVATIONS_RECORDED,
	V3_REFLECTIONS_RECORDED,
	branchSummary,
	compactionEntry,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2ObservationEntry,
	reflection,
	reflectionsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

describe("session-ledger V3 progress helpers", () => {
	it("detects only raw/source entries as source entries", () => {
		expect(isSourceEntry(textCustomMessage("raw-1", "abcd"))).toBe(true);
		expect(isSourceEntry(branchSummary("sum-1", "abcd"))).toBe(true);
		expect(isSourceEntry(observationsRecordedEntry("om-1", {
			observations: [observation("aaaaaaaaaaaa")],
			coversUpToId: "raw-1",
		}))).toBe(false);
		expect(isSourceEntry(compactionEntry("cmp-1"))).toBe(false);
	});

	it("builds a branch id to index map", () => {
		const entries = [textCustomMessage("raw-1", "abcd"), textCustomMessage("raw-2", "efgh")];
		expect(entryIndexById(entries).get("raw-1")).toBe(0);
		expect(entryIndexById(entries).get("raw-2")).toBe(1);
	});

	it("counts raw tokens after a branch index and ignores memory/compaction entries", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-2" }),
			branchSummary("sum-1", "cccccccccccc"),
		];

		expect(rawTokensAfterIndex(entries, 0)).toBe(5); // raw-2: 2 + sum-1: 3
		expect(rawTokensAfterIndex(entries, 1)).toBe(5);
		expect(rawTokensAfterIndex(entries, 2)).toBe(3);
	});





	it("chooses the max covered branch position, not merely latest ledger entry order", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-2" }),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [observation("bbbbbbbbbbbb")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-3", "cccccccccccc"),
		];

		expect(latestCoverageIndex(entries, V3_OBSERVATIONS_RECORDED)).toBe(1);
		expect(entries[latestCoverageIndex(entries, V3_OBSERVATIONS_RECORDED)]?.id).toBe("raw-2");
		expect(rawTokensSinceObservationCoverage(entries)).toBe(3);
	});

	it("accepts only the version-1 clean-empty observation coverage receipt", () => {
		const receipt = (id: string, version: number, coversUpToId: string) => ({
			type: "custom",
			id,
			parentId: null,
			timestamp: "2026-05-02T10:00:00.000Z",
			customType: "om.observation.coverage",
			data: { version, coversUpToId },
		});
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			receipt("invalid-version", 2, "raw-1"),
			textCustomMessage("raw-2", "bbbbbbbb"),
			receipt("valid", 1, "raw-2"),
			textCustomMessage("raw-3", "cccccccccccc"),
		];

		expect(entries[latestCoverageIndex(entries, V3_OBSERVATIONS_RECORDED)]?.id).toBe("raw-2");
		expect(rawTokensSinceObservationCoverage(entries)).toBe(3);
	});



	it("ignores invalid coverage markers and old V2 markers without throwing", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			oldV2ObservationEntry("v2-obs"),
			observationsRecordedEntry("om-obs-invalid", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "missing" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];

		expect(() => rawTokensSinceObservationCoverage(entries)).not.toThrow();
		expect(rawTokensSinceObservationCoverage(entries)).toBe(3);
		expect(latestCoverageIndex(entries, V3_REFLECTIONS_RECORDED)).toBe(-1);
	});

	it("requires typed branch-local source-before-record evidence for prepared-cut coverage", () => {
		const receipt = (id: string, coversUpToId: string) => ({
			type: "custom", id, parentId: null, timestamp: "2026-05-02T10:00:00.000Z",
			customType: "om.observation.coverage", data: { version: 1, coversUpToId },
		});
		const source = textCustomMessage("discarded", "D");
		const kept = textCustomMessage("kept", "K");

		expect(observationCoverageThroughPreparedBoundary([source, receipt("clean", "discarded"), kept] as any, "kept")).toMatchObject({ safe: true });
		expect(observationCoverageThroughPreparedBoundary([source, kept, receipt("future-marker", "discarded")] as any, "kept")).toMatchObject({ safe: true });
		expect(observationCoverageThroughPreparedBoundary([receipt("future", "discarded"), source, kept] as any, "kept")).toMatchObject({ safe: false, reason: "incomplete" });
		expect(observationCoverageThroughPreparedBoundary([source, { ...receipt("non-source", "metadata") }, { type: "custom", id: "metadata", customType: "other", data: {} }, kept] as any, "kept")).toMatchObject({ safe: false, reason: "incomplete" });
		expect(observationCoverageThroughPreparedBoundary([source, observationsRecordedEntry("future-batch", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "future" }), kept, textCustomMessage("future", "F")] as any, "kept")).toMatchObject({ safe: false, reason: "incomplete" });
	});

	it("tracks physical reflection review when observation batches share a source watermark", () => {
		const obsA = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const obsB = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-1"] });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("batch-1", { observations: [obsA], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("legacy-ref", { reflections: [reflection("eeeeeeeeeeee", [obsA.id])], coversUpToId: "raw-1" }),
			observationsRecordedEntry("batch-2", { observations: [obsB], coversUpToId: "raw-1" }),
		];

		expect(latestReflectionReviewIndex(entries)).toBe(1);
		expect(reflectionBacklog(entries)).toMatchObject({
			observationEntryId: "batch-2",
			coversUpToId: "raw-1",
			pendingObservationIds: [obsB.id],
			hasUnreviewedBatch: true,
		});

		entries.push({
			type: "custom", id: "receipt", customType: "om.reflection.coverage",
			data: { version: 1, observationEntryId: "batch-2", coversUpToId: "raw-1" },
		});
		expect(latestReflectionReviewIndex(entries)).toBe(3);
		expect(reflectionBacklog(entries).pendingObservationIds).toEqual([]);
		expect(reflectionBacklog(entries).hasUnreviewedBatch).toBe(false);
	});

	it("rejects dangling, non-observation, future, malformed, and source-inconsistent review targets", () => {
		const obsA = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const base = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("batch-1", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		const receipt = (id: string, observationEntryId: string, coversUpToId: string, version = 1) => ({
			type: "custom", id, customType: "om.reflection.coverage",
			data: { version, observationEntryId, coversUpToId },
		});

		expect(latestReflectionReviewIndex([...base, receipt("dangling", "missing", "raw-1")])).toBe(-1);
		expect(latestReflectionReviewIndex([...base, receipt("non-observation", "raw-1", "raw-1")])).toBe(-1);
		expect(latestReflectionReviewIndex([receipt("future", "batch-1", "raw-1"), ...base])).toBe(-1);
		expect(latestReflectionReviewIndex([...base, receipt("bad-version", "batch-1", "raw-1", 2)])).toBe(-1);
		expect(latestReflectionReviewIndex([...base, receipt("future-source", "batch-1", "later"), textCustomMessage("later", "cccc")])).toBe(-1);
		expect(latestReflectionReviewIndex([...base, receipt("behind-batch", "batch-1", "missing")])).toBe(-1);
	});

	it("derives pending active ids after the examined batch while retaining duplicate-only batch work", () => {
		const obsA = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const obsB = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-2"] });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("batch-1", { observations: [obsA], coversUpToId: "raw-1" }),
			{ type: "custom", id: "receipt-1", customType: "om.reflection.coverage", data: { version: 1, observationEntryId: "batch-1", coversUpToId: "raw-1" } },
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("batch-2", { observations: [obsA, obsB, obsB], coversUpToId: "raw-2" }),
			observationsDroppedEntry("drop-b", { observationIds: [obsB.id], coversUpToId: "raw-2" }),
		];
		const backlog = reflectionBacklog(entries);
		expect(backlog.pendingObservationIds).toEqual([]);
		expect(backlog.activeObservations.map((item) => item.id)).toEqual([obsA.id]);
		expect(backlog.hasUnreviewedBatch).toBe(true);
	});

	it("counts only successfully observed source growth after the examined source marker", () => {
		const obsA = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const obsB = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-2"] });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("batch-1", { observations: [obsA], coversUpToId: "raw-1" }),
			{ type: "custom", id: "receipt-1", customType: "om.reflection.coverage", data: { version: 1, observationEntryId: "batch-1", coversUpToId: "raw-1" } },
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("batch-2", { observations: [obsB], coversUpToId: "raw-2" }),
			textCustomMessage("raw-unobserved", "cccccccccccc"),
		];
		expect(observedSourceTokensSinceReflectionReview(entries)).toBe(2);
	});

	it("counts raw tokens since the latest Pi compaction without throwing on old memory details", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-1" }),
			oldV2ObservationEntry("v2-obs"),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];

		expect(rawTokensSinceLastCompaction(entries)).toBe(3); // raw-1 + raw-2 from live tail starting at firstKeptEntryId
	});
});
