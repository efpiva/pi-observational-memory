import {
	OM_FOLDED,
	isMemoryDetails,
	isObservationsDroppedEntry,
	isObservationsRecordedEntry,
	isReflectionsRecordedEntry,
	type Entry,
	type MemoryDetails,
	type Observation,
	type Reflection,
} from "./types.js";
import { entryIndexById, isSourceEntry } from "./progress.js";

export type Projection = {
	observations: Observation[];
	reflections: Reflection[];
};

export type CompactionProjectionConfig = {
	observationsPoolMaxTokens: number;
};

export type CompactionProjection = Projection & {
	fullFold: boolean;
	details: MemoryDetails;
};

type ProjectionBoundary =
	| { kind: "entry"; entryId: string }
	| { kind: "tip" }
	| { kind: "none" };

type ProjectionFoldOptions = {
	observationsBoundary: ProjectionBoundary;
	reflectionsBoundary: ProjectionBoundary;
	dropsBoundary: ProjectionBoundary;
};

function entryBoundary(entryId: string): ProjectionBoundary {
	return { kind: "entry", entryId };
}

function tipBoundary(): ProjectionBoundary {
	return { kind: "tip" };
}

function noneBoundary(): ProjectionBoundary {
	return { kind: "none" };
}

function boundaryIndex(entries: Entry[], indexes: Map<string, number>, boundary: ProjectionBoundary): number {
	if (boundary.kind === "tip") return entries.length - 1;
	if (boundary.kind === "none") return -1;
	return indexes.get(boundary.entryId) ?? -1;
}

function coverageIndex(entry: Entry & { data: { coversUpToId: string } }, indexes: Map<string, number>): number {
	return indexes.get(entry.data.coversUpToId) ?? -1;
}

function isAtOrBefore(index: number, boundaryIndex: number): boolean {
	return index >= 0 && boundaryIndex >= 0 && index <= boundaryIndex;
}

function isCoveredAtOrBefore(
	entry: Entry & { data: { coversUpToId: string } },
	indexes: Map<string, number>,
	boundaryIndex: number,
): boolean {
	return isAtOrBefore(coverageIndex(entry, indexes), boundaryIndex);
}

function foldProjection(entries: Entry[], options: ProjectionFoldOptions): Projection {
	const indexes = entryIndexById(entries);
	const observationsBoundary = boundaryIndex(entries, indexes, options.observationsBoundary);
	const reflectionsBoundary = boundaryIndex(entries, indexes, options.reflectionsBoundary);
	const dropsBoundary = boundaryIndex(entries, indexes, options.dropsBoundary);
	const observations: Observation[] = [];
	const reflections: Reflection[] = [];
	const observationsById = new Set<string>();
	const reflectionsById = new Set<string>();
	const droppedObservationIds = new Set<string>();

	for (const entry of entries) {
		if (isObservationsRecordedEntry(entry) && isCoveredAtOrBefore(entry, indexes, observationsBoundary)) {
			for (const observation of entry.data.observations) {
				if (observationsById.has(observation.id)) continue;
				observationsById.add(observation.id);
				observations.push(observation);
			}
			continue;
		}

		if (isReflectionsRecordedEntry(entry) && isCoveredAtOrBefore(entry, indexes, reflectionsBoundary)) {
			for (const reflection of entry.data.reflections) {
				if (reflectionsById.has(reflection.id)) continue;
				reflectionsById.add(reflection.id);
				reflections.push(reflection);
			}
			continue;
		}

		if (isObservationsDroppedEntry(entry) && isCoveredAtOrBefore(entry, indexes, dropsBoundary)) {
			for (const observationId of entry.data.observationIds) droppedObservationIds.add(observationId);
		}
	}

	return {
		observations: observations.filter((observation) => !droppedObservationIds.has(observation.id)),
		reflections,
	};
}

function projectionFromMemoryDetails(details: MemoryDetails): Projection {
	return {
		observations: [...details.observations],
		reflections: [...details.reflections],
	};
}

function latestV3CompactionDetails(entries: Entry[]): MemoryDetails | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "compaction") continue;
		if (isMemoryDetails(entry.details)) return entry.details;
	}
	return undefined;
}

export function fullProjection(entries: Entry[], upToEntryId?: string): Projection {
	const boundary = upToEntryId ? entryBoundary(upToEntryId) : tipBoundary();
	return foldProjection(entries, {
		observationsBoundary: boundary,
		reflectionsBoundary: boundary,
		dropsBoundary: boundary,
	});
}

export function visibleProjection(entries: Entry[], upToEntryId?: string): Projection {
	if (!upToEntryId) {
		const details = latestV3CompactionDetails(entries);
		return details ? projectionFromMemoryDetails(details) : { observations: [], reflections: [] };
	}

	return buildCompactionProjection(entries, upToEntryId, { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
}

export function latestFullFoldBoundaryId(entries: Entry[]): string | undefined {
	const indexes = entryIndexById(entries);
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "compaction") continue;
		if (!isMemoryDetails(entry.details)) continue;
		if (!entry.details.fullFold) continue;
		if (!entry.firstKeptEntryId) continue;
		if (!indexes.has(entry.firstKeptEntryId)) continue;
		return entry.firstKeptEntryId;
	}
	return undefined;
}

type CanonicalCompactionObservations = {
	unsafe: boolean;
	ordered: Array<{ observation: Observation; covered: boolean; mandatory: boolean }>;
};

function canonicalCompactionObservations(
	entries: Entry[],
	firstKeptEntryId: string,
): CanonicalCompactionObservations {
	const indexes = entryIndexById(entries);
	const cutIndex = indexes.get(firstKeptEntryId);
	if (cutIndex === undefined) return { unsafe: true, ordered: [] };
	const seen = new Set<string>();
	const ordered: CanonicalCompactionObservations["ordered"] = [];
	let unsafe = false;

	for (let recordIndex = 0; recordIndex < entries.length; recordIndex++) {
		const entry = entries[recordIndex];
		if (!isObservationsRecordedEntry(entry)) continue;
		const watermarkIndex = indexes.get(entry.data.coversUpToId);
		for (const observation of entry.data.observations) {
			if (seen.has(observation.id)) continue;
			seen.add(observation.id);
			if (
				watermarkIndex === undefined
				|| watermarkIndex >= recordIndex
				|| !isSourceEntry(entries[watermarkIndex])
			) {
				unsafe = true;
				ordered.push({ observation, covered: false, mandatory: false });
				continue;
			}

			const covered = watermarkIndex <= cutIndex;
			if (covered) {
				ordered.push({ observation, covered: true, mandatory: false });
				continue;
			}

			let mandatory = false;
			for (const sourceEntryId of observation.sourceEntryIds) {
				const sourceIndex = indexes.get(sourceEntryId);
				if (
					sourceIndex === undefined
					|| sourceIndex >= recordIndex
					|| sourceIndex > watermarkIndex
					|| !isSourceEntry(entries[sourceIndex])
				) {
					unsafe = true;
					continue;
				}
				if (sourceIndex < cutIndex) mandatory = true;
			}
			ordered.push({ observation, covered: false, mandatory });
		}
	}
	return { unsafe, ordered };
}

function selectCompactionObservations(
	base: Observation[],
	canonical: CanonicalCompactionObservations,
): Observation[] {
	const baseIds = new Set(base.map((observation) => observation.id));
	return canonical.ordered
		.filter(({ observation, covered, mandatory }) => mandatory || (covered && baseIds.has(observation.id)))
		.map(({ observation }) => observation);
}

export function buildCompactionProjection(
	entries: Entry[],
	firstKeptEntryId: string,
	config: CompactionProjectionConfig,
): CompactionProjection {
	const fullFoldBoundaryId = latestFullFoldBoundaryId(entries);
	const maintenanceBoundary = fullFoldBoundaryId ? entryBoundary(fullFoldBoundaryId) : noneBoundary();
	const normalProjection = foldProjection(entries, {
		observationsBoundary: entryBoundary(firstKeptEntryId),
		reflectionsBoundary: maintenanceBoundary,
		dropsBoundary: maintenanceBoundary,
	});
	const canonical = canonicalCompactionObservations(entries, firstKeptEntryId);
	const normalObservations = selectCompactionObservations(normalProjection.observations, canonical);
	const observationTokens = normalObservations.reduce(
		(total, observation) => total + observation.tokenCount,
		0,
	);
	const fullFold = observationTokens >= config.observationsPoolMaxTokens;
	const baseProjection = fullFold
		? fullProjection(entries, firstKeptEntryId)
		: normalProjection;
	const projection = {
		...baseProjection,
		observations: selectCompactionObservations(baseProjection.observations, canonical),
	};

	const details: MemoryDetails = {
		type: OM_FOLDED,
		version: 1,
		fullFold,
		observations: projection.observations,
		reflections: projection.reflections,
	};

	return {
		fullFold,
		observations: projection.observations,
		reflections: projection.reflections,
		details,
	};
}

/**
 * Verifies that the concrete compaction output preserves every canonical
 * crossing observation needed for source strictly before the immutable cut.
 */
export function projectionOmitsCrossingDiscardedObservations(
	entries: Entry[],
	firstKeptEntryId: string,
	projection: Pick<Projection, "observations"> & { details?: MemoryDetails },
): boolean {
	const canonical = canonicalCompactionObservations(entries, firstKeptEntryId);
	if (canonical.unsafe) return true;
	const projectedById = new Map<string, Observation>();
	for (const observation of projection.observations) {
		if (projectedById.has(observation.id)) return true;
		projectedById.set(observation.id, observation);
	}
	for (const { observation, mandatory } of canonical.ordered) {
		if (!mandatory) continue;
		if (JSON.stringify(projectedById.get(observation.id)) !== JSON.stringify(observation)) return true;
	}
	if (projection.details && JSON.stringify(projection.details.observations) !== JSON.stringify(projection.observations)) {
		return true;
	}
	return false;
}
