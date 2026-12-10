import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workers = vi.hoisted(() => ({
	observer: vi.fn(),
	reflector: vi.fn(),
	dropper: vi.fn(),
	real: {} as Record<string, (...args: any[]) => any>,
	agentDir: "",
}));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<any>();
	return { ...actual, getAgentDir: () => workers.agentDir };
});
vi.mock("../src/memory-work.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/memory-work.js")>();
	workers.real.observer = actual.runObservationBatch;
	workers.real.reflector = actual.runReflectionBatch;
	workers.real.dropper = actual.runDropperBatch;
	return { ...actual, runObservationBatch: workers.observer, runReflectionBatch: workers.reflector, runDropperBatch: workers.dropper };
});

import { createCoordinatorHarness, deferred, source } from "./fixtures/coordinator.js";
import { scriptedObserverStream } from "./fixtures/observer-source-validation-stream.js";
import { scriptedReflectorStream } from "./fixtures/reflector-source-validation-stream.js";
import { scriptedDropperStream } from "./fixtures/dropper-source-validation-stream.js";
import { hashId } from "../src/ids.js";
import { registerCompactionAdmission } from "../src/hooks/compaction-admission.js";
import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import {
	OM_OBSERVATION_COVERAGE,
	OM_OBSERVATIONS_DROPPED,
	OM_OBSERVATIONS_RECORDED,
	OM_REFLECTION_COVERAGE,
	OM_REFLECTIONS_RECORDED,
} from "../src/session-ledger/index.js";

const observation = { id: "aaaaaaaaaaaa", content: "fact", timestamp: "2026-09-17T00:00:00Z", relevance: "high" as const, sourceEntryIds: ["raw-1"], tokenCount: 2 };
const reflection = { id: "bbbbbbbbbbbb", content: "pattern", supportingObservationIds: [observation.id], tokenCount: 2 };

function useRealWorkers(h: ReturnType<typeof createCoordinatorHarness>, streamSimple: (...args: any[]) => any): void {
	workers.observer.mockImplementation(workers.real.observer);
	workers.reflector.mockImplementation(workers.real.reflector);
	workers.dropper.mockImplementation(workers.real.dropper);
	h.ctx.modelRegistry = { streamSimple };
	vi.spyOn(h.runtime, "resolveModel").mockResolvedValue({
		ok: true,
		model: { api: "controlled-test", provider: "controlled", id: "worker", contextWindow: 8_192 },
		apiKey: "test",
		usageModelSelection: {
			requestedModel: { selection: "session", provider: "controlled", id: "worker" },
			modelFallback: "none",
		},
	});
	h.runtime.config = { ...h.runtime.config, observerChunkMaxTokens: 1_000, agentMaxTurns: 8, observationsPoolTargetTokens: 10_000 };
}
function observationEntry(id = "obs-a") {
	return { type: "custom", id, customType: OM_OBSERVATIONS_RECORDED, data: { observations: [observation], coversUpToId: "raw-1" } };
}

let debugRoot: string | undefined;
let workerRoot: string | undefined;

afterEach(() => {
	if (debugRoot) rmSync(debugRoot, { recursive: true, force: true });
	if (workerRoot) rmSync(workerRoot, { recursive: true, force: true });
	debugRoot = undefined;
	workerRoot = undefined;
	workers.agentDir = "";
	vi.restoreAllMocks();
});

beforeEach(() => {
	workerRoot = mkdtempSync(join(tmpdir(), "om-usage-coordinator-"));
	workers.agentDir = workerRoot;
	workers.observer.mockReset();
	workers.reflector.mockReset();
	workers.dropper.mockReset();
	workers.observer.mockResolvedValue({ status: "idle" });
	workers.reflector.mockResolvedValue({ status: "idle" });
	workers.dropper.mockResolvedValue({ status: "complete", observationIds: [], coversUpToId: "raw-1" });
});

describe("two-lane memory coordinator", () => {
	it("wakes a prepared hook from an actual fenced observer append without a manual policy wake", async () => {
		const batch = deferred<any>(); workers.observer.mockReturnValueOnce(batch.promise); workers.reflector.mockResolvedValue({ status: "idle" });
		const h = createCoordinatorHarness([source("raw-1"), source("kept")]);
		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		const pi = { ...h.pi, on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]) };
		h.runtime.compactionPolicy.start({ generation: 0, sessionId: "session-a", sessionFile: "/tmp/session-a.jsonl" });
		registerCompactionAdmission(pi as any, h.runtime); registerCompactionHook(pi as any, h.runtime);
		const pending = handlers.get("session_before_compact")![0]({ preparation: { firstKeptEntryId: "kept", tokensBefore: 12 }, branchEntries: h.entries(), signal: new AbortController().signal }, h.ctx);
		await h.flushMicrotasks(); expect(workers.observer).toHaveBeenCalledOnce();
		batch.resolve({ status: "complete", observations: [observation], coversUpToId: "raw-1" }); await h.flushMicrotasks();
		await expect(pending).resolves.toMatchObject({ compaction: { firstKeptEntryId: "kept" } });
	});

	it("wakes a prepared hook into a code-owned pause on actual observer failure", async () => {
		const batch = deferred<any>(); workers.observer.mockReturnValueOnce(batch.promise);
		const h = createCoordinatorHarness([source("raw-1"), source("kept")]);
		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		const pi = { ...h.pi, on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]) };
		h.runtime.compactionPolicy.start({ generation: 0, sessionId: "session-a", sessionFile: "/tmp/session-a.jsonl" });
		registerCompactionAdmission(pi as any, h.runtime); registerCompactionHook(pi as any, h.runtime);
		const pending = handlers.get("session_before_compact")![0]({ preparation: { firstKeptEntryId: "kept", tokensBefore: 12 }, branchEntries: h.entries(), signal: new AbortController().signal }, h.ctx);
		await h.flushMicrotasks(); batch.resolve({ status: "failed", reason: "PRIVATE provider detail" }); await h.flushMicrotasks();
		expect(h.runtime.compactionPolicy.snapshot()).toMatchObject({ mode: "paused", reason: "observer cannot cover the prepared compaction boundary" });
		expect(h.runtime.compactionPolicy.snapshot().reason).not.toContain("PRIVATE");
		h.runtime.compactionPolicy.disable(); await pending;
	});

	it("drains multiple observer chunks and records a clean-empty tail", async () => {
		workers.observer
			.mockResolvedValueOnce({ status: "complete", observations: [observation], coversUpToId: "raw-1" })
			.mockResolvedValueOnce({ status: "complete", observations: [], coversUpToId: "raw-2" });
		workers.reflector.mockResolvedValue({ status: "complete", reflections: [], observationEntryId: "appended-3", coversUpToId: "raw-1" });
		const h = createCoordinatorHarness([source("raw-1"), source("raw-2")]);
		h.start(); await h.flushMicrotasks(); await h.flushMicrotasks();
		expect(h.appendEntry.mock.calls.map((call) => call[0])).toContain(OM_OBSERVATION_COVERAGE);
		expect(workers.observer).toHaveBeenCalledTimes(2);
	});

	it("covers a supported zero-token source tail on flush", async () => {
		workers.observer.mockResolvedValue({ status: "complete", observations: [], coversUpToId: "empty" });
		const h = createCoordinatorHarness([source("empty", "")]);
		h.start(); await h.flushMicrotasks();
		expect(h.appendEntry).toHaveBeenCalledWith(OM_OBSERVATION_COVERAGE, { version: 1, coversUpToId: "empty" });
	});

	it("flushes the reflection remainder after an activity-admitted observer, then restores batching", async () => {
		workers.observer.mockResolvedValueOnce({ status: "complete", observations: [observation], coversUpToId: "raw-1" });
		workers.reflector.mockResolvedValueOnce({ status: "complete", reflections: [], observationEntryId: "appended-2", coversUpToId: "raw-1" });
		const h = createCoordinatorHarness([source("raw-1", "x".repeat(800))]);
		h.runtime.config.observeAfterTokens = 100;
		h.runtime.config.reflectAfterTokens = 10_000;
		h.activity(); await h.flushMicrotasks(); await h.flushMicrotasks();
		expect(workers.reflector).toHaveBeenCalledOnce();
		expect(h.runtime.memory.flushRequested).toBe(false);
		h.appendSource(source("tiny", "x")); h.activity(); await h.flushMicrotasks();
		expect(workers.observer).toHaveBeenCalledOnce();
	});

	it("does not flush reflection after an activity chunk while source backlog remains", async () => {
		const second = deferred<any>();
		workers.observer
			.mockResolvedValueOnce({ status: "complete", observations: [observation], coversUpToId: "raw-1" })
			.mockReturnValueOnce(second.promise);
		workers.reflector.mockResolvedValue({ status: "complete", reflections: [], observationEntryId: "appended-3", coversUpToId: "raw-2" });
		const h = createCoordinatorHarness([source("raw-1", "x".repeat(800)), source("raw-2", "x".repeat(800))]);
		h.runtime.config.observeAfterTokens = 100;
		h.runtime.config.reflectAfterTokens = 10_000;
		h.activity(); await h.flushMicrotasks(); await h.flushMicrotasks();
		expect(workers.observer).toHaveBeenCalledTimes(2);
		expect(workers.reflector).not.toHaveBeenCalled();
		expect(h.runtime.memory.flushRequested).toBe(false);
		second.resolve({ status: "complete", observations: [], coversUpToId: "raw-2" });
		await h.flushMicrotasks(); await h.flushMicrotasks();
		expect(workers.reflector).toHaveBeenCalledOnce();
	});

	it("runs one observer and one reflector concurrently despite repeated wakes", async () => {
		const observer = deferred<any>(); const reflector = deferred<any>();
		workers.observer.mockReturnValue(observer.promise); workers.reflector.mockReturnValue(reflector.promise);
		const h = createCoordinatorHarness([source("raw-1"), observationEntry(), source("raw-2")]);
		h.start(); h.activity(); h.settled(); await h.flushMicrotasks();
		expect(workers.observer).toHaveBeenCalledOnce();
		expect(workers.reflector).toHaveBeenCalledOnce();
		observer.resolve({ status: "idle" }); reflector.resolve({ status: "idle" }); await h.flushMicrotasks(); h.stop();
	});

	it("keeps a reflection marker and drops scoped to its captured snapshot while observer advances", async () => {
		const observer = deferred<any>(); const reflector = deferred<any>();
		workers.observer.mockReturnValue(observer.promise); workers.reflector.mockReturnValue(reflector.promise);
		workers.dropper.mockResolvedValue({ status: "complete", observationIds: [observation.id, "cccccccccccc"], coversUpToId: "raw-1" });
		const h = createCoordinatorHarness([source("raw-1"), observationEntry(), source("raw-2")]);
		h.start(); await h.flushMicrotasks();
		observer.resolve({ status: "complete", observations: [{ ...observation, id: "cccccccccccc", sourceEntryIds: ["raw-2"] }], coversUpToId: "raw-2" });
		await h.flushMicrotasks();
		reflector.resolve({ status: "complete", reflections: [reflection], observationEntryId: "obs-a", coversUpToId: "raw-1" });
		await h.flushMicrotasks();
		const reflectionCall = h.appendEntry.mock.calls.find((call) => call[0] === OM_REFLECTIONS_RECORDED)!;
		expect(reflectionCall[1]).toMatchObject({ observationEntryId: "obs-a", coversUpToId: "raw-1" });
		const dropCall = h.appendEntry.mock.calls.find((call) => call[0] === OM_OBSERVATIONS_DROPPED)!;
		expect(dropCall[1]).toMatchObject({ observationIds: [observation.id] });
		h.stop(); await h.flushMicrotasks();
	});

	it("records duplicate-only reflection examination without launching a model-owned result twice", async () => {
		workers.reflector.mockResolvedValue({ status: "complete", reflections: [], observationEntryId: "obs-a", coversUpToId: "raw-1" });
		const h = createCoordinatorHarness([source("raw-1"), observationEntry()]);
		h.start(); await h.flushMicrotasks(); await h.flushMicrotasks();
		expect(h.appendEntry).toHaveBeenCalledWith(OM_REFLECTION_COVERAGE, { version: 1, observationEntryId: "obs-a", coversUpToId: "raw-1" });
		expect(workers.reflector).toHaveBeenCalledOnce();
	});

	it("preserves whether a blocked maintenance failure came from reflector or dropper", async () => {
		workers.reflector.mockResolvedValueOnce({ status: "failed", reason: "model unavailable" });
		const reflectorHarness = createCoordinatorHarness([source("raw-1"), observationEntry()]);
		reflectorHarness.start(); await reflectorHarness.flushMicrotasks();
		expect(reflectorHarness.runtime.memory.maintenance.phase).toBe("blocked");
		expect(reflectorHarness.runtime.memory.maintenance.lastErrorPhase).toBe("reflector");

		workers.reflector.mockResolvedValueOnce({ status: "complete", reflections: [reflection], observationEntryId: "obs-a", coversUpToId: "raw-1" });
		workers.dropper.mockResolvedValueOnce({ status: "failed", reason: "model unavailable" });
		const dropperHarness = createCoordinatorHarness([source("raw-1"), observationEntry()]);
		dropperHarness.start(); await dropperHarness.flushMicrotasks();
		expect(dropperHarness.runtime.memory.maintenance.phase).toBe("blocked");
		expect(dropperHarness.runtime.memory.maintenance.lastErrorPhase).toBe("dropper");
	});

	it("warns once for an owned terminal failure even when the status widget and routine notices are hidden", async () => {
		workers.observer.mockRejectedValueOnce(new Error("provider exploded"));
		const h = createCoordinatorHarness([source("raw-1")]);
		h.ctx.hasUI = true;
		h.runtime.statusBarVisible = false;
		h.runtime.config.showWorkerNotifications = false;
		h.start(); await h.flushMicrotasks();
		expect(h.ctx.ui.notify).toHaveBeenCalledTimes(1);
		expect(h.ctx.ui.notify).toHaveBeenCalledWith("Observational memory: observer failed: provider exploded", "warning");
		expect(h.runtime.memory.observer.phase).toBe("blocked");
	});

	it("does not warn for stale or cancelled workers and notification errors preserve the blocked lane", async () => {
		const stale = deferred<any>();
		workers.observer.mockReturnValueOnce(stale.promise);
		const h = createCoordinatorHarness([source("raw-1")]);
		h.ctx.hasUI = true;
		h.start(); await h.flushMicrotasks();
		h.stop();
		stale.resolve({ status: "failed", reason: "obsolete failure" }); await h.flushMicrotasks();
		expect(h.ctx.ui.notify).not.toHaveBeenCalled();

		workers.observer.mockResolvedValueOnce({ status: "cancelled", reason: "shutdown" });
		const cancelled = createCoordinatorHarness([source("raw-1")]);
		cancelled.ctx.hasUI = true;
		cancelled.start(); await cancelled.flushMicrotasks();
		expect(cancelled.ctx.ui.notify).not.toHaveBeenCalled();

		workers.observer.mockResolvedValueOnce({ status: "failed", reason: "ordinary failure" });
		const throwing = createCoordinatorHarness([source("raw-1")]);
		throwing.ctx.hasUI = true;
		throwing.ctx.ui.notify.mockImplementation(() => { throw new Error("notify failed"); });
		throwing.start(); await throwing.flushMicrotasks();
		expect(throwing.runtime.memory.observer.phase).toBe("blocked");
		expect(throwing.runtime.memory.observer.retryNotBefore).toBeGreaterThan(Date.now());
	});

	it("retains a real worker usage row when its completed response is rejected as stale", async () => {
		let emitTerminal!: () => void;
		const streamSimple = (model: any) => {
			const stream = createAssistantMessageEventStream();
			emitTerminal = () => {
				const message: any = {
					role: "assistant", content: [{ type: "text", text: "complete" }], api: model.api, provider: model.provider, model: model.id,
					stopReason: "stop", timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			};
			return stream;
		};
		const h = createCoordinatorHarness([source("raw-1")]);
		useRealWorkers(h, streamSimple);
		h.start(); await h.flushMicrotasks();
		emitTerminal();
		h.stop();
		await h.runtime.memory.observer.task; await h.flushMicrotasks();
		const usageDir = join(workers.agentDir, "observational-memory", "usage");
		expect(readdirSync(usageDir)).toHaveLength(1);
		expect(h.appendEntry).not.toHaveBeenCalled();
	});

	it("fences a stale real resolver failure without notifying or mutating dedup state", async () => {
		const resolution = deferred<any>();
		const h = createCoordinatorHarness([source("raw-1")]);
		h.ctx.hasUI = true;
		workers.observer.mockImplementation(workers.real.observer);
		vi.spyOn(h.runtime, "resolveModel").mockReturnValue(resolution.promise);
		h.start(); await h.flushMicrotasks();
		h.stop();
		resolution.resolve({ ok: false, reason: "old model unavailable" });
		await h.flushMicrotasks();
		expect(h.ctx.ui.notify).not.toHaveBeenCalled();
		expect(h.runtime.resolveFailureNotified).toBe(false);
	});

	it("warns for a real unsupported source and keeps routine notification failures best-effort", async () => {
		const unsupported = createCoordinatorHarness([source("raw-1", "x".repeat(20_000))]);
		unsupported.ctx.hasUI = true;
		workers.observer.mockImplementation(workers.real.observer);
		vi.spyOn(unsupported.runtime, "resolveModel").mockResolvedValue({
			ok: true,
			model: { contextWindow: 8_192 },
			apiKey: "test",
			usageModelSelection: {
				requestedModel: { selection: "session", provider: "controlled", id: "worker" },
				modelFallback: "none",
			},
		});
		unsupported.runtime.config.observerChunkMaxTokens = 1;
		unsupported.start(); await unsupported.flushMicrotasks();
		await unsupported.runtime.memory.observer.task;
		expect(unsupported.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("exceeds the observer chunk budget"), "warning");

		const stream = scriptedObserverStream([
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Still records.", relevance: "high", sourceEntryIds: ["raw-1"] }] } },
			{ stopReason: "stop" },
		]);
		const routine = createCoordinatorHarness([source("raw-1")]);
		routine.ctx.hasUI = true;
		routine.ctx.ui.notify.mockImplementation(() => { throw new Error("routine UI failed"); });
		routine.runtime.config.showWorkerNotifications = true;
		useRealWorkers(routine, stream.streamSimple);
		workers.reflector.mockResolvedValue({ status: "idle" });
		routine.start(); await routine.flushMicrotasks();
		await routine.runtime.memory.observer.task; await routine.flushMicrotasks();
		expect(routine.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, expect.anything());
	});

	it("deduplicates current model-unavailable failures and resets after current owned recovery", async () => {
		workers.observer.mockResolvedValueOnce({ status: "failed", reason: "model unavailable", failureKind: "model-unavailable" });
		const h = createCoordinatorHarness([source("raw-1")]); h.ctx.hasUI = true;
		h.start(); await h.flushMicrotasks();
		expect(h.ctx.ui.notify).toHaveBeenCalledTimes(1);
		expect(h.runtime.resolveFailureNotified).toBe(true);
		h.runtime.memory.observer.retryNotBefore = 0;
		workers.observer.mockResolvedValueOnce({ status: "failed", reason: "still unavailable", failureKind: "model-unavailable" });
		h.activity(); await h.flushMicrotasks();
		expect(h.ctx.ui.notify).toHaveBeenCalledTimes(1);
		h.runtime.memory.observer.retryNotBefore = 0;
		workers.observer.mockResolvedValueOnce({ status: "idle" });
		h.activity(); await h.flushMicrotasks();
		expect(h.runtime.resolveFailureNotified).toBe(false);
	});

	it("bounds and sanitizes provider exceptions at the owned failure boundary", async () => {
		workers.observer.mockRejectedValueOnce(new Error(`bad\u0000provider ${"x".repeat(2_000)}`));
		const h = createCoordinatorHarness([source("raw-1")]); h.ctx.hasUI = true;
		h.start(); await h.flushMicrotasks();
		expect(h.runtime.memory.observer.lastError?.length).toBeLessThanOrEqual(512);
		expect(h.runtime.memory.observer.lastError).not.toContain("\u0000");
		expect(h.ctx.ui.notify.mock.calls[0][0].length).toBeLessThan(560);
	});

	it("requires a later external wake after cooldown to rearm a failed lane", async () => {
		vi.useFakeTimers(); vi.setSystemTime(1_000);
		workers.observer.mockResolvedValueOnce({ status: "failed", reason: "down" }).mockResolvedValue({ status: "idle" });
		const h = createCoordinatorHarness([source("raw-1")]);
		h.start(); await h.flushMicrotasks();
		vi.setSystemTime(62_000); await h.flushMicrotasks();
		expect(workers.observer).toHaveBeenCalledOnce();
		h.activity(); await h.flushMicrotasks();
		expect(workers.observer).toHaveBeenCalledTimes(2);
		vi.useRealTimers();
	});

	it("fences late completion from a stopped old session", async () => {
		const old = deferred<any>(); workers.observer.mockReturnValue(old.promise);
		const h = createCoordinatorHarness([source("raw-1")]); h.start(); await h.flushMicrotasks();
		h.stop(); h.switchSession("session-b"); h.start(); await h.flushMicrotasks();
		old.resolve({ status: "complete", observations: [observation], coversUpToId: "raw-1" }); await h.flushMicrotasks();
		expect(h.appendEntry).not.toHaveBeenCalled();
	});

	it("fences an old captured context against the latest same-identity replacement branch", async () => {
		const pending = deferred<any>(); workers.observer.mockReturnValue(pending.promise);
		const h = createCoordinatorHarness([source("raw-1")]); h.start(); await h.flushMicrotasks();
		const replacement = [source("replacement")];
		const current = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getBranch: () => replacement } };
		const { wakeMemoryCoordinator } = await import("../src/coordinator.js");
		wakeMemoryCoordinator(h.pi, h.runtime, current, "activity"); await h.flushMicrotasks();
		pending.resolve({ status: "complete", observations: [observation], coversUpToId: "raw-1" }); await h.flushMicrotasks();
		expect(h.appendEntry).not.toHaveBeenCalled();
	});

	it("fences replacement and truncated prefixes", async () => {
		const pending = deferred<any>(); workers.observer.mockReturnValue(pending.promise);
		const h = createCoordinatorHarness([source("raw-1")]); h.start(); await h.flushMicrotasks();
		h.switchSession("session-b");
		pending.resolve({ status: "complete", observations: [observation], coversUpToId: "raw-1" }); await h.flushMicrotasks();
		expect(h.appendEntry).not.toHaveBeenCalled();
	});

	it("does not let stale dropper completion mutate a restarted generation", async () => {
		const drop = deferred<any>();
		const dropperStarted = deferred<void>();
		workers.reflector.mockResolvedValue({ status: "complete", reflections: [reflection], observationEntryId: "obs-a", coversUpToId: "raw-1" });
		workers.dropper.mockImplementation(() => { dropperStarted.resolve(); return drop.promise; });
		const h = createCoordinatorHarness([source("raw-1"), observationEntry()]); h.start(); await h.flushMicrotasks();
		await dropperStarted.promise;
		const before = h.appendEntry.mock.calls.length;
		h.stop(); h.switchSession("session-b"); h.start();
		drop.resolve({ status: "complete", observationIds: [observation.id], coversUpToId: "raw-1" }); await h.flushMicrotasks();
		expect(h.appendEntry.mock.calls).toHaveLength(before);
		expect(h.runtime.memory.sessionId).toBe("session-b");
	});

	it("does not let an old queued pump clear or mutate a restarted generation", async () => {
		const h = createCoordinatorHarness([source("raw-1")]);
		h.start(); h.stop(); h.switchSession("session-b"); h.appendSource(source("raw-b")); h.start();
		await h.flushMicrotasks();
		expect(workers.observer).toHaveBeenCalledOnce();
		expect(h.runtime.memory.sessionId).toBe("session-b");
	});

	it("keeps functional progress independent of missing or throwing presentation", async () => {
		workers.observer.mockResolvedValueOnce({ status: "complete", observations: [], coversUpToId: "raw-1" });
		const h = createCoordinatorHarness([source("raw-1")]); h.runtime.onMemoryStateChange = () => { throw new Error("hidden"); };
		h.start(); await h.flushMicrotasks();
		expect(h.progress).toHaveBeenCalledOnce();
		expect(h.appendEntry).toHaveBeenCalledWith(OM_OBSERVATION_COVERAGE, { version: 1, coversUpToId: "raw-1" });
	});

	it("runs the real observer and reflector agent loops through typo correction before coordinator appends", async () => {
		const observerStream = scriptedObserverStream([
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["raw-x"] } },
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["raw-1"] } },
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Coordinator observation.", relevance: "high", sourceEntryIds: ["raw-1"] }] } },
			{ stopReason: "stop" },
		]);
		const realObservationId = hashId("Coordinator observation.");
		const reflectorStream = scriptedReflectorStream([
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: ["ffffffffffff"] } },
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: [realObservationId] } },
			{ toolName: "record_reflections", arguments: { reflections: [{ content: "Coordinator reflection.", supportingObservationIds: [realObservationId] }] } },
			{ stopReason: "stop" },
		]);
		const route = (...args: any[]) => args[1].tools.some((tool: any) => tool.name === "record_observations")
			? observerStream.streamSimple(...args) : reflectorStream.streamSimple(...args);
		const h = createCoordinatorHarness([source("raw-1", "Coordinator source")]);
		useRealWorkers(h, route); h.start(); await h.flushMicrotasks();
		await h.runtime.memory.observer.task; await h.flushMicrotasks();
		await h.runtime.memory.maintenance.task; await h.flushMicrotasks();
		expect(h.appendEntry.mock.calls.filter((call) => call[0] === OM_OBSERVATIONS_RECORDED)).toHaveLength(1);
		expect(h.appendEntry.mock.calls.filter((call) => call[0] === OM_REFLECTIONS_RECORDED)).toHaveLength(1);
	});

	it("publishes no observer content or coverage after schema-invalid recorder feedback across all three real-loop attempts", async () => {
		const sentinel = `OBSERVER_COORDINATOR_SENTINEL${"x".repeat(4_000)}`;
		const attempt = () => [
			{ toolName: "record_observations" as const, arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Accepted then fenced.", relevance: "high", sourceEntryIds: ["raw-1"] }] } },
			{ toolName: "record_observations" as const, arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "", relevance: "high", sourceEntryIds: ["raw-1"] }], extra: sentinel } },
			{ stopReason: "stop" as const },
		];
		const controlled = scriptedObserverStream([...attempt(), ...attempt(), ...attempt()]);
		const h = createCoordinatorHarness([source("raw-1", "Schema failure source")]);
		const baseline = structuredClone(h.entries());
		useRealWorkers(h, controlled.streamSimple);
		h.start(); await h.flushMicrotasks();
		await h.runtime.memory.observer.task; await h.flushMicrotasks();

		expect(controlled.calls()).toBe(9);
		expect(h.entries()).toEqual(baseline);
		expect(h.appendEntry.mock.calls.filter((call) => call[0] === OM_OBSERVATIONS_RECORDED || call[0] === OM_OBSERVATION_COVERAGE)).toHaveLength(0);
		expect(h.runtime.memory.observer.phase).toBe("blocked");
		const failedFeedback = controlled.toolFeedback.filter((item) => item.toolName === "record_observations" && item.isError);
		expect(failedFeedback).toHaveLength(3);
		for (const feedback of failedFeedback) {
			expect(feedback.text.length).toBeLessThan(500);
			expect(feedback.text).not.toContain("Received arguments");
			expect(feedback.text).not.toContain(sentinel);
		}
		h.stop();
	});

	it("publishes no reflection content or coverage after a real-loop schema-invalid recorder result", async () => {
		const sentinel = `REFLECTOR_COORDINATOR_SENTINEL${"x".repeat(4_000)}`;
		const controlled = scriptedReflectorStream([
			{ toolName: "record_reflections", arguments: { reflections: [{ content: "Accepted then fenced reflection.", supportingObservationIds: [observation.id] }] } },
			{ toolName: "record_reflections", arguments: { reflections: [{ content: "", supportingObservationIds: [observation.id] }], extra: sentinel } },
			{ stopReason: "stop" },
		]);
		const h = createCoordinatorHarness([source("raw-1"), observationEntry()]);
		const baseline = structuredClone(h.entries());
		useRealWorkers(h, controlled.streamSimple);
		h.start(); await h.flushMicrotasks();
		await h.runtime.memory.maintenance.task; await h.flushMicrotasks();

		expect(h.entries()).toEqual(baseline);
		expect(h.appendEntry.mock.calls.filter((call) => call[0] === OM_REFLECTIONS_RECORDED || call[0] === OM_REFLECTION_COVERAGE)).toHaveLength(0);
		expect(h.runtime.memory.maintenance.phase).toBe("blocked");
		expect(h.runtime.memory.maintenance.lastErrorPhase).toBe("reflector");
		const feedback = controlled.toolFeedback.find((item) => item.toolName === "record_reflections" && item.isError);
		expect(feedback?.text.length).toBeLessThan(500);
		expect(feedback?.text).not.toContain("Received arguments");
		expect(feedback?.text).not.toContain(sentinel);
		h.stop();
	});

	it.each([
		{ name: "successful control", failDropper: false },
		{ name: "later schema failure", failDropper: true },
	])("routes reflection and dropper through real loops: $name", async ({ failDropper }) => {
		const reflectedContent = `Durable reflection ${failDropper ? "failure" : "control"}.`;
		const reflector = scriptedReflectorStream([
			{ toolName: "record_reflections", arguments: { reflections: [{ content: reflectedContent, supportingObservationIds: [observation.id] }] } },
			{ stopReason: "stop" },
		]);
		const dropper = scriptedDropperStream([
			{ toolName: "drop_observations", arguments: { ids: [observation.id] } },
			...(failDropper ? [{ toolName: "drop_observations" as const, arguments: { ids: [] } }] : []),
			{ stopReason: "stop" },
		]);
		const route = (...args: any[]) => {
			const tools = args[1].tools.map((tool: any) => tool.name);
			if (tools.includes("record_reflections")) return reflector.streamSimple(...args);
			if (tools.includes("drop_observations")) return dropper.streamSimple(...args);
			throw new Error(`unexpected worker route: ${tools.join(",")}`);
		};
		const h = createCoordinatorHarness([source("raw-1"), observationEntry()]);
		const baseline = structuredClone(h.entries());
		useRealWorkers(h, route);
		h.runtime.config.observationsPoolTargetTokens = 1;
		h.start(); await h.flushMicrotasks();
		await h.runtime.memory.maintenance.task; await h.flushMicrotasks();

		const reflectionEntries = h.appendEntry.mock.calls.filter((call) => call[0] === OM_REFLECTIONS_RECORDED);
		const dropEntries = h.appendEntry.mock.calls.filter((call) => call[0] === OM_OBSERVATIONS_DROPPED);
		expect(reflectionEntries).toHaveLength(1);
		const usageDirectory = join(workers.agentDir, "observational-memory", "usage");
		const usageRows = readdirSync(usageDirectory).flatMap((file) => readFileSync(join(usageDirectory, file), "utf8").trimEnd().split("\n").map(JSON.parse));
		expect(usageRows.filter((row) => row.workerRole === "reflector")).toHaveLength(2);
		expect(usageRows.filter((row) => row.workerRole === "dropper")).toHaveLength(failDropper ? 3 : 2);
		expect(new Set(usageRows.map((row) => row.runId)).size).toBe(2);
		expect(h.entries().slice(0, baseline.length)).toEqual(baseline);
		if (failDropper) {
			expect(dropper.calls()).toBe(3);
			expect(dropEntries).toHaveLength(0);
			expect(h.runtime.memory.maintenance.phase).toBe("blocked");
			expect(h.runtime.memory.maintenance.lastErrorPhase).toBe("dropper");
		} else {
			expect(dropper.calls()).toBe(2);
			expect(dropEntries).toHaveLength(1);
			expect(dropEntries[0][1]).toMatchObject({ observationIds: [observation.id] });
		}
		h.stop();
	});

	it("does not publish a real reflector's earlier record followed by pending validation", async () => {
		const controlled = scriptedReflectorStream([
			{ toolName: "record_reflections", arguments: { reflections: [{ content: "Partial reflection.", supportingObservationIds: [observation.id] }] } },
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: [observation.id] } },
			{ stopReason: "stop" },
		]);
		const h = createCoordinatorHarness([source("raw-1"), observationEntry()]); useRealWorkers(h, controlled.streamSimple); h.start(); await h.flushMicrotasks();
		await h.runtime.memory.maintenance.task; await h.flushMicrotasks();
		expect(h.appendEntry).not.toHaveBeenCalled();
		expect(h.runtime.memory.maintenance.phase).toBe("blocked");
	});

	it("does not publish real-loop validation-only observer work across all three attempts", async () => {
		const controlled = scriptedObserverStream(Array.from({ length: 3 }).flatMap(() => [
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Partial.", relevance: "high", sourceEntryIds: ["raw-1"] }] } },
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["raw-1"] } },
			{ stopReason: "stop" },
		]) as any);
		const h = createCoordinatorHarness([source("raw-1")]); useRealWorkers(h, controlled.streamSimple); h.start(); await h.flushMicrotasks();
		await h.runtime.memory.observer.task; await h.flushMicrotasks();
		expect(workers.observer).toHaveBeenCalledOnce();
		expect(h.appendEntry).not.toHaveBeenCalled();
		expect(h.runtime.memory.observer.phase).toBe("blocked");
	});

	it.each([true, false])("uses real batch debug context for both lanes (enabled=%s)", async (enabled) => {
		debugRoot = `${tmpdir()}/om-coordinator-debug-${process.pid}-${Math.random().toString(16).slice(2)}`;
		workers.agentDir = join(debugRoot, "agent"); mkdirSync(workers.agentDir, { recursive: true });
		const observerStream = scriptedObserverStream([{ stopReason: "stop" }]);
		const reflectorStream = scriptedReflectorStream([{ stopReason: "stop" }]);
		const route = (...args: any[]) => args[1].tools.some((tool: any) => tool.name === "record_observations")
			? observerStream.streamSimple(...args) : reflectorStream.streamSimple(...args);
		const h = createCoordinatorHarness([source("raw-1"), observationEntry(), source("raw-2")]);
		useRealWorkers(h, route); h.runtime.config.debugLog = enabled; h.start(); await h.flushMicrotasks();
		await Promise.allSettled([h.runtime.memory.observer.task!, h.runtime.memory.maintenance.task!]); await h.flushMicrotasks();
		const path = join(workers.agentDir, "observational-memory", "debug", "session-a.ndjson");
		if (!enabled) expect(existsSync(path)).toBe(false);
		else {
			const rows = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			expect(rows.map((row) => `${row.runId}:${row.sessionId}`)).toContainEqual(expect.stringMatching(/^observer-.*:session-a$/));
			expect(rows.map((row) => `${row.runId}:${row.sessionId}`)).toContainEqual(expect.stringMatching(/^reflector-.*:session-a$/));
		}
	});

	it("does no work in passive mode and isolates runtime instances", async () => {
		const first = createCoordinatorHarness([source("raw-1")]); const second = createCoordinatorHarness([source("raw-2")]);
		first.runtime.config.passive = true; first.start(); second.start(); await first.flushMicrotasks(); await second.flushMicrotasks();
		expect(first.runtime.memory.stopped).toBe(true);
		expect(workers.observer).toHaveBeenCalledTimes(1);
	});
});
