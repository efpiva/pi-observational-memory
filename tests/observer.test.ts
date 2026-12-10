import { describe, expect, it } from "vitest";

import { normalizeSourceEntryIds, OBSERVATION_TIMESTAMP_PATTERN, runObserverWithOutcome } from "../src/agents/observer/agent.js";
import { AGENT_LOOP_MAX_TOKENS } from "../src/model-budget.js";
import {
	recordingAttemptThenStop,
	schemaInvalidArguments,
	validButInventedSourceArguments,
} from "./fixtures/observer-stream.js";

function fakeAgentLoop(handler: (prompts: any[], context: any, config: any) => Promise<void> | void, events: any[] = []): any {
	return ((prompts: any[], context: any, config: any) => ({
		async *[Symbol.asyncIterator]() {
			for (const event of events) yield event;
		},
		result: async () => {
			await handler(prompts, context, config);
			return {};
		},
	})) as any;
}

function assistantEndEvent(stopReason: string, errorMessage?: string): any {
	return { type: "message_end", message: { role: "assistant", stopReason, errorMessage } };
}

describe("runObserverWithOutcome maxTokens clamping", () => {
	function captureLoopConfig() {
		let loopConfig: any;
		const loop = fakeAgentLoop((_prompts, _context, config) => {
			loopConfig = config;
		});
		return { loop, config: () => loopConfig };
	}

	const args = {
		apiKey: "test",
		priorReflections: [],
		priorObservations: [],
		chunk: "[Source entry id: entry-a]\nUser asked for a memory update.",
		allowedSourceEntryIds: ["entry-a"],
	};

	it("clamps the loop maxTokens to a model whose maxTokens is below the configured budget", async () => {
		const { loop, config } = captureLoopConfig();

		await runObserverWithOutcome({
			...args,
			model: { maxTokens: 8_192 } as any,
			maxOutputTokens: 32_000,
			agentLoop: loop,
		});

		expect(config().maxTokens).toBe(8_192);
	});

	it("passes the configured maxOutputTokens through when the model advertises no maxTokens", async () => {
		const { loop, config } = captureLoopConfig();

		await runObserverWithOutcome({
			...args,
			model: {} as any,
			maxOutputTokens: 8_192,
			agentLoop: loop,
		});

		expect(config().maxTokens).toBe(8_192);
	});

	it("defaults the loop maxTokens to AGENT_LOOP_MAX_TOKENS", async () => {
		const { loop, config } = captureLoopConfig();

		await runObserverWithOutcome({ ...args, model: {} as any, agentLoop: loop });

		expect(config().maxTokens).toBe(AGENT_LOOP_MAX_TOKENS);
	});
});

describe("OBSERVATION_TIMESTAMP_PATTERN", () => {
	it("matches local minute timestamps without regex shorthand escapes", () => {
		expect(OBSERVATION_TIMESTAMP_PATTERN).not.toContain("\\d");
		const pattern = new RegExp(OBSERVATION_TIMESTAMP_PATTERN);
		expect(pattern.test("2026-05-02 10:30")).toBe(true);
		expect(pattern.test("2026-5-02 10:30")).toBe(false);
		expect(pattern.test("2026-05-02T10:30")).toBe(false);
		expect(pattern.test("2026-05-02 10:30:00")).toBe(false);
	});
});

describe("runObserverWithOutcome", () => {
	const baseArgs = {
		model: {} as any,
		apiKey: "test",
		priorReflections: [],
		priorObservations: [],
		chunk: "[Source entry id: entry-a]\nUser asked for a memory update.",
		allowedSourceEntryIds: ["entry-a"],
	};

	it("keeps core observer prompt rules", async () => {
		let systemPrompt = "";
		let userPrompt = "";
		const loop = fakeAgentLoop((prompts, context) => {
			systemPrompt = context.systemPrompt;
			userPrompt = prompts[0]?.content[0]?.text ?? "";
		});

		await runObserverWithOutcome({ ...baseArgs, agentLoop: loop });

		expect(systemPrompt).toContain("Preserve user assertions exactly");
		expect(systemPrompt).toContain("Detail preservation");
		expect(systemPrompt).toContain("Frame state changes as supersession");
		expect(systemPrompt).toContain("sourceEntryIds");
		expect(systemPrompt).toContain("validate_source_entry_ids");
		expect(systemPrompt).toContain("checks exact membership only");
		expect(systemPrompt).toContain("Source selection remains your responsibility");
		expect(systemPrompt).toContain("zero observations");
		expect(systemPrompt).toContain("The dropper will drop these first");
		expect(systemPrompt).toContain("highest-resistance, load-bearing observations");
		expect(systemPrompt).not.toContain("will NEVER be dropped");
		expect(systemPrompt).not.toContain("pruner");
		expect(userPrompt).toContain("call validate_source_entry_ids");
		expect(userPrompt).toContain("Then call record_observations with the exact current-chunk IDs");
		expect(userPrompt).toContain("recorder independently validates every actual submitted ID");
	});

	it("records V3 observations with source ids and code-computed tokenCount", async () => {
		const content = "User asked for a memory update.";
		const loop = fakeAgentLoop(async (_prompts, context) => {
			await context.tools[0].execute("tool-1", {
				observations: [{ timestamp: "2026-05-02 10:30", content, relevance: "high", sourceEntryIds: ["entry-a"] }],
			});
		});

		const outcome = await runObserverWithOutcome({ ...baseArgs, agentLoop: loop });

		expect(outcome.observations).toHaveLength(1);
		expect(outcome.observations[0]).toMatchObject({
			content,
			timestamp: "2026-05-02 10:30",
			relevance: "high",
			sourceEntryIds: ["entry-a"],
			// tokenCount is code-computed from the full rendered line (id + timestamp + relevance + content).
			tokenCount: 18,
		});
		expect(outcome.observations[0].id).toMatch(/^[a-f0-9]{12}$/);
	});

	it("rejects invented source ids as a failed recording attempt", async () => {
		const loop = fakeAgentLoop(async (_prompts, context) => {
			await context.tools[0].execute("tool-1", {
				observations: [{ timestamp: "2026-05-02 10:30", content: "Bad source", relevance: "medium", sourceEntryIds: ["missing"] }],
			});
		});

		await expect(runObserverWithOutcome({ ...baseArgs, agentLoop: loop })).resolves.toMatchObject({
			status: "failed",
			failureKind: "recording-contract",
			stopReason: "recording_failed",
		});
	});

	it("dedupes deterministic ids", async () => {
		const loop = fakeAgentLoop(async (_prompts, context) => {
			await context.tools[0].execute("tool-1", {
				observations: [
					{ timestamp: "2026-05-02 10:30", content: "Same content", relevance: "medium", sourceEntryIds: ["entry-a"] },
					{ timestamp: "2026-05-02 10:31", content: "Same content", relevance: "high", sourceEntryIds: ["entry-a"] },
				],
			});
		});

		const outcome = await runObserverWithOutcome({ ...baseArgs, agentLoop: loop });

		expect(outcome.observations).toHaveLength(1);
		expect(outcome.observations[0].content).toBe("Same content");
	});

	it("returns a clean-empty outcome when no tool call records observations", async () => {
		const loop = fakeAgentLoop(() => {});
		await expect(runObserverWithOutcome({ ...baseArgs, agentLoop: loop })).resolves.toEqual({ status: "clean-empty", observations: [] });
	});

	it("reports terminal stream outcomes without converting them to clean-empty", async () => {
		for (const stopReason of ["error", "aborted"]) {
			const loop = fakeAgentLoop(() => {}, [assistantEndEvent(stopReason, "prompt is too long")]);
			const outcome = await runObserverWithOutcome({ ...baseArgs, agentLoop: loop });
			expect(outcome.status).toBe(stopReason === "error" ? "failed" : "aborted");
			expect(outcome.stopReason).toBe(stopReason);
			expect(outcome.error).toContain("prompt is too long");
		}
	});

	it("rejects partial observations when the stream later fails", async () => {
		const loop = fakeAgentLoop(async (_prompts, context) => {
			await context.tools[0].execute("tool-1", {
				observations: [{ timestamp: "2026-05-02 10:30", content: "Incomplete", relevance: "high", sourceEntryIds: ["entry-a"] }],
			});
		}, [assistantEndEvent("error", "gateway timeout")]);

		await expect(runObserverWithOutcome({ ...baseArgs, agentLoop: loop })).resolves.toMatchObject({
			status: "failed",
			failureKind: "stream",
			stopReason: "error",
		});
	});

	it("uses maxTurns as an observer turn cap", async () => {
		let shouldStopAfterTurn: any;
		const loop = fakeAgentLoop((_prompts, _context, config) => {
			shouldStopAfterTurn = config.shouldStopAfterTurn;
		});

		await runObserverWithOutcome({ ...baseArgs, agentLoop: loop, maxTurns: 2 });

		expect(shouldStopAfterTurn).toBeTypeOf("function");
		expect(shouldStopAfterTurn({})).toBe(false);
		expect(shouldStopAfterTurn({})).toBe(true);
	});

	it("uses configured observer thinking level for reasoning models", async () => {
		let seenReasoning: unknown;
		const loop = fakeAgentLoop((_prompts, _context, config) => {
			seenReasoning = config.reasoning;
		});

		await runObserverWithOutcome({ ...baseArgs, model: { reasoning: true } as any, agentLoop: loop, thinkingLevel: "minimal" });

		expect(seenReasoning).toBe("minimal");
	});

	it("omits observer reasoning when thinkingLevel is off", async () => {
		let seenReasoning: unknown = "unset";
		const loop = fakeAgentLoop((_prompts, _context, config) => {
			seenReasoning = config.reasoning;
		});

		await runObserverWithOutcome({ ...baseArgs, model: { reasoning: true } as any, agentLoop: loop, thinkingLevel: "off" });

		expect(seenReasoning).toBeUndefined();
	});
});

describe("runObserverWithOutcome", () => {
	const baseArgs = {
		model: {} as any,
		apiKey: "test",
		priorReflections: [],
		priorObservations: [],
		chunk: "[Source entry id: entry-a]\nUser asked for a memory update.",
		allowedSourceEntryIds: ["entry-a"],
	};

	it("distinguishes complete observations from a clean completed empty run", async () => {
		const completeLoop = fakeAgentLoop(async (_prompts, context) => {
			await context.tools[0].execute("tool-1", {
				observations: [{ timestamp: "2026-05-02 10:30", content: "Kept", relevance: "high", sourceEntryIds: ["entry-a"] }],
			});
		}, [assistantEndEvent("end_turn")]);
		const emptyLoop = fakeAgentLoop(() => {}, [assistantEndEvent("end_turn")]);

		await expect(runObserverWithOutcome({ ...baseArgs, agentLoop: completeLoop })).resolves.toMatchObject({
			status: "complete",
			observations: [{ content: "Kept" }],
		});
		await expect(runObserverWithOutcome({ ...baseArgs, agentLoop: emptyLoop })).resolves.toEqual({
			status: "clean-empty",
			observations: [],
		});
	});

	it.each([
		["error", "failed"],
		["aborted", "aborted"],
		["length", "turn-exhausted"],
	] as const)("classifies %s terminal completion as %s without promoting partial observations", async (stopReason, status) => {
		const loop = fakeAgentLoop(async (_prompts, context) => {
			await context.tools[0].execute("tool-1", {
				observations: [{ timestamp: "2026-05-02 10:30", content: "Partial", relevance: "high", sourceEntryIds: ["entry-a"] }],
			});
		}, [assistantEndEvent(stopReason, stopReason === "error" ? "gateway failed" : undefined)]);

		await expect(runObserverWithOutcome({ ...baseArgs, agentLoop: loop })).resolves.toMatchObject({
			status,
			observations: [{ content: "Partial" }],
		});
	});

	it.each([
		["rejected invented source", validButInventedSourceArguments],
		["schema-invalid recording call", schemaInvalidArguments],
	] as const)("returns failed after a %s followed by a normal stop in the real agent loop", async (_label, toolArguments) => {
		const outcome = await runObserverWithOutcome({
			...baseArgs,
			model: { api: "controlled-test", provider: "controlled", id: "observer" } as any,
			maxTurns: 2,
			streamSimple: recordingAttemptThenStop(toolArguments) as any,
		});

		expect(outcome).toMatchObject({
			status: "failed",
			observations: [],
			error: expect.stringContaining("record_observations"),
		});
	});

	it("adds bounded exact-id guidance only for a recording-contract retry", async () => {
		let retryPrompt = "";
		const loop = fakeAgentLoop((prompts) => {
			retryPrompt = (prompts[0] as any).content[0].text;
		}, [assistantEndEvent("end_turn")]);

		await runObserverWithOutcome({
			...baseArgs,
			allowedSourceEntryIds: ["entry-a", "entry-b"],
			recordingContractRetry: { attempt: 2 },
			agentLoop: loop,
		});

		expect(retryPrompt).toContain("RETRY AFTER RECORDING-CONTRACT FAILURE (attempt 2)");
		expect(retryPrompt).toContain("The previous attempt violated the recording contract.");
		expect(retryPrompt).not.toContain("entry-a, entry-b");
		expect(retryPrompt).toContain("Never use an invented, proposed, remembered, or otherwise invalid source id.");
	});

	it("reports turn-cap exhaustion when another tool-use turn was required", async () => {
		let shouldStopAfterTurn: ((message: unknown) => boolean) | undefined;
		const loop = fakeAgentLoop((_prompts, _context, config) => {
			shouldStopAfterTurn = config.shouldStopAfterTurn;
			shouldStopAfterTurn?.({ stopReason: "toolUse" });
		}, [assistantEndEvent("toolUse")]);

		await expect(runObserverWithOutcome({ ...baseArgs, agentLoop: loop, maxTurns: 1 })).resolves.toMatchObject({
			status: "turn-exhausted",
			observations: [],
		});
	});
});

describe("normalizeSourceEntryIds", () => {
	const allowed = ["entry-a", "entry-b", "entry-c"];

	it("accepts source ids from the allowed chunk and orders them by branch order", () => {
		expect(normalizeSourceEntryIds(["entry-c", "entry-a"], allowed)).toEqual(["entry-a", "entry-c"]);
	});

	it("dedupes repeated source ids", () => {
		expect(normalizeSourceEntryIds(["entry-b", "entry-b", "entry-a"], allowed)).toEqual(["entry-a", "entry-b"]);
	});

	it("rejects missing, empty, or hallucinated source ids", () => {
		expect(normalizeSourceEntryIds(undefined, allowed)).toBeUndefined();
		expect(normalizeSourceEntryIds([], allowed)).toBeUndefined();
		expect(normalizeSourceEntryIds(["entry-a", "not-in-the-chunk"], allowed)).toBeUndefined();
		expect(normalizeSourceEntryIds(["entry-a"], [])).toBeUndefined();
	});
});
