import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

function assistant(model: any) {
	return {
		role: "assistant",
		content: [] as any[],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

/** Two-turn real agent-loop stream: one record_observations call, then normal stop. */
export function recordingAttemptThenStop(toolArguments: unknown) {
	let turn = 0;
	return (model: any) => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const output = assistant(model);
			stream.push({ type: "start", partial: output } as any);
			if (turn++ % 2 === 0) {
				const toolCall = {
					type: "toolCall",
					id: "record-attempt",
					name: "record_observations",
					arguments: toolArguments,
				};
				output.content.push(toolCall);
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: output } as any);
				stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(toolArguments), partial: output } as any);
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output } as any);
				output.stopReason = "toolUse";
				stream.push({ type: "done", reason: "toolUse", message: output } as any);
			} else {
				const text = { type: "text", text: "Observation pass complete." };
				output.content.push(text);
				stream.push({ type: "text_start", contentIndex: 0, partial: output } as any);
				stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial: output } as any);
				stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: output } as any);
				output.stopReason = "stop";
				stream.push({ type: "done", reason: "stop", message: output } as any);
			}
			stream.end();
		});
		return stream;
	};
}

export function schemaFailureThenSuccess(input: { invalidId: string; invalidContent: string; validSourceId: string }) {
	let turn = 0;
	const requestPrompts: string[] = [];
	const streamSimple = (model: any, context: any) => {
		const stream = createAssistantMessageEventStream();
		const phase = turn++;
		if (phase % 2 === 0) {
			const prompt = context.messages?.find((message: any) => message.role === "user")?.content?.[0]?.text;
			if (typeof prompt === "string") requestPrompts.push(prompt);
		}
		queueMicrotask(() => {
			const output = assistant(model);
			stream.push({ type: "start", partial: output } as any);
			if (phase === 0 || phase === 2) {
				const argumentsValue = phase === 0
					? {
						observations: [{
							content: input.invalidContent,
							relevance: "high",
							sourceEntryIds: [input.invalidId],
						}],
					}
					: {
						observations: [{
							timestamp: "2026-05-02 10:30",
							content: "Successful retry observation.",
							relevance: "high",
							sourceEntryIds: [input.validSourceId],
						}],
					};
				const toolCall = { type: "toolCall", id: `record-${phase}`, name: "record_observations", arguments: argumentsValue };
				output.content.push(toolCall);
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: output } as any);
				stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(argumentsValue), partial: output } as any);
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output } as any);
				output.stopReason = "toolUse";
				stream.push({ type: "done", reason: "toolUse", message: output } as any);
			} else {
				const text = { type: "text", text: "Observation pass complete." };
				output.content.push(text);
				stream.push({ type: "text_start", contentIndex: 0, partial: output } as any);
				stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial: output } as any);
				stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: output } as any);
				output.stopReason = "stop";
				stream.push({ type: "done", reason: "stop", message: output } as any);
			}
			stream.end();
		});
		return stream;
	};
	return { streamSimple, requestPrompts };
}

export const validButInventedSourceArguments = {
	observations: [{
		timestamp: "2026-05-02 10:30",
		content: "This record cites an invented source.",
		relevance: "high",
		sourceEntryIds: ["invented-source"],
	}],
};

export const schemaInvalidArguments = {
	observations: [{
		content: "This record has no required timestamp.",
		relevance: "high",
		sourceEntryIds: ["entry-a"],
	}],
};
