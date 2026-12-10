import { describe, expect, it } from "vitest";

import {
	captureCompactionTarget,
	findNewCompactionEntry,
	findSufficientOMPublication,
	isCompactionTargetCurrent,
	isVerifiedOMPublicationCurrent,
	type CompactionOffer,
	type CompactionResultView,
} from "../src/compaction-proof.js";
import { buildCompactionProjection, renderSummary, type Entry } from "../src/session-ledger/index.js";
import {
	compactionEntry,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	reflection,
	reflectionsRecordedEntry,
	textCustomMessage,
	type TestEntry,
} from "./fixtures/session.js";

const identity = { generation: 3, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl" };
const source1 = textCustomMessage("source-1", "one");
const source2 = textCustomMessage("source-2", "two");
const cut = textCustomMessage("cut", "kept");
const observed = observation("aaaaaaaaaaaa", { sourceEntryIds: ["source-1"], content: "remember one" });
const coverage = observationsRecordedEntry("coverage", { observations: [observed], coversUpToId: "source-2" });
const base = [source1, source2, cut, coverage] as Entry[];

function validOffer(entries: Entry[] = base, firstKeptEntryId = "cut", tokensBefore = 20): { offer: CompactionOffer; saved: Entry } {
	const target = captureCompactionTarget(identity, entries, firstKeptEntryId, tokensBefore)!;
	const projection = buildCompactionProjection(entries, firstKeptEntryId, { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
	const result: CompactionResultView = {
		summary: renderSummary(projection.reflections, projection.observations),
		firstKeptEntryId,
		tokensBefore,
		details: projection.details,
	};
	return {
		offer: { target, result, failed: false },
		saved: compactionEntry("saved", { firstKeptEntryId, summary: result.summary, details: result.details }, { tokensBefore, fromHook: true }) as Entry,
	};
}

describe("compaction proof", () => {
	it("captures an immutable prefix and validates exact identity, order, truncation, and descendant appends", () => {
		const entries = [...base];
		const target = captureCompactionTarget(identity, entries, "cut", 20)!;
		entries[0] = textCustomMessage("replacement", "changed") as Entry;
		expect(target.prefixIds).toEqual(["source-1", "source-2", "cut", "coverage"]);
		expect(target.identity).toEqual(identity);
		expect(isCompactionTargetCurrent(target, identity, [...base, textCustomMessage("later", "later") as Entry])).toBe(true);
		expect(isCompactionTargetCurrent(target, { ...identity, generation: 4 }, base)).toBe(false);
		expect(isCompactionTargetCurrent(target, { ...identity, sessionId: "other" }, base)).toBe(false);
		expect(isCompactionTargetCurrent(target, { ...identity, sessionFile: undefined }, base)).toBe(false);
		expect(isCompactionTargetCurrent(target, identity, [source2, source1, cut, coverage] as Entry[])).toBe(false);
		expect(isCompactionTargetCurrent(target, identity, base.slice(0, 3))).toBe(false);
		expect(captureCompactionTarget(identity, base, "missing", 20)).toBeUndefined();
		expect(captureCompactionTarget({ ...identity, sessionId: "" }, base, "cut", 20)).toBeUndefined();
	});

	it("matches exactly one new persisted result with legacy usage wildcard behavior", () => {
		const { offer, saved } = validOffer();
		const old = { ...saved, id: "old" };
		expect(findNewCompactionEntry([old, saved], new Set(["old"]), offer.result)?.id).toBe("saved");
		expect(findNewCompactionEntry([saved, { ...saved, id: "saved-2" }], new Set(), offer.result)).toBeUndefined();
		expect(findNewCompactionEntry([saved], new Set(["saved"]), offer.result)).toBeUndefined();
		for (const changed of [
			{ ...saved, details: { wrong: true } },
			{ ...saved, firstKeptEntryId: "source-2" },
			{ ...saved, tokensBefore: 21 },
		]) expect(findNewCompactionEntry([changed], new Set(), offer.result)).toBeUndefined();
		expect(findNewCompactionEntry([{ ...saved, usage: { total: 1 } }], new Set(), offer.result)?.id).toBe("saved");
		expect(findNewCompactionEntry([{ ...saved, usage: { total: 2 } }], new Set(), { ...offer.result, usage: { total: 1 } })).toBeUndefined();
	});

	it("accepts a later sufficient cut but rejects an earlier cut and retained-boundary equality", () => {
		const required = captureCompactionTarget(identity, base, "source-2", 10)!;
		const later = validOffer();
		const laterEntries = [...base, later.saved];
		expect(findSufficientOMPublication(required, [later.offer], identity, laterEntries)?.entryId).toBe("saved");

		const requiredLater = captureCompactionTarget(identity, base, "cut", 10)!;
		const earlier = validOffer(base, "source-2", 20);
		expect(findSufficientOMPublication(requiredLater, [earlier.offer], identity, [...base, earlier.saved])).toBeUndefined();
	});

	it("rejects native, other-extension, non-OM, usage-bearing, failed, and non-latest publications", () => {
		const { offer, saved } = validOffer();
		for (const candidate of [
			{ ...saved, fromHook: false },
			{ ...saved, fromHook: undefined },
			{ ...saved, details: { type: "other" } },
			{ ...saved, usage: { total: 1 } },
		]) expect(findSufficientOMPublication(offer.target, [offer], identity, [...base, candidate])).toBeUndefined();
		expect(findSufficientOMPublication(offer.target, [{ ...offer, failed: true }], identity, [...base, saved])).toBeUndefined();
		expect(findSufficientOMPublication(offer.target, [offer], identity, [...base, saved, compactionEntry("intervening") as Entry])).toBeUndefined();
	});

	it("rejects fabricated invalid coverage and consistently rerendered altered mandatory crossing details", () => {
		const invalidCoverage = observationsRecordedEntry("coverage", { observations: [observed], coversUpToId: "missing" }) as Entry;
		const invalidBase = [source1, source2, cut, invalidCoverage] as Entry[];
		const fabricated = validOffer(invalidBase);
		expect(findSufficientOMPublication(fabricated.offer.target, [fabricated.offer], identity, [...invalidBase, fabricated.saved])).toBeUndefined();

		const mandatory = observation("bbbbbbbbbbbb", { content: "mandatory crossing", sourceEntryIds: ["discarded"] });
		const crossingBase = [
			textCustomMessage("discarded", "D"),
			textCustomMessage("kept", "K"),
			textCustomMessage("retained", "R"),
			observationsRecordedEntry("crossing", { observations: [mandatory], coversUpToId: "retained" }),
		] as Entry[];
		const valid = validOffer(crossingBase, "kept");
		const details = structuredClone(valid.offer.result.details) as any;
		details.observations = [observation(mandatory.id, { ...mandatory, content: "altered crossing" })];
		const summary = renderSummary(details.reflections, details.observations);
		const result = { ...valid.offer.result, details, summary };
		const altered = { ...valid.saved, details, summary };
		expect(findSufficientOMPublication(valid.offer.target, [{ ...valid.offer, result }], identity, [...crossingBase, altered])).toBeUndefined();
	});

	it("proves a real full-fold result from its historical offer prefix after persistence and later OM appends", () => {
		const pressured = observation("cccccccccccc", { sourceEntryIds: ["source-1"], tokenCount: 10 });
		const offerEntries = [
			source1,
			source2,
			cut,
			observationsRecordedEntry("full-coverage", { observations: [pressured], coversUpToId: "source-2" }),
		] as Entry[];
		const target = captureCompactionTarget(identity, offerEntries, "cut", 20)!;
		const projection = buildCompactionProjection(offerEntries, "cut", { observationsPoolMaxTokens: 1 });
		expect(projection.fullFold).toBe(true);
		const result: CompactionResultView = {
			summary: renderSummary(projection.reflections, projection.observations),
			firstKeptEntryId: "cut",
			tokensBefore: 20,
			details: projection.details,
		};
		const offer = { target, result, failed: false };
		const saved = compactionEntry("saved-full", { firstKeptEntryId: "cut", summary: result.summary, details: result.details }, { tokensBefore: 20, fromHook: true }) as Entry;
		const afterSave = [...offerEntries, saved];
		expect(findSufficientOMPublication(target, [offer], identity, afterSave)?.entryId).toBe("saved-full");

		const laterObservation = observation("dddddddddddd", { content: "later mandatory crossing", sourceEntryIds: ["source-1"] });
		const laterEntries = [
			...afterSave,
			textCustomMessage("later-source", "later"),
			observationsRecordedEntry("later-observation", { observations: [laterObservation], coversUpToId: "later-source" }),
			reflectionsRecordedEntry("later-reflection", { reflections: [reflection("eeeeeeeeeeee", [pressured.id])], coversUpToId: "later-source" }),
			observationsDroppedEntry("later-drop", { observationIds: [laterObservation.id], coversUpToId: "later-source" }),
		] as Entry[];
		expect(findSufficientOMPublication(target, [offer], identity, laterEntries)?.entryId).toBe("saved-full");
	});

	it("allows a fresh offer prefix to add required coverage missing from the original required prefix", () => {
		const requiredEntries = [source1, source2, cut] as Entry[];
		const required = captureCompactionTarget(identity, requiredEntries, "cut", 20)!;
		const offerEntries = [...requiredEntries, coverage] as Entry[];
		const { offer, saved } = validOffer(offerEntries);
		expect(findSufficientOMPublication(required, [offer], identity, [...offerEntries, saved])?.entryId).toBe("saved");
	});

	it("coalesces identical offers, snapshots proof values, and invalidates saved-entry mutation", () => {
		const { offer, saved } = validOffer();
		const independentlySaved = structuredClone(saved) as Entry;
		const entries = [...base, independentlySaved];
		const publication = findSufficientOMPublication(offer.target, [offer, { ...offer }], identity, entries)!;
		expect(publication.entryId).toBe("saved");
		const expectedIdentity = structuredClone(publication.target.identity);
		const expectedResult = structuredClone(publication.result);
		offer.failed = true;
		offer.target.identity.sessionId = "mutated-offer";
		(offer.result.details as any).observations = [];
		expect(publication.target.identity).toEqual(expectedIdentity);
		expect(publication.result).toEqual(expectedResult);
		expect(isVerifiedOMPublicationCurrent(publication, publication.target, identity, entries)).toBe(true);
		expect(isVerifiedOMPublicationCurrent(publication, publication.target, identity, [...base, { ...independentlySaved, id: "replacement" }])).toBe(false);
		expect(isVerifiedOMPublicationCurrent(publication, publication.target, identity, [...base, { ...independentlySaved, summary: `${independentlySaved.summary} changed` }])).toBe(false);
		expect(isVerifiedOMPublicationCurrent(publication, publication.target, identity, [...base, { ...independentlySaved, details: { type: "mutated" } }])).toBe(false);
		expect(isVerifiedOMPublicationCurrent(publication, publication.target, { ...identity, sessionId: "other" }, entries)).toBe(false);
	});
});
