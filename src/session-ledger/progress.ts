import { estimateEntryTokens } from "../tokens.js";
import { foldLedger } from "./fold.js";
import {
	isObservationCoverageEntry,
	isObservationsRecordedEntry,
	isReflectionCoverageEntry,
	isReflectionsRecordedEntry,
	OM_OBSERVATIONS_RECORDED,
	OM_REFLECTIONS_RECORDED,
	type Entry,
	type Observation,
	type Reflection,
	type V3MemoryCustomType,
} from "./types.js";

const SOURCE_ENTRY_TYPES = new Set(["message", "custom_message", "branch_summary"]);

export function isSourceEntry(entry: Entry): boolean {
	return SOURCE_ENTRY_TYPES.has(entry.type);
}

export function entryIndexById(entries: Entry[]): Map<string, number> {
	const idToIndex = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) idToIndex.set(entries[i].id, i);
	return idToIndex;
}

export function entryIndexForId(entries: Entry[], entryId: string | undefined): number {
	if (!entryId) return -1;
	const idx = entryIndexById(entries).get(entryId);
	return idx ?? -1;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isNonEmptyArray(value: unknown): value is unknown[] {
	return Array.isArray(value) && value.length > 0;
}

function isValidCoverageEntry(entry: Entry, customType: V3MemoryCustomType): entry is Entry & { data: { coversUpToId: string } } {
	if (customType === OM_OBSERVATIONS_RECORDED && isObservationCoverageEntry(entry)) return true;
	if (entry.type !== "custom" || entry.customType !== customType) return false;
	if (!isObject(entry.data) || typeof entry.data.coversUpToId !== "string") return false;

	if (customType === OM_OBSERVATIONS_RECORDED) return isNonEmptyArray(entry.data.observations);
	if (customType === OM_REFLECTIONS_RECORDED) return isNonEmptyArray(entry.data.reflections);
	return isNonEmptyArray(entry.data.observationIds);
}

export function latestCoverageIndex(entries: Entry[], customType: V3MemoryCustomType): number {
	const idToIndex = entryIndexById(entries);
	let latest = -1;

	for (const entry of entries) {
		if (!isValidCoverageEntry(entry, customType)) continue;
		const coveredIndex = idToIndex.get(entry.data.coversUpToId);
		if (coveredIndex === undefined) continue;
		if (coveredIndex > latest) latest = coveredIndex;
	}

	return latest;
}

export function rawTokensAfterIndex(entries: Entry[], index: number): number {
	let total = 0;
	for (let i = Math.max(0, index + 1); i < entries.length; i++) {
		if (isSourceEntry(entries[i])) total += estimateEntryTokens(entries[i]);
	}
	return total;
}

export function rawTokensSinceCoverage(entries: Entry[], customType: V3MemoryCustomType): number {
	return rawTokensAfterIndex(entries, latestCoverageIndex(entries, customType));
}

export function rawTokensSinceObservationCoverage(entries: Entry[]): number {
	return rawTokensSinceCoverage(entries, OM_OBSERVATIONS_RECORDED);
}


type ReflectionReview = {
	observationIndex: number;
	coversUpToIndex: number;
};

function validObservationBatchIndex(entries: Entry[], index: number, idToIndex: Map<string, number>): number | undefined {
	const entry = entries[index];
	if (!entry || !isObservationsRecordedEntry(entry)) return undefined;
	const coverageIndex = idToIndex.get(entry.data.coversUpToId);
	if (coverageIndex === undefined || coverageIndex >= index || !isSourceEntry(entries[coverageIndex])) return undefined;
	return coverageIndex;
}

function reflectionReview(entries: Entry[]): ReflectionReview | undefined {
	const idToIndex = entryIndexById(entries);
	let latest: ReflectionReview | undefined;

	for (let recordIndex = 0; recordIndex < entries.length; recordIndex++) {
		const entry = entries[recordIndex];
		if (!isReflectionCoverageEntry(entry) && !isReflectionsRecordedEntry(entry)) continue;
		const coversUpToIndex = idToIndex.get(entry.data.coversUpToId);
		if (coversUpToIndex === undefined || coversUpToIndex >= recordIndex || !isSourceEntry(entries[coversUpToIndex])) continue;

		let observationIndex = -1;
		if (entry.data.observationEntryId !== undefined) {
			const targetIndex = idToIndex.get(entry.data.observationEntryId);
			if (targetIndex === undefined || targetIndex >= recordIndex) continue;
			const targetCoverageIndex = validObservationBatchIndex(entries, targetIndex, idToIndex);
			if (targetCoverageIndex === undefined || targetCoverageIndex > coversUpToIndex) continue;
			observationIndex = targetIndex;
		} else {
			for (let candidate = 0; candidate < recordIndex; candidate++) {
				const candidateCoverageIndex = validObservationBatchIndex(entries, candidate, idToIndex);
				if (candidateCoverageIndex !== undefined && candidateCoverageIndex <= coversUpToIndex) observationIndex = candidate;
			}
		}

		if (observationIndex >= 0 && (!latest || observationIndex > latest.observationIndex)) {
			latest = { observationIndex, coversUpToIndex };
		}
	}
	return latest;
}

function latestSuccessfulObservationCoverage(entries: Entry[]): { index: number; markerId: string } | undefined {
	const idToIndex = entryIndexById(entries);
	let latest: { index: number; markerId: string } | undefined;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (!isObservationsRecordedEntry(entry) && !isObservationCoverageEntry(entry)) continue;
		const coverageIndex = idToIndex.get(entry.data.coversUpToId);
		if (coverageIndex === undefined || coverageIndex >= index || !isSourceEntry(entries[coverageIndex])) continue;
		if (!latest || coverageIndex > latest.index) latest = { index: coverageIndex, markerId: entry.data.coversUpToId };
	}
	return latest;
}

/** Returns the physical index of the latest observation batch durably examined by reflection. */
export function latestReflectionReviewIndex(entries: Entry[]): number {
	return reflectionReview(entries)?.observationIndex ?? -1;
}

export type ReflectionBacklog = {
	observationEntryId?: string;
	coversUpToId?: string;
	pendingObservationIds: string[];
	activeObservations: Observation[];
	reflections: Reflection[];
	hasUnreviewedBatch: boolean;
};

export function reflectionBacklog(entries: Entry[]): ReflectionBacklog {
	const idToIndex = entryIndexById(entries);
	const examinedIndex = latestReflectionReviewIndex(entries);
	const folded = foldLedger(entries);
	const firstRecordIndex = new Map<string, number>();
	let newestBatchIndex = -1;

	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (!isObservationsRecordedEntry(entry)) continue;
		if (validObservationBatchIndex(entries, index, idToIndex) === undefined) continue;
		newestBatchIndex = index;
		for (const observation of entry.data.observations) {
			if (!firstRecordIndex.has(observation.id)) firstRecordIndex.set(observation.id, index);
		}
	}

	const pendingObservationIds = folded.activeObservations
		.filter((observation) => (firstRecordIndex.get(observation.id) ?? -1) > examinedIndex)
		.map((observation) => observation.id);
	const newestBatch = newestBatchIndex >= 0 ? entries[newestBatchIndex] : undefined;

	return {
		observationEntryId: newestBatch?.id,
		coversUpToId: latestSuccessfulObservationCoverage(entries)?.markerId,
		pendingObservationIds,
		activeObservations: folded.activeObservations,
		reflections: folded.reflections,
		hasUnreviewedBatch: newestBatchIndex > examinedIndex,
	};
}

/** Counts observed source growth only, excluding the unobserved raw tail. */
export function observedSourceTokensSinceReflectionReview(entries: Entry[]): number {
	const review = reflectionReview(entries);
	const observedIndex = latestSuccessfulObservationCoverage(entries)?.index ?? -1;
	if (observedIndex < 0) return 0;
	const startIndex = review?.coversUpToIndex ?? -1;
	if (observedIndex <= startIndex) return 0;
	let total = 0;
	for (let index = startIndex + 1; index <= observedIndex; index++) {
		if (isSourceEntry(entries[index])) total += estimateEntryTokens(entries[index]);
	}
	return total;
}

export type PreparedDiscardCoverage =
	| { safe: true; lastDiscardedSourceId?: string }
	| { safe: false; reason: "missing-boundary" | "incomplete"; lastDiscardedSourceId?: string };

/**
 * Proves observation coverage for the exact source prefix Pi proposes to discard.
 * The kept boundary itself is excluded. A missing boundary is unsafe because the
 * proposed discarded range cannot be established.
 */
export function observationCoverageThroughPreparedBoundary(
	entries: Entry[],
	firstKeptEntryId: string | undefined,
): PreparedDiscardCoverage {
	const boundaryIndex = entryIndexForId(entries, firstKeptEntryId);
	if (boundaryIndex < 0) return { safe: false, reason: "missing-boundary" };

	let lastDiscardedSourceIndex = -1;
	for (let index = boundaryIndex - 1; index >= 0; index--) {
		if (isSourceEntry(entries[index])) {
			lastDiscardedSourceIndex = index;
			break;
		}
	}
	if (lastDiscardedSourceIndex < 0) return { safe: true };

	const lastDiscardedSourceId = entries[lastDiscardedSourceIndex].id;
	if ((latestSuccessfulObservationCoverage(entries)?.index ?? -1) < lastDiscardedSourceIndex) {
		return { safe: false, reason: "incomplete", lastDiscardedSourceId };
	}
	return { safe: true, lastDiscardedSourceId };
}

export function findLastCompactionIndex(entries: Entry[]): number {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") return i;
	}
	return -1;
}


export function rawTokensSinceLastCompaction(entries: Entry[]): number {
	const compactionIndex = findLastCompactionIndex(entries);
	if (compactionIndex === -1) return rawTokensAfterIndex(entries, -1);

	const firstKeptEntryId = entries[compactionIndex].firstKeptEntryId;
	const firstKeptIndex = entryIndexForId(entries, firstKeptEntryId);

	if (firstKeptIndex === -1) return rawTokensAfterIndex(entries, compactionIndex);
	return rawTokensAfterIndex(entries, firstKeptIndex - 1);
}
