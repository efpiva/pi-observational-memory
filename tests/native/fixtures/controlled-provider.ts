import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TRACE = process.env.OM_NATIVE_TRACE!;
const CONTROL = process.env.OM_NATIVE_CONTROL!;
const SCENARIO = process.env.OM_NATIVE_SCENARIO ?? "normal";
const SCHEMA_SENTINEL = `NATIVE_SCHEMA_SENTINEL_${"z".repeat(5000)}`;
let call = 0;
let completedObserverJobs = 0;
let observerHoldActive = false;
let reflectorCalledWhileObserverHeld = false;
let activeCompaction = false;

function trace(event: string, data: Record<string, unknown> = {}) {
	appendFileSync(TRACE, `${JSON.stringify({ event, at: Date.now(), ...data })}\n`);
}
function assistant(model: any) {
	return { role: "assistant", content: [] as any[], api: model.api, provider: model.provider, model: model.id,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "pending", timestamp: Date.now() };
}
function result(model: any, step: { tool?: string; args?: unknown; text?: string; stop?: "stop" | "length" | "error" }) {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		const output = assistant(model); stream.push({ type: "start", partial: output } as any);
		if (step.tool) {
			const toolCall = { type: "toolCall", id: `native-tool-${++call}`, name: step.tool, arguments: step.args };
			output.content.push(toolCall);
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: output } as any);
			stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(step.args), partial: output } as any);
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output } as any);
			output.stopReason = step.stop ?? "toolUse"; stream.push({ type: "done", reason: output.stopReason, message: output } as any);
		} else {
			const text = { type: "text", text: step.text ?? "done" }; output.content.push(text);
			stream.push({ type: "text_start", contentIndex: 0, partial: output } as any);
			stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial: output } as any);
			stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: output } as any);
			output.stopReason = step.stop ?? "stop"; stream.push({ type: "done", reason: output.stopReason, message: output } as any);
		}
		stream.end();
	});
	return stream;
}
function feedback(context: any, tool: string): string[] {
	return (context.messages ?? []).filter((message: any) => message.role === "toolResult" && message.toolName === tool)
		.map((message: any) => (message.content ?? []).map((part: any) => part.text ?? "").join(" "));
}
function sourceIds(context: any): string[] {
	const text = JSON.stringify((context.messages ?? []).filter((message: any) => message.role === "user"));
	return [...text.matchAll(/(?:source-entry-id|SOURCE ENTRY ID)[:\s]+([a-zA-Z0-9_-]+)/gi)].map((match) => match[1]);
}
function observationIds(context: any): string[] {
	const text = JSON.stringify((context.messages ?? []).filter((message: any) => message.role === "user"));
	return [...new Set([...text.matchAll(/\b[0-9a-f]{12}\b/g)].map((match) => match[0]))];
}
function held(model: any, lane: string, releaseWhen: () => boolean, signal?: AbortSignal) {
	const stream = createAssistantMessageEventStream(); let settled = false; let timer: ReturnType<typeof setTimeout> | undefined;
	if (lane === "observer") observerHoldActive = true;
	trace("provider.held", { lane, active: true });
	const finish = (reason: "stop" | "aborted") => {
		if (settled) return; settled = true; if (timer) clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
		const wasActive = lane === "observer" ? observerHoldActive : true; if (lane === "observer") observerHoldActive = false;
		trace(reason === "aborted" ? "provider.aborted" : "provider.released", { lane, wasActive });
		const output = assistant(model); output.stopReason = reason;
		stream.push({ type: "start", partial: output } as any); stream.push({ type: "done", reason, message: output } as any); stream.end();
	};
	const onAbort = () => finish("aborted");
	if (signal?.aborted) { queueMicrotask(onAbort); return stream; }
	signal?.addEventListener("abort", onAbort, { once: true });
	const poll = () => {
		if (settled) return;
		if (releaseWhen() || (existsSync(CONTROL) && readFileSync(CONTROL, "utf8").includes(`release:${lane}`))) finish("stop");
		else timer = setTimeout(poll, 10);
	};
	timer = setTimeout(poll, 0); return stream;
}

function streamSimple(model: any, context: any, options?: { signal?: AbortSignal }) {
	const tools = (context.tools ?? []).map((tool: any) => tool.name);
	const lane = tools.includes("record_observations") ? "observer" : tools.includes("record_reflections") ? "reflector" : "foreground";
	const toolResults = (context.messages ?? []).filter((message: any) => message.role === "toolResult").map((message: any) => ({ tool: message.toolName, text: (message.content ?? []).map((part: any) => part.text ?? "").join(" "), isError: message.isError }));
	const purpose = lane !== "foreground" ? lane : activeCompaction ? "native-summary" : "foreground-turn";
	trace("provider.call", { lane, purpose, tools, toolResults });
	if (lane === "reflector" && observerHoldActive) {
		reflectorCalledWhileObserverHeld = true;
		trace("reflector.call_while_observer_held", { observerHoldActive: true });
	}
	if (lane === "foreground") return result(model, { text: "NATIVE CONTROLLED SUMMARY" });
	if (SCENARIO === "hold" && lane === "observer") return held(model, lane, () => false, options?.signal);
	if (SCENARIO === "concurrent" && lane === "observer" && completedObserverJobs > 0 && toolResults.length === 0) {
		return held(model, lane, () => reflectorCalledWhileObserverHeld, options?.signal);
	}
	const validator = lane === "observer" ? "validate_source_entry_ids" : "validate_supporting_observation_ids";
	const recorder = lane === "observer" ? "record_observations" : "record_reflections";
	const validations = feedback(context, validator), recordings = feedback(context, recorder);
	const validId = lane === "observer" ? sourceIds(context).at(-1) : observationIds(context).at(-1);
	if (!validId) throw new Error(`${lane}: controlled provider found no valid id`);
	const terminalLane = SCENARIO === `terminal-${lane}`;
	if (terminalLane && recordings.length === 1) {
		const latest = toolResults.at(-1);
		if (latest?.tool === recorder && !latest.isError) {
			trace("terminal.first_record_accepted", { lane, feedback: latest.text });
			return result(model, { tool: validator, args: lane === "observer" ? { sourceEntryIds: [validId] } : { supportingObservationIds: [validId] }, stop: "length" });
		}
		if (latest?.tool === validator && latest.isError) {
			trace("terminal.length_refused", { lane });
			return result(model, { tool: validator, args: lane === "observer" ? { sourceEntryIds: [validId] } : { supportingObservationIds: [validId] } });
		}
		if (latest?.tool === validator && !latest.isError) {
			const correction = lane === "observer"
				? { observations: [{ timestamp: "2026-09-17 12:00", content: "Must not commit.", relevance: "high", sourceEntryIds: [validId] }] }
				: { reflections: [{ content: "Must not commit.", supportingObservationIds: [validId] }] };
			return result(model, { tool: recorder, args: correction });
		}
	}
	if (terminalLane && recordings.length >= 2) {
		const recorderResults = toolResults.filter((item) => item.tool === recorder);
		const validatorResults = toolResults.filter((item) => item.tool === validator);
		const finalRecorder = recorderResults.at(-1);
		const finalValidator = validatorResults.at(-1);
		if (!finalRecorder || finalRecorder.isError || !finalValidator || finalValidator.isError) {
			throw new Error(`${lane}: terminal correction was not accepted`);
		}
		trace("terminal.validation_consumed", { lane, feedback: finalValidator.text });
		trace("terminal.final_record_accepted", { lane, feedback: finalRecorder.text, recorderErrors: recorderResults.filter((item) => item.isError).length });
		trace("terminal.normal_stop", { lane });
		return result(model, { text: `${lane} normal stop after accepted correction` });
	}
	if (recordings.length > 0) {
		if (lane === "observer") completedObserverJobs++;
		return result(model, { text: `${lane} complete` });
	}
	if (validations.length === 0) {
		if (terminalLane) return result(model, { tool: validator, args: lane === "observer" ? { sourceEntryIds: [validId] } : { supportingObservationIds: [validId] } });
		if (SCENARIO === "schema") {
			const malformed = [{ sentinel: SCHEMA_SENTINEL }];
			return result(model, { tool: validator, args: lane === "observer" ? { sourceEntryIds: malformed } : { supportingObservationIds: malformed } });
		}
		return result(model, { tool: validator, args: lane === "observer" ? { sourceEntryIds: ["typo-source"] } : { supportingObservationIds: ["ffffffffffff"] } });
	}
	if (!validations.some((text) => /valid|allowed|recognized|source entr|observation/i.test(text) && !/invalid|not valid/i.test(text))) {
		return result(model, { tool: validator, args: lane === "observer" ? { sourceEntryIds: [validId] } : { supportingObservationIds: [validId] } });
	}
	const args = lane === "observer"
		? { observations: [{ timestamp: "2026-09-17 12:00", content: terminalLane ? "Must not commit." : `Native observation for ${validId}.`, relevance: "high", sourceEntryIds: [validId] }] }
		: { reflections: [{ content: terminalLane ? "Must not commit." : `Native reflection for ${validId}.`, supportingObservationIds: [validId] }] };
	return result(model, { tool: recorder, args });
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (event) => trace("host.session_start", { reason: event.reason }));
	pi.on("session_shutdown", () => trace("host.session_shutdown"));
	pi.on("session_before_compact", () => { activeCompaction = true; trace("compaction.bracket.begin"); });
	pi.on("session_compact", () => { trace("compaction.bracket.end", { outcome: "complete" }); activeCompaction = false; });
	pi.on("session_compact_failed", () => { trace("compaction.bracket.end", { outcome: "failed" }); activeCompaction = false; });
	pi.registerProvider("om-controlled", {
		api: "om-controlled-api", baseUrl: "http://127.0.0.1.invalid", apiKey: "offline-controlled-key",
		models: [{ id: "memory", name: "OM controlled memory", input: ["text"], reasoning: false, contextWindow: 200000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }],
		streamSimple,
	});
	pi.registerCommand("native:shutdown", { description: "exercise graceful host shutdown", handler: async (_args, ctx) => { trace("shutdown.requested"); ctx.shutdown(); } });
}
