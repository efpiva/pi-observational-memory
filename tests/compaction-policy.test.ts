import { describe, expect, it, vi } from "vitest";

import { CompactionPolicy } from "../src/compaction-policy.js";
import { observation, observationsRecordedEntry, textCustomMessage, compactionEntry } from "./fixtures/session.js";
import type { CompactionOffer } from "../src/compaction-proof.js";
import { buildCompactionProjection, renderSummary } from "../src/session-ledger/index.js";

const identity = { generation: 1, sessionId: "session", sessionFile: "/tmp/session.jsonl" };

function coveredBranch() {
	const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
	return [
		textCustomMessage("raw-1", "source"),
		observationsRecordedEntry("obs", { observations: [obs], coversUpToId: "raw-1" }),
		textCustomMessage("kept", "kept"),
	];
}

describe("OM host compaction policy", () => {
	it("keeps the original required cut while a fresh issuance prefix includes catch-up", () => {
		const policy = new CompactionPolicy();
		policy.start({ ...identity, generation: 0 });
		const initial = [textCustomMessage("raw-1", "source"), textCustomMessage("kept", "kept")];
		const activeIdentity = { ...identity, generation: policy.generation };
		const owner = policy.captureRequired(activeIdentity, initial, "kept", 123)!;
		const fresh = coveredBranch();
		const offerTarget = policy.captureRequired(activeIdentity, fresh, "kept", 123)!;
		expect(policy.requiredTarget(owner)?.prefixIds).toEqual(["raw-1", "kept"]);
		expect(policy.requiredTarget(offerTarget)?.prefixIds).toEqual(["raw-1", "obs", "kept"]);
		expect(policy.requiredTarget(owner)?.tokensBefore).toBe(123);
	});

	it("wakes revisioned waiters on failure, control and release without polling", async () => {
		const policy = new CompactionPolicy();
		const first = policy.currentRevision();
		const woke = vi.fn();
		const waiting = policy.waitForChange(first).then(woke);
		policy.pause("provider\u0000 failed " + "x".repeat(500));
		await waiting;
		expect(woke).toHaveBeenCalledOnce();
		expect(policy.snapshot().reason?.length).toBeLessThanOrEqual(240);
		policy.disable();
		expect(policy.snapshot().mode).toBe("disabled");
	});

	it("requires an actual new current-branch OM publication and rejects failed offers", () => {
		const policy = new CompactionPolicy();
		policy.start({ ...identity, generation: 0 });
		const activeIdentity = { ...identity, generation: policy.generation };
		const entries = coveredBranch();
		const owner = policy.captureRequired(activeIdentity, entries, "kept", 123)!;
		const target = policy.requiredTarget(owner)!;
		const projection = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
		const details = projection.details;
		const result = { summary: renderSummary(projection.reflections, projection.observations), firstKeptEntryId: "kept", tokensBefore: 123, details };
		policy.recordOffer({ target, result, failed: true });
		expect(policy.verify(target, activeIdentity, entries)).toBeUndefined();
		const saved = [...entries, compactionEntry("new-compaction", { firstKeptEntryId: "kept", details, summary: result.summary }, { tokensBefore: 123, fromHook: true })];
		policy.offers.length = 0;
		policy.recordOffer({ target, result, failed: false });
		expect(policy.verify(target, activeIdentity, saved)?.entryId).toBe("new-compaction");
	});

	it("does not infer an unpersisted offer failed when a later hook begins", () => {
		const policy = new CompactionPolicy();
		policy.start({ ...identity, generation: 0 });
		const activeIdentity = { ...identity, generation: policy.generation };
		const entries = coveredBranch();
		const owner = policy.captureRequired(activeIdentity, entries, "kept", 123)!;
		const target = policy.requiredTarget(owner)!;
		const projection = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
		const result = { summary: renderSummary(projection.reflections, projection.observations), firstKeptEntryId: "kept", tokensBefore: 123, details: projection.details };
		policy.recordOffer({ target, result, failed: false });
		policy.captureRequired(activeIdentity, entries, "kept", 456);
		const saved = [...entries, compactionEntry("late-saved", { firstKeptEntryId: "kept", details: projection.details, summary: result.summary }, { tokensBefore: 123, fromHook: true })];
		expect(policy.verify(target, activeIdentity, saved)?.entryId).toBe("late-saved");
	});

	it("reuses sufficient saved A while preserving unknown B and refreshes proof from actual saved B", () => {
		const policy = new CompactionPolicy();
		policy.start({ ...identity, generation: 0 });
		const activeIdentity = { ...identity, generation: policy.generation };
		const entries = coveredBranch();
		const targetA = policy.requiredTarget(policy.captureRequired(activeIdentity, entries, "kept", 123)!)!;
		const targetB = policy.requiredTarget(policy.captureRequired(activeIdentity, entries, "kept", 456)!)!;
		const projection = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
		const summary = renderSummary(projection.reflections, projection.observations);
		const offerA: CompactionOffer = { target: targetA, result: { summary, firstKeptEntryId: "kept", tokensBefore: 123, details: projection.details }, failed: false };
		const offerB: CompactionOffer = { target: targetB, result: { summary, firstKeptEntryId: "kept", tokensBefore: 456, details: projection.details }, failed: false };
		policy.recordOffer(offerA);
		policy.recordOffer(offerB);
		const savedA = [...entries, compactionEntry("saved-a", { firstKeptEntryId: "kept", details: projection.details, summary }, { tokensBefore: 123, fromHook: true })];
		policy.refreshOfferPublications(activeIdentity, savedA);
		expect(offerA.publishedEntryId).toBe("saved-a");
		expect(offerB.publishedEntryId).toBeUndefined();
		expect(policy.hasUnpublishedOffers()).toBe(true);
		expect(policy.verify(targetA, activeIdentity, savedA)?.entryId).toBe("saved-a");
		expect(policy.publication?.entryId).toBe("saved-a");
		expect(offerB.publishedEntryId).toBeUndefined();
		const intervening = [...savedA, compactionEntry("native", { firstKeptEntryId: "kept", details: undefined, summary: "native" }, { tokensBefore: 456, fromHook: false })];
		policy.refreshOfferPublications(activeIdentity, intervening);
		expect(policy.publication).toBeUndefined();
		expect(policy.verify(targetA, activeIdentity, intervening)).toBeUndefined();
		const savedB = [...savedA, compactionEntry("saved-b", { firstKeptEntryId: "kept", details: projection.details, summary }, { tokensBefore: 456, fromHook: true })];
		policy.refreshOfferPublications(activeIdentity, savedB);
		expect(offerB.publishedEntryId).toBe("saved-b");
		expect(policy.hasUnpublishedOffers()).toBe(false);
		expect(policy.publication?.entryId).toBe("saved-b");
		expect(policy.verify(targetA, activeIdentity, savedB)?.entryId).toBe("saved-b");
	});

	it("aggregates required assessments without letting one ready hook clear a paused peer", () => {
		const policy = new CompactionPolicy(); policy.start({ ...identity, generation: 0 });
		const active = { ...identity, generation: policy.generation }; const entries = coveredBranch();
		const first = policy.captureRequired(active, entries, "kept", 1)!; const second = policy.captureRequired(active, entries, "kept", 2)!;
		policy.updateAssessment(first, { mode: "paused", reason: "unsafe" });
		const revision = policy.currentRevision(); policy.updateAssessment(second, { mode: "ready", summary: "safe", details: {} });
		expect(policy.snapshot()).toMatchObject({ mode: "paused", reason: "unsafe" });
		policy.updateAssessment(first, { mode: "paused", reason: "unsafe" });
		expect(policy.currentRevision()).toBe(revision);
	});

	it("keeps unknown-target safety debt paused while known targets assess ready", () => {
		const policy = new CompactionPolicy(); policy.start({ ...identity, generation: 0 });
		policy.acquireSafetyDebt("unknown target"); const active = { ...identity, generation: policy.generation }; const entries = coveredBranch();
		const owner = policy.captureRequired(active, entries, "kept", 1)!;
		policy.updateAssessment(owner, { mode: "ready", summary: "safe", details: {} });
		expect(policy.snapshot()).toMatchObject({ mode: "paused", reason: "unknown target" });
	});

	it("uses generation-scoped holds so old cleanup cannot clear replacements", () => {
		const policy = new CompactionPolicy(); policy.start({ ...identity, generation: 0 });
		const old = policy.acquireHold("context"); policy.start({ ...identity, generation: 0 });
		const replacement = policy.acquireHold("context"); policy.releaseHold(old);
		expect(policy.snapshot().heldWork).toBe(1); policy.releaseHold(replacement); expect(policy.snapshot().heldWork).toBe(0);
	});

	it("refuses enable while retained or native work is unsettled", () => {
		const policy = new CompactionPolicy();
		policy.disable();
		const retained = policy.acquireHold("retained");
		expect(policy.canEnable({ isIdle: () => true })).toBe(false);
		policy.releaseHold(retained);
		expect(policy.canEnable({ isIdle: () => false })).toBe(false);
		expect(policy.canEnable({ isIdle: () => true })).toBe(true);
	});
});
