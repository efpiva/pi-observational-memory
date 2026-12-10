import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { UsageRunInput } from "../../src/usage-log.js";

export const usageModel = {
	id: "usage-test", name: "usage-test", api: "openai-responses", provider: "openai",
	baseUrl: "https://never-contact.example.test", reasoning: true, input: ["text"],
	contextWindow: 128000, maxTokens: 16000,
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
} as Model<any>;

export const usageInput: UsageRunInput = {
	sessionId: "session-a", branchAnchorId: "leaf-a", workerRole: "observer",
	requestedModel: { selection: "configured", provider: "openai", id: "usage-test" },
	modelFallback: "none",
};

export function usageMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant", api: usageModel.api, provider: usageModel.provider,
		model: usageModel.id, timestamp: 1789732800000, content: [], stopReason: "stop",
		usage: {
			input: 1200, output: 180, cacheRead: 800, cacheWrite: 0, totalTokens: 2180,
			cost: { input: 0.0012, output: 0.0018, cacheRead: 0.00008, cacheWrite: 0, total: 0.00308 },
		},
		...overrides,
	};
}
