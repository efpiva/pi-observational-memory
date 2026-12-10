import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const usageStorage = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...await importOriginal<any>(),
	getAgentDir: () => usageStorage.agentDir,
}));

const observerCallThrough = vi.hoisted(() => ({ calls: vi.fn() }));
vi.mock("../src/agents/observer/agent.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/agents/observer/agent.js")>();
	return {
		...actual,
		runObserverWithOutcome: (args: Parameters<typeof actual.runObserverWithOutcome>[0]) => {
			observerCallThrough.calls(args);
			return actual.runObserverWithOutcome(args);
		},
	};
});

import {
	OBSERVER_MAX_RECORDING_ATTEMPTS,
	runDropperBatch,
	runObservationBatch,
	runReflectionBatch,
} from "../src/memory-work.js";
import { Runtime } from "../src/runtime.js";
import { buildObservationsRecordedData, buildReflectionCoverageData, OM_OBSERVATIONS_RECORDED, type Entry } from "../src/session-ledger/index.js";
import { hashId } from "../src/ids.js";
import { scriptedObserverStream } from "./fixtures/observer-source-validation-stream.js";
import { scriptedReflectorStream } from "./fixtures/reflector-source-validation-stream.js";
import { observation, textCustomMessage } from "./fixtures/session.js";

let testAgentDir: string;
beforeEach(() => {
	testAgentDir = mkdtempSync(join(tmpdir(), "om-usage-memory-work-"));
	usageStorage.agentDir = testAgentDir;
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(testAgentDir, { recursive: true, force: true });
	usageStorage.agentDir = "";
});

function usageRows(): any[] {
	const usageDir = join(testAgentDir, "observational-memory", "usage");
	if (!existsSync(usageDir)) return [];
	return readdirSync(usageDir).flatMap((file) => readFileSync(join(usageDir, file), "utf8").trimEnd().split("\n").filter(Boolean).map(JSON.parse));
}

function context(entries: Entry[], streamSimple: unknown, notifications = true) {
	const ui = { notify: vi.fn() };
	return {
		cwd: "/tmp/project",
		hasUI: true,
		ui,
		model: undefined,
		modelRegistry: { streamSimple },
		sessionManager: {
			getBranch: () => entries,
			getSessionId: () => "session-1",
			getSessionFile: () => "/tmp/session-1.jsonl",
		},
		isIdle: () => true,
		compact: vi.fn(),
		notifications,
	} as any;
}

function runtimeWithModel() {
	const runtime = new Runtime();
	runtime.configLoaded = true;
	runtime.config = { ...runtime.config, observerChunkMaxTokens: 1_000, agentMaxTurns: 8, showWorkerNotifications: true };
	vi.spyOn(runtime, "resolveModel").mockResolvedValue({
		ok: true,
		model: { api: "controlled-test", provider: "controlled", id: "worker", contextWindow: 8_192 },
		apiKey: "test",
		usageModelSelection: {
			requestedModel: { selection: "session", provider: "controlled", id: "worker" },
			modelFallback: "none",
		},
	});
	return runtime;
}

function oneToolStream(toolName: string, toolArguments: unknown, captured: any[]) {
	let call = 0;
	return (model: any, agentContext: any, options: any) => {
		captured.push({ model, tools: agentContext.tools.map((tool: any) => tool.name), options });
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const output: any = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "pending", timestamp: Date.now() };
			stream.push({ type: "start", partial: output } as any);
			if (call++ === 0) {
				const toolCall = { type: "toolCall", id: "tool-1", name: toolName, arguments: toolArguments };
				output.content.push(toolCall);
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: output } as any);
				stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(toolArguments), partial: output } as any);
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output } as any);
				output.stopReason = "toolUse";
			} else {
				output.stopReason = "stop";
				output.content.push({ type: "text", text: "done" });
			}
			stream.push({ type: "done", reason: output.stopReason, message: output } as any);
			stream.end();
		});
		return stream;
	};
}

function source(id = "1782029e", text = "User approved bounded worker extraction."): Entry {
	return textCustomMessage(id, text) as Entry;
}

function observationRecordEntry(sourceEntry: Entry, obs = observation("aaaaaaaaaaaa")): Entry {
	const data = buildObservationsRecordedData([obs], sourceEntry.id)!;
	return {
		type: "custom", id: "observation-batch", parentId: sourceEntry.id, timestamp: "2026-09-17T08:01:00.000Z",
		customType: OM_OBSERVATIONS_RECORDED, data,
	} as Entry;
}

describe("one-batch memory workers", () => {
	it("runs one strict observer chunk through typo correction without session writes", async () => {
		const controlled = scriptedObserverStream([
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["1782029b"] } },
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["1782029e"] } },
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Worker extraction approved.", relevance: "high", sourceEntryIds: ["1782029e"] }] } },
			{ stopReason: "stop" },
		]);
		const entries = [source()];
		const before = structuredClone(entries);
		const ctx = context(entries, controlled.streamSimple);
		const result = await runObservationBatch(runtimeWithModel(), ctx, entries, new AbortController().signal);

		expect(result).toMatchObject({ status: "complete", coversUpToId: "1782029e", attempts: 1, contractRetries: 0 });
		if (result.status !== "complete") throw new Error("expected complete");
		expect(result.observations).toMatchObject([{ sourceEntryIds: ["1782029e"] }]);
		expect(controlled.toolFeedback[0]?.text).toContain("1782029b");
		expect(controlled.toolFeedback[1]?.details).toMatchObject({ valid: true });
		expect(entries).toEqual(before);
		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("retries the exact same observer chunk only for recording-contract failure", async () => {
		observerCallThrough.calls.mockClear();
		const controlled = scriptedObserverStream([
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "bad", relevance: "high", sourceEntryIds: ["invented"] }] } },
			{ stopReason: "stop" },
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "good", relevance: "high", sourceEntryIds: ["1782029e"] }] } },
			{ stopReason: "stop" },
		]);
		const entries = [source()];
		const result = await runObservationBatch(runtimeWithModel(), context(entries, controlled.streamSimple), entries, new AbortController().signal);
		expect(result).toMatchObject({ status: "complete", attempts: 2, contractRetries: 1, observations: [{ content: "good" }] });
		const rows = usageRows();
		expect(rows).toHaveLength(4);
		expect(rows.map((row) => [row.attemptOrdinal, row.requestOrdinal])).toEqual([[1, 1], [1, 2], [2, 1], [2, 2]]);
		expect(new Set(rows.map((row) => row.runId)).size).toBe(1);
		expect(new Set(rows.map((row) => row.recordId)).size).toBe(4);
		expect(rows.map((row) => row.stopReason)).toEqual(["toolUse", "stop", "toolUse", "stop"]);
		expect(rows.every((row) => row.sessionId === "session-1")).toBe(true);
		expect(rows.every((row) => row.branchAnchorId === entries.at(-1)!.id)).toBe(true);
		expect(OBSERVER_MAX_RECORDING_ATTEMPTS).toBe(3);
		expect(controlled.calls()).toBe(4);
		expect(observerCallThrough.calls).toHaveBeenCalledTimes(2);
		const [first, retry] = observerCallThrough.calls.mock.calls.map(([args]) => args);
		expect(retry.chunk).toBe(first.chunk);
		expect(retry.allowedSourceEntryIds).toEqual(first.allowedSourceEntryIds);
	});

	it("keeps retry usage allowance aligned with the initially dispatched worker options", async () => {
		observerCallThrough.calls.mockClear();
		const runtime = runtimeWithModel();
		runtime.config.agentMaxTokens = 4_000;
		(runtime.resolveModel as any).mockResolvedValue({
			ok: true,
			model: { api: "controlled-test", provider: "controlled", id: "worker", contextWindow: 8_192, maxTokens: 1_000 },
			apiKey: "test",
			usageModelSelection: { requestedModel: { selection: "session", provider: "controlled", id: "worker" }, modelFallback: "none" },
		});
		observerCallThrough.calls.mockImplementationOnce(() => { runtime.config.agentMaxTokens = 9_000; });
		const controlled = scriptedObserverStream([
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "bad", relevance: "high", sourceEntryIds: ["invented"] }] } },
			{ stopReason: "stop" },
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "good", relevance: "high", sourceEntryIds: ["1782029e"] }] } },
			{ stopReason: "stop" },
		]);
		const entries = [source()];
		await expect(runObservationBatch(runtime, context(entries, controlled.streamSimple), entries, new AbortController().signal))
			.resolves.toMatchObject({ status: "complete", attempts: 2 });
		const rows = usageRows();
		expect(rows.map((row) => row.requestedOutputTokens)).toEqual([4_000, 4_000, 4_000, 4_000]);
		expect(rows.map((row) => row.clampedOutputTokens)).toEqual([1_000, 1_000, 1_000, 1_000]);
	});

	it("recovers from malformed observer validation with bounded sentinel-free feedback", async () => {
		const sentinel = `RAW_SENTINEL${"x".repeat(4_000)}`;
		const controlled = scriptedObserverStream([
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: [], extra: sentinel } },
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["1782029e"] } },
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Recovered observer record.", relevance: "high", sourceEntryIds: ["1782029e"] }] } },
			{ stopReason: "stop" },
		]);
		const result = await runObservationBatch(runtimeWithModel(), context([source()], controlled.streamSimple), [source()], new AbortController().signal);
		expect(result).toMatchObject({ status: "complete", attempts: 1, observations: [{ content: "Recovered observer record." }] });
		expect(controlled.toolFeedback[0]?.text.length).toBeLessThan(500);
		expect(controlled.toolFeedback[0]?.text).not.toContain("RAW_SENTINEL");
		expect(JSON.stringify(controlled.toolFeedback[0]?.details)).not.toContain("RAW_SENTINEL");
	});

	it("allows recorder citation B after valid preflight A when both are current-chunk IDs", async () => {
		const entries = [source("1782029e", "First."), source("1782029f", "Second.")];
		const controlled = scriptedObserverStream([
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["1782029e"] } },
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Second source remains authorized.", relevance: "high", sourceEntryIds: ["1782029f"] }] } },
			{ stopReason: "stop" },
		]);
		const result = await runObservationBatch(runtimeWithModel(), context(entries, controlled.streamSimple), entries, new AbortController().signal);
		expect(result).toMatchObject({ status: "complete", observations: [{ sourceEntryIds: ["1782029f"] }] });
	});

	it("rejects an earlier observer record followed by unrecorded successful validation", async () => {
		const attempt = [
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "Partial observer record.", relevance: "high", sourceEntryIds: ["1782029e"] }] } },
			{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["1782029f"] } },
			{ stopReason: "stop" },
		] as const;
		const controlled = scriptedObserverStream(Array.from({ length: 3 }).flatMap(() => attempt) as any);
		const entries = [source("1782029e", "First."), source("1782029f", "Second.")];
		const result = await runObservationBatch(runtimeWithModel(), context(entries, controlled.streamSimple), entries, new AbortController().signal);
		expect(result.status).toBe("failed");
	});

	it("returns clean-empty success and refuses oversized source before model invocation", async () => {
		const clean = scriptedObserverStream([{ stopReason: "stop" }]);
		const entries = [source()];
		await expect(runObservationBatch(runtimeWithModel(), context(entries, clean.streamSimple), entries, new AbortController().signal))
			.resolves.toEqual({ status: "complete", observations: [], coversUpToId: "1782029e", attempts: 1, contractRetries: 0 });
		expect(usageRows()).toHaveLength(1);

		const never = vi.fn();
		const runtime = runtimeWithModel();
		runtime.config.observerChunkMaxTokens = 1;
		const refused = await runObservationBatch(runtime, context([source("huge", "x".repeat(20_000))], never), [source("huge", "x".repeat(20_000))], new AbortController().signal);
		expect(refused).toMatchObject({ status: "blocked", reason: expect.stringContaining("exceeds") });
		expect(never).not.toHaveBeenCalled();
		expect(usageRows()).toHaveLength(1);
	});

	it.each([
		["validator-only", Array.from({ length: 3 }).flatMap(() => [{ toolName: "validate_source_entry_ids", arguments: { sourceEntryIds: ["1782029e"] } }, { stopReason: "stop" }])],
		["terminal-length", [{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "partial", relevance: "high", sourceEntryIds: ["1782029e"] }] } }, { stopReason: "length", errorMessage: "truncated" }]],
	] as const)("makes observer %s noncommittable through the wrapper", async (_name, steps) => {
		const controlled = scriptedObserverStream(steps as any);
		const result = await runObservationBatch(runtimeWithModel(), context([source()], controlled.streamSimple), [source()], new AbortController().signal);
		expect(result.status).not.toBe("complete");
		expect(result.status).not.toBe("idle");
		if (_name === "terminal-length") {
			expect(usageRows().map((row) => row.stopReason)).toEqual(["toolUse", "length"]);
		}
	});

	it("runs reflector validation and records only corrected support", async () => {
		const sourceEntry = source("source-a");
		const obs = observation("aaaaaaaaaaaa");
		const entries = [sourceEntry, observationRecordEntry(sourceEntry, obs)];
		const controlled = scriptedReflectorStream([
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: ["aaaaaaaaaaab"] } },
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: ["aaaaaaaaaaaa"] } },
			{ toolName: "record_reflections", arguments: { reflections: [{ content: "A durable corrected reflection.", supportingObservationIds: ["aaaaaaaaaaaa"] }] } },
			{ stopReason: "stop" },
		]);
		const result = await runReflectionBatch(runtimeWithModel(), context(entries, controlled.streamSimple), entries, new AbortController().signal);
		expect(result).toMatchObject({
			status: "complete", observationEntryId: "observation-batch", coversUpToId: "source-a",
			reflections: [{ id: hashId("A durable corrected reflection."), supportingObservationIds: ["aaaaaaaaaaaa"] }],
		});
		expect(controlled.toolFeedback[0]?.text).toContain("aaaaaaaaaaab");
	});

	it("recovers from malformed reflector validation with bounded sentinel-free feedback", async () => {
		const sourceEntry = source("source-a");
		const entries = [sourceEntry, observationRecordEntry(sourceEntry, observation("aaaaaaaaaaaa"))];
		const sentinel = `RAW_SENTINEL${"x".repeat(4_000)}`;
		const controlled = scriptedReflectorStream([
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: [], extra: sentinel } },
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: ["aaaaaaaaaaaa"] } },
			{ toolName: "record_reflections", arguments: { reflections: [{ content: "Recovered reflector record.", supportingObservationIds: ["aaaaaaaaaaaa"] }] } },
			{ stopReason: "stop" },
		]);
		const result = await runReflectionBatch(runtimeWithModel(), context(entries, controlled.streamSimple), entries, new AbortController().signal);
		expect(result).toMatchObject({ status: "complete", reflections: [{ content: "Recovered reflector record." }] });
		expect(controlled.toolFeedback[0]?.text.length).toBeLessThan(500);
		expect(controlled.toolFeedback[0]?.text).not.toContain("RAW_SENTINEL");
		expect(JSON.stringify(controlled.toolFeedback[0]?.details)).not.toContain("RAW_SENTINEL");
	});

	it("rejects an earlier reflector record followed by unrecorded successful validation", async () => {
		const sourceEntry = source("source-a");
		const entries = [sourceEntry, observationRecordEntry(sourceEntry, observation("aaaaaaaaaaaa"))];
		const controlled = scriptedReflectorStream([
			{ toolName: "record_reflections", arguments: { reflections: [{ content: "Partial reflector record.", supportingObservationIds: ["aaaaaaaaaaaa"] }] } },
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: ["aaaaaaaaaaaa"] } },
			{ stopReason: "stop" },
		]);
		const result = await runReflectionBatch(runtimeWithModel(), context(entries, controlled.streamSimple), entries, new AbortController().signal);
		expect(result.status).toBe("failed");
	});

	it("makes unfinished reflector validation noncommittable through the wrapper", async () => {
		const sourceEntry = source("source-a");
		const entries = [sourceEntry, observationRecordEntry(sourceEntry, observation("aaaaaaaaaaaa"))];
		const controlled = scriptedReflectorStream([
			{ toolName: "validate_supporting_observation_ids", arguments: { supportingObservationIds: ["aaaaaaaaaaaa"] } },
			{ stopReason: "stop" },
		]);
		const result = await runReflectionBatch(runtimeWithModel(), context(entries, controlled.streamSimple), entries, new AbortController().signal);
		expect(result.status).toBe("failed");
	});

	it("acknowledges an unreviewed duplicate-only batch without invoking reflector", async () => {
		const sourceEntry = source("source-a");
		const obs = observation("aaaaaaaaaaaa");
		const first = observationRecordEntry(sourceEntry, obs);
		const receipt = {
			type: "custom", id: "reflection-receipt", parentId: first.id, timestamp: "2026-09-17T08:02:00.000Z",
			customType: "om.reflection.coverage", data: buildReflectionCoverageData(first.id, sourceEntry.id),
		} as Entry;
		const duplicate = { ...first, id: "duplicate-batch", parentId: receipt.id, timestamp: "2026-09-17T08:03:00.000Z" } as Entry;
		const never = vi.fn();
		const entries = [sourceEntry, first, receipt, duplicate];
		const result = await runReflectionBatch(runtimeWithModel(), context(entries, never), entries, new AbortController().signal);
		expect(result).toMatchObject({ status: "complete", reflections: [], observationEntryId: "duplicate-batch", coversUpToId: "source-a" });
		expect(never).not.toHaveBeenCalled();
		expect(usageRows()).toEqual([]);
	});

	it("keeps dropper candidates bounded to the supplied snapshot", async () => {
		const sourceEntry = source("source-a");
		const obs = observation("aaaaaaaaaaaa", { tokenCount: 100 });
		const entries = [sourceEntry, observationRecordEntry(sourceEntry, obs)];
		const accepted = [{ id: "bbbbbbbbbbbb", content: "Accepted reflection", supportingObservationIds: [obs.id], tokenCount: 20 }];
		const captured: any[] = [];
		const runtime = runtimeWithModel();
		runtime.config.observationsPoolTargetTokens = 1;
		const result = await runDropperBatch(runtime, context(entries, oneToolStream("drop_observations", { ids: [obs.id, "newer-not-in-snapshot"] }, captured)), entries, accepted, "source-a", new AbortController().signal);
		expect(result).toEqual({ status: "complete", observationIds: [obs.id], coversUpToId: "source-a" });
		expect(captured[0].tools).toEqual(["drop_observations"]);
	});

	it("forwards an auth-selected cloned endpoint and OpenCode headers to all worker streams", async () => {
		const runtime = runtimeWithModel();
		(runtime.resolveModel as any).mockResolvedValue({
			ok: true,
			model: { api: "controlled-test", provider: "opencode", id: "worker", contextWindow: 8_192, baseUrl: "https://auth.example.test" },
			headers: { authorization: "Bearer test" },
			usageModelSelection: {
				requestedModel: { selection: "session", provider: "opencode", id: "worker" },
				modelFallback: "none",
			},
		});
		runtime.config.observationsPoolTargetTokens = 1;
		const sourceEntry = source("source-a");
		const obs = observation("aaaaaaaaaaaa", { tokenCount: 100 });
		const entries = [sourceEntry, observationRecordEntry(sourceEntry, obs)];
		const captures: any[] = [];
		await runObservationBatch(runtime, context([sourceEntry], oneToolStream("record_observations", { observations: [{ timestamp: "2026-09-17 08:00", content: "Observed.", relevance: "high", sourceEntryIds: ["source-a"] }] }, captures)), [sourceEntry], new AbortController().signal);
		await runReflectionBatch(runtime, context(entries, oneToolStream("record_reflections", { reflections: [{ content: "Reflected.", supportingObservationIds: [obs.id] }] }, captures)), entries, new AbortController().signal);
		await runDropperBatch(runtime, context(entries, oneToolStream("drop_observations", { ids: [obs.id] }, captures)), entries, [{ id: "bbbbbbbbbbbb", content: "R", supportingObservationIds: [obs.id], tokenCount: 1 }], "source-a", new AbortController().signal);
		expect(captures).toHaveLength(6);
		for (const call of captures) {
			expect(call.model.baseUrl).toBe("https://auth.example.test");
			expect(call.options.headers).toMatchObject({ authorization: "Bearer test", "x-opencode-session": "session-1", "x-opencode-client": "pi" });
		}
		expect(JSON.stringify(usageRows())).not.toContain("Bearer test");
		expect(JSON.stringify(usageRows())).not.toContain("auth.example.test");
	});

	it("skips missing custom-resolver attribution with one bounded warning", async () => {
		const runtime = runtimeWithModel();
		(runtime.resolveModel as any).mockResolvedValue({
			ok: true,
			model: { api: "controlled-test", provider: "controlled", id: "worker", contextWindow: 8_192 },
			apiKey: "test",
		});
		const ctx = context([source()], scriptedObserverStream([{ stopReason: "stop" }]).streamSimple);
		await expect(runObservationBatch(runtime, ctx, [source()], new AbortController().signal)).resolves.toMatchObject({ status: "complete" });
		expect(usageRows()).toEqual([]);
		expect(ctx.ui.notify.mock.calls.filter((call: any[]) => call[0] === "Observational memory usage logging disabled")).toHaveLength(1);
		expect(ctx.ui.notify).toHaveBeenCalledWith("Observational memory usage logging disabled", "warning");
	});

	it("writes overlapping observer batches to distinct run files", async () => {
		const firstEntries = [source("first")];
		const secondEntries = [source("second")];
		await Promise.all([
			runObservationBatch(runtimeWithModel(), context(firstEntries, scriptedObserverStream([{ stopReason: "stop" }]).streamSimple), firstEntries, new AbortController().signal),
			runObservationBatch(runtimeWithModel(), context(secondEntries, scriptedObserverStream([{ stopReason: "stop" }]).streamSimple), secondEntries, new AbortController().signal),
		]);
		const usageDir = join(testAgentDir, "observational-memory", "usage");
		expect(readdirSync(usageDir)).toHaveLength(2);
		expect(new Set(usageRows().map((row) => row.runId)).size).toBe(2);
	});

	it("captures the observer allowance after authentication then retains it for retries", async () => {
		observerCallThrough.calls.mockClear();
		let resolve!: (value: any) => void;
		const runtime = runtimeWithModel();
		runtime.config.agentMaxTokens = 2_000;
		vi.spyOn(runtime, "resolveModel").mockReturnValue(new Promise<any>((done) => { resolve = done; }));
		const entries = [source()];
		const controlled = scriptedObserverStream([
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "bad", relevance: "high", sourceEntryIds: ["invented"] }] } },
			{ stopReason: "stop" },
			{ toolName: "record_observations", arguments: { observations: [{ timestamp: "2026-09-17 08:00", content: "good", relevance: "high", sourceEntryIds: ["1782029e"] }] } },
			{ stopReason: "stop" },
		]);
		const pending = runObservationBatch(runtime, context(entries, controlled.streamSimple), entries, new AbortController().signal);
		runtime.config.agentMaxTokens = 4_000;
		resolve({
			ok: true,
			model: { api: "controlled-test", provider: "controlled", id: "worker", contextWindow: 8_192, maxTokens: 1_000 },
			apiKey: "test",
			usageModelSelection: { requestedModel: { selection: "session", provider: "controlled", id: "worker" }, modelFallback: "none" },
		});
		await expect(pending).resolves.toMatchObject({ status: "complete", attempts: 2 });
		expect(observerCallThrough.calls.mock.calls.map(([args]) => args.maxOutputTokens)).toEqual([4_000, 4_000]);
		expect(usageRows().map((row) => row.requestedOutputTokens)).toEqual([4_000, 4_000, 4_000, 4_000]);
		expect(usageRows().map((row) => row.clampedOutputTokens)).toEqual([1_000, 1_000, 1_000, 1_000]);
	});

	it("retains captured origin and selection when authentication resolves after session changes", async () => {
		let resolve!: (value: any) => void;
		const runtime = runtimeWithModel();
		vi.spyOn(runtime, "resolveModel").mockReturnValue(new Promise<any>((done) => { resolve = done; }));
		const entries = [source("captured-leaf")];
		let sessionId = "captured-session";
		const ctx = context(entries, scriptedObserverStream([{ stopReason: "stop" }]).streamSimple);
		ctx.sessionManager.getSessionId = () => sessionId;
		const pending = runObservationBatch(runtime, ctx, entries, new AbortController().signal);
		sessionId = "replacement-session";
		entries.push(source("replacement-leaf"));
		runtime.config.model = { provider: "changed", id: "changed" };
		resolve({
			ok: true,
			model: { api: "controlled-test", provider: "resolved", id: "resolved", contextWindow: 8_192 },
			apiKey: "test",
			usageModelSelection: { requestedModel: { selection: "configured", provider: "captured", id: "captured" }, modelFallback: "none" },
		});
		await pending;
		expect(usageRows()[0]).toMatchObject({
			sessionId: "captured-session",
			branchAnchorId: "captured-leaf",
			requestedModel: { selection: "configured", provider: "captured", id: "captured" },
			resolvedModel: { provider: "resolved", id: "resolved" },
		});
	});

	it("writes one stderr warning for non-UI storage failure without changing calls or outcome", async () => {
		const runtime = runtimeWithModel();
		runtime.config.showWorkerNotifications = false;
		const captures: any[] = [];
		const ctx = context([source()], oneToolStream("record_observations", { observations: [{ timestamp: "2026-09-17 08:00", content: "Recorded.", relevance: "high", sourceEntryIds: ["1782029e"] }] }, captures));
		ctx.hasUI = false;
		writeFileSync(join(testAgentDir, "observational-memory"), "not a directory");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		await expect(runObservationBatch(runtime, ctx, [source()], new AbortController().signal))
			.resolves.toMatchObject({ status: "complete", attempts: 1, contractRetries: 0 });
		expect(captures).toHaveLength(2);
		expect(stderr).toHaveBeenCalledTimes(1);
		expect(stderr).toHaveBeenCalledWith("observational-memory usage logging disabled\n");
	});

	it("contains append and warning failures without changing the observer outcome or retrying", async () => {
		const runtime = runtimeWithModel();
		runtime.config.showWorkerNotifications = false;
		const ctx = context([source()], scriptedObserverStream([{ stopReason: "stop" }]).streamSimple);
		ctx.ui.notify.mockImplementation(() => { throw new Error("presentation unavailable"); });
		writeFileSync(join(testAgentDir, "observational-memory"), "not a directory");
		const result = await runObservationBatch(runtime, ctx, [source()], new AbortController().signal);
		expect(result).toMatchObject({ status: "complete", attempts: 1, contractRetries: 0 });
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
		expect(ctx.ui.notify).toHaveBeenCalledWith("Observational memory usage logging disabled", "warning");
	});

	it("uses the shared resolver for every worker and suppresses routine notifications only", async () => {
		const runtime = runtimeWithModel();
		runtime.config.showWorkerNotifications = false;
		const resolve = vi.spyOn(runtime, "resolveModel");
		const sourceEntry = source("source-a");
		const obs = observation("aaaaaaaaaaaa", { tokenCount: 100 });
		const entries = [sourceEntry, observationRecordEntry(sourceEntry, obs)];

		const observer = scriptedObserverStream([{ stopReason: "stop" }]);
		const observerCtx = context([sourceEntry], observer.streamSimple);
		await runObservationBatch(runtime, observerCtx, [sourceEntry], new AbortController().signal);
		const reflector = scriptedReflectorStream([{ stopReason: "stop" }]);
		const reflectorCtx = context(entries, reflector.streamSimple);
		await runReflectionBatch(runtime, reflectorCtx, entries, new AbortController().signal);
		runtime.config.observationsPoolTargetTokens = 1;
		const dropperCtx = context(entries, oneToolStream("drop_observations", { ids: [obs.id] }, []));
		await runDropperBatch(runtime, dropperCtx, entries, [{ id: "bbbbbbbbbbbb", content: "R", supportingObservationIds: [obs.id], tokenCount: 1 }], "source-a", new AbortController().signal);

		expect(resolve).toHaveBeenCalledTimes(3);
		expect(observerCtx.ui.notify).not.toHaveBeenCalled();
		expect(reflectorCtx.ui.notify).not.toHaveBeenCalled();
		expect(dropperCtx.ui.notify).not.toHaveBeenCalled();
	});
});
