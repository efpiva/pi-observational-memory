import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export type DropperStreamStep =
	| { toolName: "drop_observations"; arguments: unknown }
	| { stopReason: "stop" };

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

/** Drives the production Pi agentLoop through dropper tool calls and terminal responses. */
export function scriptedDropperStream(steps: DropperStreamStep[]) {
	let callCount = 0;
	const streamSimple = (model: any) => {
		const step = steps[callCount++];
		if (!step) throw new Error(`Unexpected dropper stream call ${callCount}`);
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const output = assistant(model);
			stream.push({ type: "start", partial: output } as any);
			if ("toolName" in step) {
				const toolCall = { type: "toolCall", id: `drop-tool-${callCount}`, name: step.toolName, arguments: step.arguments };
				output.content.push(toolCall);
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: output } as any);
				stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(step.arguments), partial: output } as any);
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output } as any);
				output.stopReason = "toolUse";
				stream.push({ type: "done", reason: "toolUse", message: output } as any);
			} else {
				const text = { type: "text", text: "Drop pass complete." };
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
	return { streamSimple, calls: () => callCount };
}
