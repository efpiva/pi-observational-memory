import { agentLoop, type AgentTool } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, Type } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { streamSimple as compatStreamSimple } from "@earendil-works/pi-ai/compat";

import { resolveWorkerStreamSimple, withWorkerUsage, type WorkerStreamSimple } from "../src/agents/worker-stream.js";
import { usageMessage, usageModel } from "./fixtures/usage.js";
import { runObserverWithOutcome } from "../src/agents/observer/agent.js";

const customStream = vi.fn() as unknown as WorkerStreamSimple;

describe("resolveWorkerStreamSimple", () => {
	const customApiModel = { api: "cursor-sdk", provider: "cursor", id: "grok-4.6" } as any;

	it("prefers an explicit override", () => {
		const override = vi.fn() as unknown as WorkerStreamSimple;
		expect(resolveWorkerStreamSimple(customApiModel, {
			streamSimple: customStream,
		}, override)).toBe(override);
	});

	it("uses ModelRegistry.streamSimple without querying provider registration", () => {
		const registry = {
			streamSimple: customStream,
			getRegisteredProviderConfig: () => {
				throw new Error("registry must not be queried");
			},
		};
		expect(resolveWorkerStreamSimple(customApiModel, registry)).not.toBe(compatStreamSimple);
		const resolved = resolveWorkerStreamSimple(customApiModel, registry);
		const model = {} as any;
		const context = {} as any;
		resolved(model, context);
		expect(customStream).toHaveBeenCalledWith(model, context, undefined);
	});

	it("uses the exact provider's composed stream despite a foreign same-API registration", () => {
		const cursorStream = vi.fn() as unknown as WorkerStreamSimple;
		const foreignStream = vi.fn() as unknown as WorkerStreamSimple;
		const getRegisteredProviderConfig = vi.fn((id: string) => {
			if (id === "cursor") return { api: "cursor-sdk", streamSimple: cursorStream };
			if (id === "other") return { api: "cursor-sdk", streamSimple: foreignStream };
			return undefined;
		});

		expect(resolveWorkerStreamSimple(customApiModel, {
			getRegisteredProviderIds: () => ["other", "cursor"],
			getRegisteredProviderConfig,
		})).toBe(cursorStream);
		expect(getRegisteredProviderConfig).toHaveBeenCalledWith("cursor");
	});

	it("falls back to compat when only a foreign provider has the same API", () => {
		const foreignStream = vi.fn() as unknown as WorkerStreamSimple;
		const minimaxModel = { api: "anthropic-messages", provider: "minimax", id: "MiniMax-M3" } as any;
		const getRegisteredProviderConfig = vi.fn((id: string) => {
			if (id === "anthropic") return { api: "anthropic-messages", streamSimple: foreignStream };
			return undefined;
		});

		expect(resolveWorkerStreamSimple(minimaxModel, {
			getRegisteredProviderIds: () => ["anthropic"],
			getRegisteredProviderConfig,
		})).toBe(compatStreamSimple);
		expect(getRegisteredProviderConfig).toHaveBeenCalledWith("minimax");
	});

	it("falls back to compat when the exact provider has a different API", () => {
		const minimaxStream = vi.fn() as unknown as WorkerStreamSimple;
		const minimaxModel = { api: "anthropic-messages", provider: "minimax", id: "MiniMax-M3" } as any;

		expect(resolveWorkerStreamSimple(minimaxModel, {
			getRegisteredProviderConfig: (id) => id === "minimax"
				? { api: "openai-completions", streamSimple: minimaxStream }
				: undefined,
		})).toBe(compatStreamSimple);
	});

	it("falls back to pi-ai compat for built-in APIs with no composed handler", () => {
		expect(resolveWorkerStreamSimple({ api: "openai-completions", provider: "openai", id: "gpt" } as any, {
			getRegisteredProviderConfig: () => undefined,
		})).toBe(compatStreamSimple);
	});

	it("falls back to compat when registry lookup throws", () => {
		expect(resolveWorkerStreamSimple(customApiModel, {
			getRegisteredProviderConfig: () => {
				throw new Error("no runtime");
			},
		})).toBe(compatStreamSimple);
	});
});

describe("withWorkerUsage", () => {
	it("records before terminal/result delivery even when result is requested first", async () => {
		const inner = createAssistantMessageEventStream();
		const complete = vi.fn();
		const beginRequest = vi.fn(() => complete);
		const selected = vi.fn(() => inner) as unknown as WorkerStreamSimple;
		const wrapped = withWorkerUsage(selected, { beginRequest });
		const context = { messages: [], systemPrompt: "PRIVATE_PROMPT" };
		const options = { maxTokens: 16000, signal: new AbortController().signal };
		const out = wrapped(usageModel, context, options);
		const result = out.result().then((message) => {
			expect(complete).toHaveBeenCalledTimes(1);
			return message;
		});
		const terminal = (async () => {
			for await (const event of out) {
				if (event.type === "done") expect(complete).toHaveBeenCalledTimes(1);
			}
		})();
		const message = usageMessage();
		inner.push({ type: "done", reason: "stop", message });
		inner.end();
		expect(await result).toBe(message);
		await terminal;
		expect(await out.result()).toBe(message);
		expect(selected).toHaveBeenCalledExactlyOnceWith(usageModel, context, options);
		expect(beginRequest).toHaveBeenCalledExactlyOnceWith(usageModel, options);
		expect(complete).toHaveBeenCalledExactlyOnceWith(message);
	});

	it("preserves actual error, aborted, and length responses without duplicate recording", async () => {
		for (const stopReason of ["error", "aborted", "length"] as const) {
			const inner = createAssistantMessageEventStream();
			const complete = vi.fn();
			const wrapped = withWorkerUsage((() => inner) as WorkerStreamSimple, { beginRequest: () => complete });
			const out = wrapped(usageModel, { messages: [], systemPrompt: "" });
			const message = usageMessage({ stopReason });
			const events: unknown[] = [];
			const consuming = (async () => { for await (const event of out) events.push(event); })();
			if (stopReason === "error" || stopReason === "aborted") inner.push({ type: "error", reason: stopReason, error: message });
			else inner.push({ type: "done", reason: stopReason, message });
			inner.end(message);
			expect(await out.result()).toBe(message);
			await consuming;
			expect(events).toHaveLength(1);
			expect(complete).toHaveBeenCalledExactlyOnceWith(message);
		}
	});

	it("records an eventless result and preserves nonterminal event references and options", async () => {
		const inner = createAssistantMessageEventStream();
		const complete = vi.fn();
		const selected = vi.fn(() => inner) as unknown as WorkerStreamSimple;
		const wrapped = withWorkerUsage(selected, { beginRequest: () => complete });
		const context = { messages: [], systemPrompt: "PRIVATE_PROMPT" };
		const options = { maxTokens: 7, signal: new AbortController().signal };
		const out = wrapped(usageModel, context, options);
		const start = { type: "start", partial: usageMessage({ content: [] }) } as const;
		inner.push(start);
		const message = usageMessage();
		inner.end(message);
		const events: unknown[] = [];
		for await (const event of out) events.push(event);
		expect(events).toEqual([start]);
		expect(await out.result()).toBe(message);
		expect(complete).toHaveBeenCalledExactlyOnceWith(message);
		expect(selected).toHaveBeenCalledExactlyOnceWith(usageModel, context, options);
	});

	it("returns the original function without usage and contains recorder failures", async () => {
		const selected = vi.fn() as unknown as WorkerStreamSimple;
		expect(withWorkerUsage(selected)).toBe(selected);
		const inner = createAssistantMessageEventStream();
		const wrapped = withWorkerUsage((() => inner) as WorkerStreamSimple, {
			beginRequest: () => { throw new Error("recorder setup failed"); },
		});
		const out = wrapped(usageModel, { messages: [], systemPrompt: "" });
		const message = usageMessage();
		inner.push({ type: "done", reason: "stop", message });
		inner.end(message);
		expect(await out.result()).toBe(message);
	});

	it("propagates selected, iterator, and result failures without creating a request", async () => {
		const selectedError = new Error("selected failure");
		const selected = vi.fn(() => { throw selectedError; }) as unknown as WorkerStreamSimple;
		const beginRequest = vi.fn();
		expect(() => withWorkerUsage(selected, { beginRequest })(usageModel, { messages: [], systemPrompt: "" })).toThrow(selectedError);
		expect(beginRequest).toHaveBeenCalledOnce();

		const failure = new Error("stream failure");
		const rejecting = {
			result: () => Promise.reject(failure),
			async *[Symbol.asyncIterator]() { throw failure; },
		} as any;
		const wrapped = withWorkerUsage((() => rejecting) as WorkerStreamSimple, { beginRequest: () => vi.fn() });
		const out = wrapped(usageModel, { messages: [], systemPrompt: "" });
		await expect(out.result()).rejects.toBe(failure);
		await expect((async () => { for await (const _ of out) { /* unreachable */ } })()).rejects.toBe(failure);
	}, 1_000);

	it("records each turn before agentLoop executes its tool, even when recording throws", async () => {
		for (const throwOnRecord of [false, true]) {
			const first = usageMessage({ content: [{ type: "toolCall", id: "tool-1", name: "prove", arguments: {} }], stopReason: "toolUse" });
			const second = usageMessage();
			const selected = vi.fn((_model, _context, _options) => {
				const inner = createAssistantMessageEventStream();
				const message = selected.mock.calls.length === 1 ? first : second;
				queueMicrotask(() => { inner.push({ type: "done", reason: message.stopReason, message }); inner.end(message); });
				return inner;
			}) as unknown as WorkerStreamSimple;
			const complete = vi.fn(() => { if (throwOnRecord) throw new Error("record failure"); });
			const stream = agentLoop(
				[{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 }],
				{
					systemPrompt: "",
					messages: [],
					tools: [{
						name: "prove", label: "prove", parameters: Type.Object({}),
						execute: async () => {
							expect(complete).toHaveBeenCalledTimes(1);
							return { content: [], details: {} };
						},
					}] satisfies AgentTool<any>[],
				},
				{ model: usageModel, convertToLlm: (messages) => messages },
				undefined,
				withWorkerUsage(selected, { beginRequest: () => complete }),
			);
			for await (const _ of stream) { /* drain */ }
			await stream.result();
			expect(selected).toHaveBeenCalledTimes(2);
			expect(complete).toHaveBeenCalledTimes(2);
		}
	}, 1_000);
});

describe("runObserver composed stream dispatch", () => {
	it("passes the composed handler into agentLoop instead of compat streamSimple", async () => {
		const composed = vi.fn() as unknown as WorkerStreamSimple;
		let received: unknown;
		const loop = ((prompts: any[], context: any, config: any, _signal: unknown, streamFn: unknown) => {
			received = streamFn;
			return {
				async *[Symbol.asyncIterator]() {},
				result: async () => ({}),
			};
		}) as any;

		await runObserverWithOutcome({
			model: { api: "cliproxyapi-codex-responses", provider: "cliproxyapi", id: "haiku" } as any,
			apiKey: "test",
			priorReflections: [],
			priorObservations: [],
			chunk: "[Source entry id: entry-a]\nhello",
			allowedSourceEntryIds: ["entry-a"],
			agentLoop: loop,
			modelRegistry: {
				getRegisteredProviderConfig: (id) => id === "cliproxyapi" ? {
					api: "cliproxyapi-codex-responses",
					streamSimple: composed,
				} : undefined,
			},
		});

		expect(received).toBe(composed);
	});
});
