import {
	buildCompactionProjection,
	entryIndexById,
	isMemoryDetails,
	isSourceEntry,
	observationCoverageThroughPreparedBoundary,
	projectionOmitsCrossingDiscardedObservations,
	renderSummary,
	type Entry,
} from "./session-ledger/index.js";

export type CompactionIdentity = { generation: number; sessionId: string; sessionFile?: string };
export type CompactionResultView = {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	details?: unknown;
	usage?: unknown;
};
export type PreparedCompactionTarget = {
	identity: CompactionIdentity;
	firstKeptEntryId: string;
	lastDiscardedSourceId?: string;
	tokensBefore: number;
	prefixIds: readonly string[];
	priorCompactionIds: ReadonlySet<string>;
};
export type CompactionOffer = {
	target: PreparedCompactionTarget;
	result: CompactionResultView;
	failed: boolean;
	publishedEntryId?: string;
};
export type VerifiedOMPublication = {
	entryId: string;
	target: PreparedCompactionTarget;
	result: CompactionResultView;
};

function sameValue(left: unknown, right: unknown): boolean {
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}

function sameIdentity(left: CompactionIdentity, right: CompactionIdentity): boolean {
	return left.generation === right.generation
		&& left.sessionId === right.sessionId
		&& left.sessionFile === right.sessionFile;
}

function copyTarget(target: PreparedCompactionTarget): PreparedCompactionTarget {
	return {
		identity: { ...target.identity },
		firstKeptEntryId: target.firstKeptEntryId,
		lastDiscardedSourceId: target.lastDiscardedSourceId,
		tokensBefore: target.tokensBefore,
		prefixIds: [...target.prefixIds],
		priorCompactionIds: new Set(target.priorCompactionIds),
	};
}

function jsonSnapshot<T>(value: T): T | undefined {
	try {
		return JSON.parse(JSON.stringify(value)) as T;
	} catch {
		return undefined;
	}
}

export function captureCompactionTarget(
	identity: CompactionIdentity,
	entries: readonly Entry[],
	firstKeptEntryId: string,
	tokensBefore: number,
): PreparedCompactionTarget | undefined {
	if (!identity.sessionId || !Number.isFinite(tokensBefore) || tokensBefore < 0) return undefined;
	const cutIndex = entries.findIndex((entry) => entry.id === firstKeptEntryId);
	if (cutIndex < 0) return undefined;
	let lastDiscardedSourceId: string | undefined;
	for (let index = cutIndex - 1; index >= 0; index--) {
		if (isSourceEntry(entries[index])) {
			lastDiscardedSourceId = entries[index].id;
			break;
		}
	}
	return {
		identity: { ...identity },
		firstKeptEntryId,
		lastDiscardedSourceId,
		tokensBefore,
		prefixIds: entries.map((entry) => entry.id),
		priorCompactionIds: new Set(entries.filter((entry) => entry.type === "compaction").map((entry) => entry.id)),
	};
}

export function isCompactionTargetCurrent(
	target: PreparedCompactionTarget,
	identity: CompactionIdentity,
	entries: readonly Entry[],
): boolean {
	if (!sameIdentity(target.identity, identity) || target.prefixIds.length > entries.length) return false;
	if (!target.prefixIds.every((id, index) => entries[index]?.id === id)) return false;
	const cutIndex = target.prefixIds.indexOf(target.firstKeptEntryId);
	if (cutIndex < 0) return false;
	let actualLastDiscardedSourceId: string | undefined;
	for (let index = cutIndex - 1; index >= 0; index--) {
		if (isSourceEntry(entries[index])) {
			actualLastDiscardedSourceId = entries[index].id;
			break;
		}
	}
	return actualLastDiscardedSourceId === target.lastDiscardedSourceId;
}

export function findNewCompactionEntry(
	entries: readonly Entry[],
	priorEntryIds: ReadonlySet<string>,
	result: CompactionResultView,
): Entry | undefined {
	const matches = entries.filter((entry) => entry.type === "compaction"
		&& !priorEntryIds.has(entry.id)
		&& entry.summary === result.summary
		&& entry.firstKeptEntryId === result.firstKeptEntryId
		&& entry.tokensBefore === result.tokensBefore
		&& sameValue(entry.details, result.details)
		&& (result.usage === undefined || sameValue(entry.usage, result.usage)));
	return matches.length === 1 ? matches[0] : undefined;
}

function latestCompaction(entries: readonly Entry[]): Entry | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (entries[index].type === "compaction") return entries[index];
	}
	return undefined;
}

function offerProvesRequired(
	required: PreparedCompactionTarget,
	offer: CompactionOffer,
	identity: CompactionIdentity,
	entries: readonly Entry[],
): Entry | undefined {
	if (offer.failed || !isCompactionTargetCurrent(required, identity, entries)
		|| !isCompactionTargetCurrent(offer.target, identity, entries)) return undefined;
	const { result, target } = offer;
	if (!result.summary || result.firstKeptEntryId !== target.firstKeptEntryId
		|| result.tokensBefore !== target.tokensBefore || result.usage !== undefined
		|| !isMemoryDetails(result.details)) return undefined;
	const offerEntries = entries.slice(0, target.prefixIds.length);
	const coverage = observationCoverageThroughPreparedBoundary(offerEntries, target.firstKeptEntryId);
	if (!coverage.safe || coverage.lastDiscardedSourceId !== target.lastDiscardedSourceId) return undefined;
	const projection = buildCompactionProjection(offerEntries, target.firstKeptEntryId, {
		observationsPoolMaxTokens: result.details.fullFold ? 0 : Number.POSITIVE_INFINITY,
	});
	if (!sameValue(projection.details, result.details)
		|| renderSummary(result.details.reflections, result.details.observations) !== result.summary
		|| projectionOmitsCrossingDiscardedObservations(offerEntries, target.firstKeptEntryId, {
			observations: result.details.observations,
			details: result.details,
		})) return undefined;
	const indexes = entryIndexById([...entries]);
	if (required.lastDiscardedSourceId !== undefined) {
		const requiredIndex = indexes.get(required.lastDiscardedSourceId);
		const offeredIndex = target.lastDiscardedSourceId === undefined ? undefined : indexes.get(target.lastDiscardedSourceId);
		if (requiredIndex === undefined || offeredIndex === undefined || offeredIndex < requiredIndex) return undefined;
	}
	const saved = findNewCompactionEntry(entries, target.priorCompactionIds, result);
	if (!saved || latestCompaction(entries)?.id !== saved.id || saved.fromHook !== true
		|| !isMemoryDetails(saved.details) || saved.usage !== undefined) return undefined;
	return saved;
}

export function findSufficientOMPublication(
	required: PreparedCompactionTarget,
	offers: readonly CompactionOffer[],
	identity: CompactionIdentity,
	entries: readonly Entry[],
): VerifiedOMPublication | undefined {
	const proofs = offers.flatMap((offer) => {
		const saved = offerProvesRequired(required, offer, identity, entries);
		return saved ? [{ offer, saved }] : [];
	});
	if (proofs.length === 0) return undefined;
	const entryIds = new Set(proofs.map(({ saved }) => saved.id));
	if (entryIds.size !== 1) return undefined;
	const chosen = proofs[0];
	const result = jsonSnapshot(chosen.offer.result);
	if (!result) return undefined;
	return { entryId: chosen.saved.id, target: copyTarget(chosen.offer.target), result };
}

export function isVerifiedOMPublicationCurrent(
	publication: VerifiedOMPublication,
	required: PreparedCompactionTarget,
	identity: CompactionIdentity,
	entries: readonly Entry[],
): boolean {
	const saved = offerProvesRequired(required, {
		target: publication.target,
		result: publication.result,
		failed: false,
	}, identity, entries);
	return saved?.id === publication.entryId;
}
