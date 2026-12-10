import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryCoordinatorState, stopMemoryCoordinator } from "../src/coordinator.js";
import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { maybeRequestProactiveCompaction, registerCompactionTrigger } from "../src/hooks/compaction-trigger.js";
import { Runtime } from "../src/runtime.js";
import { compactionEntry, memoryDetails, observation, observationsRecordedEntry, rawMessage, textCustomMessage, type TestEntry } from "./fixtures/session.js";

function captureHandler(args: { compactAfterTokens?: number; compactAfterTokensMode?: "calibrated" | "ratio"; compactAfterTokensRatio?: number; passive?: boolean; compactInFlight?: boolean } = {}) {
	let registered: ((event: unknown, ctx: any) => void) | undefined;
	const pi = {
		on: vi.fn((name: string, cb: typeof registered) => {
			expect(name).toBe("agent_settled");
			registered = cb;
		}),
	};
	const runtime = new Runtime();
	runtime.configLoaded = true;
	runtime.config = {
		...runtime.config,
		compactAfterTokens: args.compactAfterTokens ?? 3,
		compactAfterTokensMode: args.compactAfterTokensMode ?? "calibrated",
		compactAfterTokensRatio: args.compactAfterTokensRatio ?? 0.68,
		passive: args.passive ?? false,
	};
	runtime.compactInFlight = args.compactInFlight ?? false;
	vi.spyOn(runtime, "beginProactiveCompaction");
	registerCompactionTrigger(pi as any, runtime);
	if (!registered) throw new Error("agent_settled handler was not registered");
	const handler = (event: unknown, ctx: any) => {
		if (runtime.memory.stopped) {
			runtime.memory = {
				...createMemoryCoordinatorState(), generation: 1, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx, stopped: false,
			};
		}
		registered!(event, ctx);
	};
	return { handler, runtime };
}

function agentSettled() {
	return { type: "agent_settled" };
}

function withCoverage(entries: TestEntry[]): TestEntry[] {
	const lastSource = [...entries].reverse().find((entry) => ["message", "custom_message", "branch_summary"].includes(entry.type));
	if (!lastSource) return entries;
	const covered = observation("aaaaaaaaaaaa", { sourceEntryIds: [lastSource.id] });
	return [...entries, observationsRecordedEntry(`coverage-${lastSource.id}`, { observations: [covered], coversUpToId: lastSource.id })];
}

function fakeCtx(branches: TestEntry[][], overrides: Record<string, unknown> = {}) {
	const coveredBranches = branches.map(withCoverage);
	let branchIndex = 0;
	let lastReturned = coveredBranches[0];
	const getBranch = vi.fn(() => {
		lastReturned = coveredBranches[Math.min(branchIndex++, coveredBranches.length - 1)];
		return lastReturned;
	});
	return {
		cwd: "/tmp/project",
		sessionManager: {
			getBranch,
			getSessionId: () => "session-1",
			getSessionFile: () => "/tmp/session-1.jsonl",
			getLeafId: () => lastReturned.at(-1)?.id,
		},
		hasUI: true,
		ui: { notify: vi.fn() },
		isIdle: vi.fn(() => true),
		compact: vi.fn(),
		model: undefined,
		...overrides,
	};
}

const dueBranch = [textCustomMessage("raw-1", "aaaaaaaaaaaa")]; // 3 tokens
const belowBranch = [textCustomMessage("raw-1", "aaaa")]; // 1 token

describe("V3 compaction trigger", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("ignores a late agent_settled callback with Pi's stale context", () => {
		const { handler, runtime } = captureHandler();
		const compact = vi.fn();
		const notify = vi.fn();
		const staleCtx = {
			get cwd(): never {
				throw new Error("This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().");
			},
			compact,
			ui: { notify },
		};

		expect(() => handler(agentSettled(), staleCtx)).not.toThrow();
		expect(runtime.beginProactiveCompaction).not.toHaveBeenCalled();
		expect(runtime.compactInFlight).toBe(false);
		expect(compact).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("does nothing below compactAfterTokens", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 3 });
		const ctx = fakeCtx([belowBranch]);

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(runtime.compactInFlight).toBe(false);
		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("calls compact when compactAfterTokens is reached", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 3 });
		const ctx = fakeCtx([dueBranch]);

		handler(agentSettled(), ctx);
		expect(runtime.compactInFlight).toBe(true);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Observational memory: compaction threshold reached (~3 estimated source tokens); triggering compaction",
			"info",
		);
	});

	it("skips passive mode", async () => {
		const { handler, runtime } = captureHandler({ passive: true });
		const ctx = fakeCtx([dueBranch]);

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(runtime.compactInFlight).toBe(false);
		expect(ctx.sessionManager.getBranch).not.toHaveBeenCalled();
		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("skips when compaction is already in flight", async () => {
		const { handler } = captureHandler({ compactInFlight: true });
		const ctx = fakeCtx([dueBranch]);

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.sessionManager.getBranch).not.toHaveBeenCalled();
		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("does not await or abort active coordinator tasks before compacting", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		const ctx = fakeCtx([dueBranch]);
		const observerController = new AbortController();
		const maintenanceController = new AbortController();
		const memory = createMemoryCoordinatorState();
		memory.observer = { ...memory.observer, owner: Symbol("observer"), controller: observerController, task: new Promise<void>(() => {}), phase: "observer", draining: true };
		memory.maintenance = { ...memory.maintenance, owner: Symbol("maintenance"), controller: maintenanceController, task: new Promise<void>(() => {}), phase: "reflector", draining: true };
		runtime.memory = { ...memory, generation: 1, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };

		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
		expect(observerController.signal.aborted).toBe(false);
		expect(maintenanceController.signal.aborted).toBe(false);
	});

	it("does not admit compaction if context is already busy", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 3 });
		const ctx = fakeCtx([dueBranch], { isIdle: vi.fn(() => false) });

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(runtime.compactInFlight).toBe(false);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("re-checks threshold after deferral and skips if another compaction already reduced pressure", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 3 });
		const ctx = fakeCtx([dueBranch, belowBranch]);

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(runtime.compactInFlight).toBe(false);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Observational memory: compaction skipped — another compaction already ran before deferred compaction",
			"info",
		);
	});

	it("counts raw tokens since the latest Pi compaction using V3 progress helpers", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 3 });
		const branch = [
			textCustomMessage("raw-1", "aaaaaaaaaaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-2" }),
			textCustomMessage("raw-2", "aaaa"),
			textCustomMessage("raw-3", "bbbbbbbb"),
		];
		const ctx = fakeCtx([branch]);

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("does not compact when provider context and anchored growth exceed the threshold but raw progress does not", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 130000 });
		const branch = [
			compactionEntry("cmp-1", { firstKeptEntryId: "baseline" }),
			rawMessage("baseline", "baseline", {
				message: {
					role: "assistant",
					content: "baseline",
					stopReason: "end_turn",
					usage: { totalTokens: 5000 },
				},
			}),
			textCustomMessage("raw-1", "a".repeat(302_248)), // 75,562 tokens plus the 2-token baseline message
		];
		const ctx = fakeCtx([branch], {
			getContextUsage: vi.fn(() => ({ tokens: 135636, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(runtime.compactInFlight).toBe(false);
	});

	it("uses raw progress when provider growth is lower than the raw threshold", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 3 });
		const branch = [
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-1" }),
			rawMessage("assistant-1", "done", {
				message: { role: "assistant", content: "done", stopReason: "end_turn", usage: { totalTokens: 100 } },
			}),
			textCustomMessage("raw-1", "aaaaaaaaaaaa"),
		];
		const ctx = fakeCtx([branch], {
			getContextUsage: vi.fn(() => ({ tokens: 101, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("uses raw progress from the first kept entry through the current branch", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 3 });
		const branch = [
			textCustomMessage("old", "bbbbbbbbbbbb"),
			compactionEntry("cmp-1", { firstKeptEntryId: "kept" }),
			textCustomMessage("kept", "aaaaaaaa"),
			textCustomMessage("new", "bbbbbbbbbbbb"),
		];
		const ctx = fakeCtx([branch], {
			getContextUsage: vi.fn(() => ({ tokens: 1, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("uses raw progress from the branch start before the first compaction", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 3 });
		const ctx = fakeCtx([dueBranch], {
			getContextUsage: vi.fn(() => ({ tokens: 1, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("uses the same raw metric after deferred re-check", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 3 });
		const ctx = fakeCtx([dueBranch, dueBranch], {
			getContextUsage: vi.fn(() => ({ tokens: 1, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
		expect(runtime.compactInFlight).toBe(true);
	});

	it("ignores high provider context before the first compaction", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 130000 });
		const ctx = fakeCtx([dueBranch], {
			getContextUsage: vi.fn(() => ({ tokens: 130000, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("compacts when raw progress equals the threshold", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 3 });
		const branch = [
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-1" }),
			rawMessage("assistant-1", "done", {
				message: { role: "assistant", content: "done", stopReason: "end_turn", usage: { totalTokens: 100 } },
			}),
			textCustomMessage("raw-1", "aaaaaaaaaaaa"),
		];
		const ctx = fakeCtx([branch], {
			getContextUsage: vi.fn(() => ({ tokens: 101, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("uses raw progress when provider usage is unknown or has no baseline", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 3 });
		const branch = [compactionEntry("cmp-1"), textCustomMessage("raw-1", "aaaa")];
		const ctx = fakeCtx([branch], {
			getContextUsage: vi.fn(() => ({ tokens: null, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("rechecks raw progress after deferral", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 3 });
		const ctx = fakeCtx([dueBranch, belowBranch], {
			getContextUsage: vi.fn(() => ({ tokens: 1, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).not.toHaveBeenCalled();
		expect(runtime.compactInFlight).toBe(false);
	});

	it("falls back to raw progress after a model change", async () => {
		const { handler } = captureHandler({ compactAfterTokens: 3 });
		const branch = [
			compactionEntry("cmp-1"),
			rawMessage("assistant-1", "done", {
				message: { role: "assistant", content: "done", stopReason: "end_turn", usage: { totalTokens: 60000 } },
			}),
			{ type: "model_change", id: "model-1", timestamp: "2026-05-02T10:00:00.000Z" },
			textCustomMessage("raw-1", "aaaa"),
		];
		const ctx = fakeCtx([branch], {
			getContextUsage: vi.fn(() => ({ tokens: 190000, contextWindow: 200000 })),
		});

		handler(agentSettled(), ctx);
		await vi.runAllTimersAsync();

		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("skips uncovered source without starting a drain, then rechecks after worker progress", async () => {
		const { handler, runtime } = captureHandler({ compactAfterTokens: 3 });
		const source = textCustomMessage("raw-1", "aaaaaaaaaaaa");
		const covered = withCoverage([source]);
		let entries: TestEntry[] = [source];
		const ctx = {
			cwd: "/tmp/project", hasUI: false, ui: { notify: vi.fn() }, model: undefined,
			isIdle: () => true, compact: vi.fn(),
			sessionManager: {
				getBranch: () => entries,
				getSessionId: () => "session-1",
				getSessionFile: () => "/tmp/session-1.jsonl",
			},
		};

		handler(agentSettled(), ctx);
		expect(runtime.beginProactiveCompaction).not.toHaveBeenCalled();
		entries = covered;
		runtime.onMemoryProgress(ctx);
		await vi.runAllTimersAsync();
		expect(ctx.compact).toHaveBeenCalledOnce();
	});

	it("scopes a successful source-frontier fence to the branch that contains it", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		let branchAComplete: (() => void) | undefined;
		const branchA = fakeCtx([[textCustomMessage("branch-a", "aaaaaaaaaaaa")]], {
			compact: vi.fn((callbacks) => { branchAComplete = callbacks.onComplete; }),
		});
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 9, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: branchA as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, branchA as any);
		await vi.runAllTimersAsync();
		branchAComplete!();
		expect(runtime.lastSuccessfulProactiveCompaction).toEqual({ sessionId: "session-1", sourceFrontierId: "branch-a" });

		maybeRequestProactiveCompaction(runtime, branchA as any);
		await vi.runAllTimersAsync();
		expect(branchA.compact).toHaveBeenCalledOnce();

		const branchB = fakeCtx([[textCustomMessage("branch-b", "bbbbbbbbbbbb")]]);
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 10, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: branchB as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, branchB as any);
		await vi.runAllTimersAsync();
		expect(branchB.compact).toHaveBeenCalledOnce();
	});

	it("uses the latest same-identity runtime context and rejects a replaced branch", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		const oldCtx = fakeCtx([dueBranch]);
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 7, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: oldCtx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, oldCtx as any);
		const replacement = fakeCtx([[textCustomMessage("replacement", "aaaaaaaaaaaa")]]);
		runtime.memory.ctx = replacement as any;
		await vi.runAllTimersAsync();
		expect(oldCtx.compact).not.toHaveBeenCalled();
		expect(replacement.compact).not.toHaveBeenCalled();
		expect(runtime.compactInFlight).toBe(false);
	});

	it("does not reserve a proactive owner while busy and reconsiders on a later idle wake", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		let idle = false;
		const ctx = fakeCtx([dueBranch], { isIdle: () => idle });
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 2, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, ctx as any);
		expect(runtime.compactInFlight).toBe(false);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		idle = true;
		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();
		expect(ctx.compact).toHaveBeenCalledOnce();
	});

	it("invalidates old callbacks on stop without clearing or fencing a new owner", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		const oldCallbacks: any[] = [];
		const oldCtx = fakeCtx([dueBranch], { compact: vi.fn((callbacks) => oldCallbacks.push(callbacks)) });
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 3, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: oldCtx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, oldCtx as any);
		await vi.runAllTimersAsync();
		expect(oldCallbacks).toHaveLength(1);
		stopMemoryCoordinator(runtime, "tree replacement");

		const nextCallbacks: any[] = [];
		const nextBranch = [textCustomMessage("new-source", "aaaaaaaaaaaa")];
		const nextCtx = fakeCtx([nextBranch], { compact: vi.fn((callbacks) => nextCallbacks.push(callbacks)) });
		runtime.memory = { ...createMemoryCoordinatorState(), generation: runtime.memory.generation + 1, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: nextCtx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, nextCtx as any);
		await vi.runAllTimersAsync();
		const newOwner = runtime.proactiveCompactionOwner;
		oldCallbacks[0].onComplete();
		oldCallbacks[0].onError(new Error("late old failure"));
		expect(runtime.proactiveCompactionOwner).toBe(newOwner);
		expect(runtime.compactInFlight).toBe(true);
		expect(runtime.lastSuccessfulProactiveCompaction).toBeUndefined();
		nextCallbacks[0].onComplete();
		expect(runtime.lastSuccessfulProactiveCompaction).toEqual({ sessionId: "session-1", sourceFrontierId: "new-source" });
	});

	it("reports the actual saved native fallback with the scoped crossing reason", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		const source = textCustomMessage("raw-1", "aaaaaaaaaaaa");
		const covered = withCoverage([source]);
		let branch: TestEntry[] = covered;
		let callbacks: any;
		const notify = vi.fn();
		const ctx = {
			cwd: "/tmp/project", hasUI: true, ui: { notify }, model: undefined, isIdle: () => true,
			compact: vi.fn((value) => { callbacks = value; }),
			sessionManager: {
				getBranch: () => branch,
				getSessionId: () => "session-1",
				getSessionFile: () => "/tmp/session-1.jsonl",
			},
		};
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 5, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();
		const owner = runtime.proactiveCompactionOwner!;
		runtime.recordProactiveCompactionDecision(owner, {
			firstKeptEntryId: "raw-1", tokensBefore: 123,
			priorCompactionId: undefined,
			reason: "projection omits observations from discarded source history",
		});
		const result = { summary: "same summary", firstKeptEntryId: "raw-1", tokensBefore: 123, details: { readFiles: [] }, usage: { totalTokens: 9 } };
		branch = [...covered, { type: "compaction", id: "new-native", timestamp: "2026-09-17T13:00:00.000Z", ...result, fromHook: false } as TestEntry];
		callbacks.onComplete(result);

		expect(notify).toHaveBeenCalledWith(
			"Observational memory: native fallback compaction complete: projection omits observations from discarded source history",
			"info",
		);
		expect(runtime.lastSuccessfulProactiveCompaction).toEqual({ sessionId: "session-1", sourceFrontierId: "raw-1" });
	});

	it("uses the unique new saved entry when an older compaction has the same summary", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		const old = { type: "compaction", id: "old", timestamp: "2026-09-17T10:00:00.000Z", summary: "repeated", firstKeptEntryId: "old-cut", tokensBefore: 50, details: { type: "other" }, fromHook: true } as TestEntry;
		const source = textCustomMessage("raw-1", "aaaaaaaaaaaa");
		const covered = withCoverage([old, source]);
		let branch: TestEntry[] = covered;
		let callbacks: any;
		const notify = vi.fn();
		const ctx = {
			cwd: "/tmp/project", hasUI: true, ui: { notify }, model: undefined, isIdle: () => true,
			compact: vi.fn((value) => { callbacks = value; }),
			sessionManager: { getBranch: () => branch, getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
		};
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 6, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();
		const result = { summary: "repeated", firstKeptEntryId: "raw-1", tokensBefore: 123, details: memoryDetails({ observations: [] }), usage: undefined };
		branch = [...covered, { type: "compaction", id: "new", timestamp: "2026-09-17T13:00:00.000Z", ...result, fromHook: true } as TestEntry];
		callbacks.onComplete(result);

		expect(notify).toHaveBeenCalledWith("Observational memory: OM compaction complete", "info");
		expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("other-extension"), "info");
	});

	it("classifies other-extension and unverified persisted outcomes truthfully", async () => {
		for (const [entry, expected] of [
			[{ type: "compaction", id: "other", summary: "other", firstKeptEntryId: "raw-1", tokensBefore: 123, details: { type: "other" }, fromHook: true }, "Observational memory: other-extension compaction complete"],
			[{ type: "compaction", id: "native", summary: "other", firstKeptEntryId: "raw-1", tokensBefore: 123, details: { type: "other" }, fromHook: false }, "Observational memory: native fallback compaction complete: reason unavailable for this attempt"],
			[undefined, "Observational memory: compaction complete: origin unverified"],
		] as const) {
			const runtime = new Runtime();
			runtime.configLoaded = true;
			runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
			const covered = withCoverage([textCustomMessage("raw-1", "aaaaaaaaaaaa")]);
			let branch: TestEntry[] = covered;
			let callbacks: any;
			const notify = vi.fn();
			const ctx = { cwd: "/tmp/project", hasUI: true, ui: { notify }, model: undefined, isIdle: () => true, compact: vi.fn((value) => { callbacks = value; }), sessionManager: { getBranch: () => branch, getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } };
			runtime.memory = { ...createMemoryCoordinatorState(), generation: 7, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
			maybeRequestProactiveCompaction(runtime, ctx as any);
			await vi.runAllTimersAsync();
			const result = { summary: "other", firstKeptEntryId: "raw-1", tokensBefore: 123, details: { type: "other" } };
			if (entry) branch = [...covered, entry as TestEntry];
			callbacks.onComplete(result);
			expect(notify).toHaveBeenCalledWith(expected, "info");
		}
	});

	it.each([
		["changed generation", (runtime: Runtime, _ctx: any) => { runtime.memory.generation++; }],
		["changed live session id", (_runtime: Runtime, ctx: any) => { ctx.sessionManager.getSessionId = () => "session-2"; }],
		["changed live session file", (_runtime: Runtime, ctx: any) => { ctx.sessionManager.getSessionFile = () => "/tmp/session-2.jsonl"; }],
		["throwing live session id", (_runtime: Runtime, ctx: any) => { ctx.sessionManager.getSessionId = () => { throw new Error("live ID unavailable"); }; }],
		["throwing live session file", (_runtime: Runtime, ctx: any) => { ctx.sessionManager.getSessionFile = () => { throw new Error("live file unavailable"); }; }],
	] as const)("rejects stale success and error callbacks after %s", async (_name, invalidate) => {
		for (const terminal of ["success", "error"] as const) {
			const runtime = new Runtime();
			runtime.configLoaded = true;
			runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
			let callbacks: any;
			const ctx = fakeCtx([dueBranch], { compact: vi.fn((value) => { callbacks = value; }) });
			runtime.memory = { ...createMemoryCoordinatorState(), generation: 5, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
			maybeRequestProactiveCompaction(runtime, ctx as any);
			await vi.runAllTimersAsync();
			(ctx.ui.notify as any).mockClear();
			invalidate(runtime, ctx);
			if (terminal === "success") expect(() => callbacks.onComplete()).not.toThrow();
			else expect(() => callbacks.onError(new Error("host failure"))).not.toThrow();
			expect(runtime.lastSuccessfulProactiveCompaction).toBeUndefined();
			expect(ctx.ui.notify).not.toHaveBeenCalled();
			expect(runtime.compactInFlight).toBe(false);
			expect(runtime.proactiveCompactionOwner).toBeUndefined();
			expect(runtime.proactiveCompactionAttempt).toBeUndefined();
		}
	});

	it("stale callbacks never clear a newer owner", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		let callbacks: any;
		const ctx = fakeCtx([dueBranch], { compact: vi.fn((value) => { callbacks = value; }) });
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 5, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();
		const oldOwner = runtime.proactiveCompactionOwner!;
		const newerOwner = Symbol("newer");
		runtime.proactiveCompactionOwner = newerOwner;
		expect(() => callbacks.onComplete()).not.toThrow();
		expect(() => callbacks.onError(new Error("late"))).not.toThrow();
		expect(runtime.proactiveCompactionOwner).toBe(newerOwner);
		expect(runtime.compactInFlight).toBe(true);
		expect(runtime.lastSuccessfulProactiveCompaction).toBeUndefined();
		expect(runtime.proactiveCompactionAttempt?.owner).toBe(oldOwner);
	});

	it.each(["branch", "metadata"] as const)("keeps saved success successful when %s inspection throws", async (failure) => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		const covered = withCoverage([textCustomMessage("raw-1", "aaaaaaaaaaaa")]);
		let branch: TestEntry[] = covered;
		let hostCallbacks: any;
		const notify = vi.fn();
		let branchInspectionFailed = false;
		const getBranch = vi.fn(() => {
			if (failure === "branch" && hostCallbacks && !branchInspectionFailed) {
				branchInspectionFailed = true;
				throw new Error("inspection failed");
			}
			return branch;
		});
		const ctx = { cwd: "/tmp/project", hasUI: true, ui: { notify }, model: undefined, isIdle: () => true,
			compact: vi.fn((callbacks) => {
				hostCallbacks = {
					onComplete: (result: any) => { try { callbacks.onComplete(result); } catch (error) { callbacks.onError(error as Error); } },
					onError: callbacks.onError,
				};
			}),
			sessionManager: { getBranch, getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
		};
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 5, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();
		const details = failure === "metadata" ? { toJSON: () => { throw new Error("metadata failed"); } } : { readFiles: [] };
		const result = { summary: "saved", firstKeptEntryId: "raw-1", tokensBefore: 123, details };
		branch = [...covered, { type: "compaction", id: "saved", timestamp: "2026-09-17T13:00:00.000Z", ...result, fromHook: false } as TestEntry];
		hostCallbacks.onComplete(result);
		expect(runtime.lastSuccessfulProactiveCompaction).toEqual({ sessionId: "session-1", sourceFrontierId: "raw-1" });
		expect(runtime.compactInFlight).toBe(false);
		expect(notify).toHaveBeenCalledWith("Observational memory: compaction complete: origin unverified", "info");
		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();
		expect(ctx.compact).toHaveBeenCalledOnce();
	});

	it("turns a second preparation failure into a bounded pause instead of native fallback", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		const source = textCustomMessage("raw-1", "aaaaaaaaaaaa");
		const covered = withCoverage([source]);
		let branch: TestEntry[] = covered;
		let callbacks: any;
		const notify = vi.fn();
		const ctx = { cwd: "/tmp/project", hasUI: true, ui: { notify }, model: undefined, isIdle: () => true,
			compact: vi.fn((value) => { callbacks = value; }),
			sessionManager: { getBranch: () => branch, getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
		};
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 5, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
		maybeRequestProactiveCompaction(runtime, ctx as any);
		await vi.runAllTimersAsync();
		let hook: any;
		registerCompactionHook({ on: (_name: string, value: any) => { hook = value; } } as any, runtime);
		const event = { preparation: { firstKeptEntryId: "raw-1", tokensBefore: 123 }, branchEntries: covered };
		await hook(event, ctx);
		runtime.ensureConfig = vi.fn(() => { throw new Error("config failed"); }) as any;
		await expect(hook(event, ctx)).resolves.toEqual({ cancel: true });
		expect(runtime.compactionPolicy.snapshot()).toMatchObject({ mode: "paused", reason: "compaction policy assessment failed" });
		expect(notify).toHaveBeenCalledWith("Observational memory paused: compaction policy assessment failed", "warning");
		expect(callbacks).toBeDefined();
	});

	it("keeps notices best-effort so a throwing UI cannot strand the owner", async () => {
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = { ...runtime.config, compactAfterTokens: 3, passive: false };
		let callbacks: any;
		const ctx = fakeCtx([dueBranch], {
			ui: { notify: vi.fn(() => { throw new Error("presentation failed"); }) },
			compact: vi.fn((value) => { callbacks = value; }),
		});
		runtime.memory = { ...createMemoryCoordinatorState(), generation: 5, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl", ctx: ctx as any, stopped: false };
		expect(() => maybeRequestProactiveCompaction(runtime, ctx as any)).not.toThrow();
		await vi.runAllTimersAsync();
		expect(ctx.compact).toHaveBeenCalledOnce();
		callbacks.onComplete();
		expect(runtime.compactInFlight).toBe(false);
		expect(runtime.lastSuccessfulProactiveCompaction).toEqual({ sessionId: "session-1", sourceFrontierId: "raw-1" });
	});

	describe("ratio mode", () => {
		it("scales the compaction threshold by model.contextWindow", async () => {
			// 3 tokens raw; ratio 0.5 of 4-token window = 2 -> threshold 2, so 3 >= 2 fires.
			const { handler } = captureHandler({
				compactAfterTokens: 81000,
				compactAfterTokensMode: "ratio",
				compactAfterTokensRatio: 0.5,
			});
			const ctx = fakeCtx([dueBranch], { model: { contextWindow: 4 } });

			handler(agentSettled(), ctx);
			await vi.runAllTimersAsync();

			expect(ctx.compact).toHaveBeenCalledTimes(1);
		});

		it("does not compact when raw tokens are below the scaled threshold", async () => {
			// 1 token raw (belowBranch); ratio 0.5 of 4 = 2 -> threshold 2, so 1 < 2 does not fire.
			const { handler } = captureHandler({
				compactAfterTokens: 81000,
				compactAfterTokensMode: "ratio",
				compactAfterTokensRatio: 0.5,
			});
			const ctx = fakeCtx([belowBranch], { model: { contextWindow: 4 } });

			handler(agentSettled(), ctx);
			await vi.runAllTimersAsync();

			expect(ctx.compact).not.toHaveBeenCalled();
		});

		it("uses the model context window in ratio mode", async () => {
			const { handler } = captureHandler({
				compactAfterTokens: 81000,
				compactAfterTokensMode: "ratio",
				compactAfterTokensRatio: 0.5,
			});
			const ctx = fakeCtx([dueBranch], {
				model: { contextWindow: 4 },
				getContextUsage: vi.fn(() => ({ tokens: 2, contextWindow: 10 })),
			});

			handler(agentSettled(), ctx);
			await vi.runAllTimersAsync();

			expect(ctx.compact).toHaveBeenCalledTimes(1);
		});

		it("falls back to calibrated value when model.contextWindow is unavailable", async () => {
			// ratio mode but no model -> falls back to compactAfterTokens=81000, so 3 tokens won't fire.
			const { handler } = captureHandler({
				compactAfterTokens: 81000,
				compactAfterTokensMode: "ratio",
				compactAfterTokensRatio: 0.5,
			});
			const ctx = fakeCtx([dueBranch], { model: undefined });

			handler(agentSettled(), ctx);
			await vi.runAllTimersAsync();

			expect(ctx.compact).not.toHaveBeenCalled();
		});

		it("falls back to calibrated value when contextWindow is zero", async () => {
			const { handler } = captureHandler({
				compactAfterTokens: 81000,
				compactAfterTokensMode: "ratio",
				compactAfterTokensRatio: 0.5,
			});
			const ctx = fakeCtx([dueBranch], { model: { contextWindow: 0 } });

			handler(agentSettled(), ctx);
			await vi.runAllTimersAsync();

			expect(ctx.compact).not.toHaveBeenCalled();
		});

		it("uses the same resolved threshold on deferred re-check", async () => {
			// threshold = 0.5 * 4 = 2; first branch has 3 (fires, deferred), isIdle=false defers,
			// second branch has 1 (< 2) -> skipped because another compaction reduced pressure.
			const { handler, runtime } = captureHandler({
				compactAfterTokens: 81000,
				compactAfterTokensMode: "ratio",
				compactAfterTokensRatio: 0.5,
			});
			const ctx = fakeCtx([dueBranch, belowBranch], {
				model: { contextWindow: 4 },
				isIdle: vi.fn(() => false),
			});

			handler(agentSettled(), ctx);
			await vi.runAllTimersAsync();

			expect(ctx.compact).not.toHaveBeenCalled();
			expect(runtime.compactInFlight).toBe(false);
		});
	});
});
