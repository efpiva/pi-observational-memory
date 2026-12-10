import { describe, expect, it, vi } from "vitest";

import { createMemoryCoordinatorState } from "../src/coordinator.js";
import { Runtime } from "../src/runtime.js";
import { CompactionPolicy } from "../src/compaction-policy.js";
import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import {
	compactionEntry,
	memoryDetails,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2CompactionDetails,
	oldV2ObservationEntry,
	reflection,
	reflectionsRecordedEntry,
	textCustomMessage,
	type TestEntry,
} from "./fixtures/session.js";

function setup(args: { entries: TestEntry[]; observationsPoolMaxTokens?: number; compactHookInFlight?: boolean; activeWorker?: boolean }) {
	let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	const pi = {
		on: vi.fn((eventName: string, cb: typeof handler) => {
			expect(eventName).toBe("session_before_compact");
			handler = cb;
		}),
		appendEntry: vi.fn(),
	};
	const observerController = new AbortController();
	const maintenanceController = new AbortController();
	const memory = createMemoryCoordinatorState();
	if (args.activeWorker) {
		memory.observer = { ...memory.observer, owner: Symbol("observer"), controller: observerController, task: new Promise<void>(() => {}), phase: "observer", draining: true };
		memory.maintenance = { ...memory.maintenance, owner: Symbol("maintenance"), controller: maintenanceController, task: new Promise<void>(() => {}), phase: "reflector", draining: true };
	}
	const compactionPolicy = new CompactionPolicy();
	compactionPolicy.start({ generation: 0, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl" });
	const runtime = {
		compactionPolicy,
		config: {
			observationsPoolMaxTokens: args.observationsPoolMaxTokens ?? 20_000,
		},
		compactHookInFlight: args.compactHookInFlight ?? false,
		memory,
		proactiveCompactionDecision: undefined as { reason?: string } | undefined,
		recordCurrentProactiveCompactionDecision: vi.fn((decision: { reason?: string }) => {
			runtime.proactiveCompactionDecision = decision;
		}),
		invalidateCurrentProactiveCompactionDecision: vi.fn(),
		resolveModel: vi.fn(() => {
			throw new Error("resolveModel must not be called");
		}),
		ensureConfig: vi.fn(),
	};
	registerCompactionHook(pi as any, runtime as any);
	if (!handler) throw new Error("compaction handler was not registered");
	const ctx = {
		cwd: "/tmp/project",
		hasUI: true,
		ui: { notify: vi.fn() },
		sessionManager: {
			getBranch: vi.fn(() => args.entries),
			getSessionId: vi.fn(() => "session-1"),
			getSessionFile: vi.fn(() => "/tmp/session-1.jsonl"),
		},
	};
	const run = (firstKeptEntryId = args.entries.at(-1)?.id ?? "missing") => handler!({
		preparation: { firstKeptEntryId, tokensBefore: 123 },
		branchEntries: args.entries,
		signal: new AbortController().signal,
	}, ctx);
	return { pi, runtime, ctx, run, observerController, maintenanceController };
}

describe("V3 compaction hook", () => {
	it("holds rather than delegating to native compaction when there is no V3 memory", async () => {
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const { run, runtime, pi, observerController, maintenanceController } = setup({ entries, activeWorker: true });
		const pending = run("raw-1");
		await Promise.resolve();
		expect(runtime.compactionPolicy.snapshot().mode).toBe("paused");
		runtime.compactionPolicy.disable();
		await expect(pending).resolves.toBeUndefined();
		expect(runtime.resolveModel).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(runtime.compactHookInFlight).toBe(false);
		expect(observerController.signal.aborted).toBe(false);
		expect(maintenanceController.signal.aborted).toBe(false);
	});

	it("first normal compaction writes covered observations without orphan reflections", async () => {
		const obs1 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
		];
		const { run, observerController, maintenanceController } = setup({ entries, observationsPoolMaxTokens: 100, activeWorker: true });

		const result = await run("raw-1") as any;

		expect(result.compaction.details.fullFold).toBe(false);
		expect(result.compaction.details.observations.map((obs: any) => obs.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(result.compaction.details.reflections).toEqual([]);
		expect(result.compaction.summary).toContain("## Observations");
		expect(result.compaction.summary).not.toContain("## Reflections");
		expect(observerController.signal.aborted).toBe(false);
		expect(maintenanceController.signal.aborted).toBe(false);
	});

	it("writes a normal V3 projection without applying new reflections or drops", async () => {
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
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = await run("raw-2") as any;

		expect(result.compaction.details).toMatchObject({ type: "om.folded", version: 1, fullFold: false });
		expect(result.compaction.details.observations.map((obs: any) => obs.id)).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
		expect(result.compaction.details.reflections.map((ref: any) => ref.id)).toEqual(["eeeeeeeeeeee"]);
		expect(result.compaction.summary).toContain("## Reflections\n[eeeeeeeeeeee]");
		expect(result.compaction.summary).toContain("## Observations");
	});

	it("writes a full V3 projection when observation pool pressure reaches the threshold", async () => {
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
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = await run("raw-2") as any;

		expect(result.compaction.details.fullFold).toBe(true);
		expect(result.compaction.details.observations.map((obs: any) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(result.compaction.details.reflections.map((ref: any) => ref.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
	});

	it("holds old V2-only memory until explicit disable", async () => {
		const entries = [textCustomMessage("raw-1", "aaaa"), oldV2ObservationEntry("v2-obs"), compactionEntry("cmp-v2", { firstKeptEntryId: "raw-1", details: oldV2CompactionDetails() })];
		const { run, runtime } = setup({ entries });
		const pending = run("cmp-v2"); await Promise.resolve(); runtime.compactionPolicy.disable();
		await expect(pending).resolves.toBeUndefined();
	});

	it("fails closed when the prepared discard boundary is missing even if memory exists", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const entries = [
			textCustomMessage("raw-1", "covered source"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
		];
		const { run, runtime } = setup({ entries });

		const result = await run("dangling-boundary");

		expect(result).toEqual({ cancel: true });
		expect(runtime.compactionPolicy.hasHeldWork()).toBe(true);
	});

	it("holds incomplete observation coverage until explicit disable", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-0"] });
		const entries = [textCustomMessage("raw-0", "covered source"), observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-0" }), textCustomMessage("raw-1", "uncovered discarded source"), textCustomMessage("raw-kept", "kept source")];
		const { run, runtime } = setup({ entries });
		const pending = run("raw-kept"); await Promise.resolve(); runtime.compactionPolicy.disable();
		await expect(pending).resolves.toBeUndefined();
		expect(runtime.compactionPolicy.snapshot().mode).toBe("disabled");
	});

	it("uses the actual prepared boundary and holds a split-turn uncovered prefix", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-before"] });
		const entries = [textCustomMessage("raw-before", "covered"), observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-before" }), textCustomMessage("turn-user", "uncovered user half of split turn"), textCustomMessage("turn-assistant-kept", "kept assistant half")];
		const { run, runtime } = setup({ entries }); const pending = run("turn-assistant-kept"); await Promise.resolve(); runtime.compactionPolicy.disable();
		await expect(pending).resolves.toBeUndefined();
	});

	it("keeps the original cut pending, then issues from a fresh caught-up prefix while newer backlog remains", async () => {
		const entries = [textCustomMessage("raw-1", "discarded"), textCustomMessage("kept", "kept")];
		const { run, runtime } = setup({ entries });
		const pending = run("kept");
		await Promise.resolve();
		expect(runtime.compactionPolicy.snapshot().mode).toBe("catching-up");
		entries.push(observationsRecordedEntry("caught-up", {
			observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] })], coversUpToId: "raw-1",
		}));
		entries.push(textCustomMessage("newer-raw", "not required by the fixed cut"));
		runtime.compactionPolicy.wake();
		const result = await pending as any;
		expect(result.compaction.firstKeptEntryId).toBe("kept");
		expect(result.compaction.tokensBefore).toBe(123);
		expect(runtime.compactionPolicy.offers.at(-1)?.target.prefixIds).toEqual(entries.map((entry) => entry.id));
	});

	it("accepts observation and clean-empty coverage at or beyond the last discarded source", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const coveredEntries = [
			textCustomMessage("raw-1", "covered discarded source"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			textCustomMessage("raw-kept", "kept source"),
		];
		const covered = setup({ entries: coveredEntries });
		await expect(covered.run("raw-kept")).resolves.toMatchObject({ compaction: { firstKeptEntryId: "raw-kept" } });

		const cleanEmptyEntries = [
			textCustomMessage("raw-1", "inspected but empty"),
			{
				type: "custom",
				id: "coverage",
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType: "om.observation.coverage",
				data: { version: 1, coversUpToId: "raw-1" },
			},
			textCustomMessage("raw-kept", "kept source"),
			observationsRecordedEntry("om-visible", { observations: [obs], coversUpToId: "raw-1" }),
		];
		const cleanEmpty = setup({ entries: cleanEmptyEntries });
		await expect(cleanEmpty.run("raw-kept")).resolves.toMatchObject({ compaction: { firstKeptEntryId: "raw-kept" } });
	});

	it.each([
		["normal", 100],
		["full fold", 5],
	] as const)("repairs a valid %s crossing-batch projection without a model call", async (_mode, observationsPoolMaxTokens) => {
		const old = observation("aaaaaaaaaaaa", { content: "old memory", sourceEntryIds: ["old-source"], tokenCount: 10 });
		const sentinel = observation("bbbbbbbbbbbb", { content: "DO NOT DEPLOY", sourceEntryIds: ["discarded-sentinel"], tokenCount: 10 });
		const entries = [
			textCustomMessage("old-source", "OLD", { parentId: null }),
			observationsRecordedEntry("old-batch", { observations: [old], coversUpToId: "old-source" }, { parentId: "old-source" }),
			compactionEntry("prior-compaction", { firstKeptEntryId: "discarded-sentinel", details: memoryDetails({ observations: [old] }) }, { parentId: "old-batch" }),
			textCustomMessage("discarded-sentinel", "DO NOT DEPLOY", { parentId: "prior-compaction" }),
			textCustomMessage("kept", "kept", { parentId: "discarded-sentinel" }),
			textCustomMessage("post-cut-source", "retained", { parentId: "kept" }),
			observationsRecordedEntry("crossing-batch", { observations: [sentinel], coversUpToId: "post-cut-source" }, { parentId: "post-cut-source" }),
		];
		const { run, runtime } = setup({ entries, observationsPoolMaxTokens });

		const result = await run("kept") as any;

		expect(result.compaction.details.observations).toContainEqual(sentinel);
		expect(result.compaction.summary).toContain("DO NOT DEPLOY");
		expect(runtime.resolveModel).not.toHaveBeenCalled();
		expect(runtime.proactiveCompactionDecision?.reason).toBeUndefined();
	});

	it("does not block a crossing batch whose omitted observations cite retained sources only", async () => {
		const old = observation("aaaaaaaaaaaa", { content: "old memory", sourceEntryIds: ["old-source"], tokenCount: 10 });
		const retained = observation("bbbbbbbbbbbb", { content: "retained-only", sourceEntryIds: ["post-cut-source"], tokenCount: 10 });
		const entries = [
			textCustomMessage("old-source", "OLD"),
			observationsRecordedEntry("old-batch", { observations: [old], coversUpToId: "old-source" }),
			textCustomMessage("kept", "kept"),
			textCustomMessage("post-cut-source", "retained"),
			observationsRecordedEntry("crossing-batch", { observations: [retained], coversUpToId: "post-cut-source" }),
		];
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = await run("kept") as any;

		expect(result.compaction.details.observations.map((item: any) => item.id)).toEqual(["aaaaaaaaaaaa"]);
	});

	it("keeps OM compaction for a complete pre-cut observation batch", async () => {
		const old = observation("aaaaaaaaaaaa", { content: "complete pre-cut", sourceEntryIds: ["discarded"], tokenCount: 10 });
		const entries = [
			textCustomMessage("discarded", "discarded"),
			observationsRecordedEntry("pre-cut-batch", { observations: [old], coversUpToId: "discarded" }),
			textCustomMessage("kept", "kept"),
		];
		const { run } = setup({ entries });

		await expect(run("kept")).resolves.toMatchObject({ compaction: { details: { observations: [{ id: "aaaaaaaaaaaa" }] } } });
	});

	it("requires no coverage when the prepared discard range contains no source entries", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-kept"] });
		const entries = [
			{ type: "custom", id: "metadata", parentId: null, timestamp: "2026-05-02T10:00:00.000Z", customType: "other", data: {} },
			textCustomMessage("raw-kept", "kept source"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-kept" }),
		];
		const { run } = setup({ entries });

		await expect(run("raw-kept")).resolves.toMatchObject({ compaction: { firstKeptEntryId: "raw-kept" } });
	});

	it("waits for an unresolved active worker without cancelling or duplicating it", async () => {
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const { run, runtime, observerController, maintenanceController } = setup({ entries, activeWorker: true });
		const pending = run("raw-1"); await Promise.resolve();
		expect(runtime.resolveModel).not.toHaveBeenCalled();
		expect(observerController.signal.aborted).toBe(false); expect(maintenanceController.signal.aborted).toBe(false);
		runtime.compactionPolicy.disable(); await expect(pending).resolves.toBeUndefined();
	});

	it("uses a bounded code-owned incomplete-coverage reason", async () => {
		const entries = [
			textCustomMessage("covered", "covered"),
			observationsRecordedEntry("om-obs", { observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["covered"] })], coversUpToId: "covered" }),
			textCustomMessage("untrusted\nidentifier" + "x".repeat(500), "uncovered"),
			textCustomMessage("kept", "kept"),
		];
		const { run, runtime } = setup({ entries });
		const pending = run("kept"); await Promise.resolve();
		expect(runtime.compactionPolicy.snapshot().reason?.length ?? 0).toBeLessThanOrEqual(240);
		runtime.compactionPolicy.disable(); await pending;
	});

	it("reserves preparation identity before fallible work and never restores precise attribution", async () => {
		let handler: any;
		const runtime = new Runtime();
		const owner = runtime.beginProactiveCompaction("session-1", "source")!;
		runtime.memory = { ...runtime.memory, generation: 1, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", stopped: false };
		runtime.prepareProactiveCompactionAttempt(owner, [], undefined);
		registerCompactionHook({ on: (_name: string, value: any) => { handler = value; } } as any, runtime);
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const event = { preparation: { firstKeptEntryId: "raw-1", tokensBefore: 123 }, branchEntries: entries };
		const ctx = { cwd: "/tmp/project", hasUI: false, ui: { notify: vi.fn() } };

		await handler(event, ctx);
		runtime.ensureConfig = vi.fn(() => { throw new Error("config failed"); }) as any;
		await expect(handler(event, ctx)).resolves.toEqual({ cancel: true });

		expect(runtime.proactiveCompactionAttempt?.decision).toBeUndefined();
		expect(runtime.proactiveCompactionAttempt?.decisionAmbiguous).toBe(true);
	});

	it("keeps attribution unavailable when the first preparation throws and the second proceeds", async () => {
		let handler: any;
		const runtime = new Runtime();
		const owner = runtime.beginProactiveCompaction("session-1", "source")!;
		runtime.memory = { ...runtime.memory, generation: 1, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", stopped: false };
		runtime.prepareProactiveCompactionAttempt(owner, [], undefined);
		registerCompactionHook({ on: (_name: string, value: any) => { handler = value; } } as any, runtime);
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const event = { preparation: { firstKeptEntryId: "raw-1", tokensBefore: 123 }, branchEntries: entries };
		const ctx = { cwd: "/tmp/project", hasUI: false, ui: { notify: vi.fn() } };
		let calls = 0;
		runtime.ensureConfig = vi.fn(() => { if (calls++ === 0) throw new Error("first failed"); }) as any;

		await expect(handler(event, ctx)).resolves.toEqual({ cancel: true });
		await handler(event, ctx);

		expect(runtime.proactiveCompactionAttempt?.decision).toBeUndefined();
		expect(runtime.proactiveCompactionAttempt?.decisionAmbiguous).toBe(true);
	});

	it("manual preparation before an owned attempt cannot occupy its decision slot", async () => {
		let handler: any;
		const runtime = new Runtime();
		registerCompactionHook({ on: (_name: string, value: any) => { handler = value; } } as any, runtime);
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const event = { preparation: { firstKeptEntryId: "raw-1", tokensBefore: 123 }, branchEntries: entries };
		const ctx = { cwd: "/tmp/project", hasUI: false, ui: { notify: vi.fn() } };
		await handler(event, ctx);
		const owner = runtime.beginProactiveCompaction("session-1", "source")!;
		runtime.memory = { ...runtime.memory, generation: 1, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", stopped: false };
		runtime.prepareProactiveCompactionAttempt(owner, [], undefined);
		await handler(event, ctx);
		expect(runtime.proactiveCompactionAttempt?.decisionAmbiguous).toBe(false);
		expect(runtime.proactiveCompactionAttempt?.decision).toMatchObject({ firstKeptEntryId: "raw-1", tokensBefore: 123 });
	});

	it("leaves two blocked hooks quiescent and releases both only on explicit disable", async () => {
		const entries = [textCustomMessage("raw-1", "discarded"), textCustomMessage("kept", "kept")];
		const { run, runtime } = setup({ entries, activeWorker: true });
		const first = run("kept"); const second = run("kept");
		for (let index = 0; index < 6; index++) await Promise.resolve();
		const revision = runtime.compactionPolicy.currentRevision();
		for (let index = 0; index < 6; index++) await Promise.resolve();
		expect(runtime.compactionPolicy.currentRevision()).toBe(revision);
		runtime.compactionPolicy.disable(); await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
	});

	it("cancels rather than falling through on disable after ordered-prefix replacement", async () => {
		const entries = [textCustomMessage("raw-1", "discarded"), textCustomMessage("kept", "kept")];
		const { run, runtime } = setup({ entries, activeWorker: true }); const pending = run("kept"); await Promise.resolve();
		entries.reverse(); runtime.compactionPolicy.disable(); await expect(pending).resolves.toEqual({ cancel: true });
	});

	it("tracks an active hook independently from an older compatibility boolean", async () => {
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const { run, runtime } = setup({ entries, compactHookInFlight: true });
		const pending = run("raw-1"); await Promise.resolve();
		expect(runtime.compactionPolicy.activeHookCount()).toBe(1);
		runtime.compactionPolicy.disable(); await expect(pending).resolves.toBeUndefined();
		expect(runtime.compactionPolicy.activeHookCount()).toBe(0);
		expect(runtime.compactHookInFlight).toBe(false);
	});
});
