import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
import { Type } from "typebox";

let streamRequestId = 0;

function log(event: string, data: Record<string, unknown>): void {
  appendFileSync(
    process.env.OM_EXTENSION_TRACE!,
    `${JSON.stringify({
      source: "provider",
      at: Date.now(),
      tNs: process.hrtime.bigint().toString(),
      event,
      ...data,
    })}\n`,
  );
}

function assistant(model: any, action: any): any {
  const measuredInput = action.measuredInput ?? 1;
  const cacheRead = model.id === "worker" ? Math.min(8, measuredInput) : 0;
  const cacheWrite = model.id === "worker" ? Math.min(4, Math.max(0, measuredInput - 8)) : 0;
  const input = measuredInput - cacheRead - cacheWrite;
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    responseId: action.responseId,
    usage: {
      input,
      output: 1,
      cacheRead,
      cacheWrite,
      totalTokens: measuredInput + 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function responseEvents(model: any, action: any, lane: string): any {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(async () => {
    const message = assistant(model, action);
    stream.push({ type: "start", partial: message } as any);

    if (action.terminalError) {
      message.stopReason = "error";
      message.errorMessage = action.terminalError;
      await log("provider.usage_terminal", { lane, responseId: message.responseId, finalStopReason: message.stopReason, usage: message.usage });
      stream.push({ type: "error", reason: "error", error: message } as any);
    } else if (action.tool) {
      const toolCall = {
        type: "toolCall",
        id: `probe-${Date.now()}`,
        name: action.tool,
        arguments: action.args,
      };
      message.content.push(toolCall);
      stream.push({ type: "toolcall_start", contentIndex: 0, partial: message } as any);
      stream.push({
        type: "toolcall_delta",
        contentIndex: 0,
        delta: JSON.stringify(action.args),
        partial: message,
      } as any);
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message } as any);
      message.stopReason = "toolUse";
      await log("provider.usage_terminal", { lane, responseId: message.responseId, finalStopReason: message.stopReason, usage: message.usage });
      stream.push({ type: "done", reason: "toolUse", message } as any);
    } else {
      const text = { type: "text", text: action.text ?? "PROBE FOREGROUND RESPONSE" };
      message.content.push(text);
      stream.push({ type: "text_start", contentIndex: 0, partial: message } as any);
      stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial: message } as any);
      stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: message } as any);
      message.stopReason = action.stop ?? "stop";
      await log("provider.usage_terminal", { lane, responseId: message.responseId, finalStopReason: message.stopReason, usage: message.usage });
      stream.push({ type: "done", reason: message.stopReason, message } as any);
    }
    stream.end();
  });
  return stream;
}

function streamSimple(model: any, context: any, options: any = {}): any {
  const streamId = ++streamRequestId;
  const tools = context.tools ?? [];
  const toolNames = tools.map((tool: any) => tool.name);
  const lane = toolNames.includes("record_observations")
    ? "observer"
    : toolNames.includes("record_reflections")
      ? "reflector"
      : toolNames.includes("drop_observations")
        ? "dropper"
        : "foreground";
  const purpose =
    lane !== "foreground"
      ? lane
      : String(context.systemPrompt ?? "").startsWith("You are a context summarization assistant.")
        ? "native-summary"
        : "foreground-turn";
  const body = {
    lane,
    purpose,
    tools,
    messages: context.messages,
    systemPrompt: context.systemPrompt,
    outputAllowance: options.maxTokens ?? model.maxTokens,
    model: { id: model.id, provider: model.provider, contextWindow: model.contextWindow, maxTokens: model.maxTokens },
    signalInitiallyAborted: options.signal?.aborted === true,
  };

  log("provider.stream_entry", {
    lane,
    purpose,
    signalInitiallyAborted: body.signalInitiallyAborted,
  });

  const stream = createAssistantMessageEventStream();
  void (async () => {
    try {
      const response = await fetch(`${process.env.OM_PROBE_URL}/provider`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: options.signal,
      });
      if (!response.ok) throw new Error(`probe HTTP ${response.status}: ${await response.text()}`);
      const action = await response.json();
      log("provider.http_result", { lane, purpose, measuredInput: action.measuredInput });
      for await (const event of responseEvents(model, action, lane) as any) {
        stream.push(event);
      }
      stream.end();
    } catch (error) {
      log("provider.transport_error", {
        lane,
        purpose,
        aborted: options.signal?.aborted === true,
        error: String(error),
      });
      const message = assistant(model, { measuredInput: Math.ceil(JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages ?? [], tools }).length / 4), responseId: `usage-transport-${streamId}` });
      message.stopReason = options.signal?.aborted ? "aborted" : "error";
      message.errorMessage = String(error);
      stream.push({ type: "start", partial: message } as any);
      await log("provider.usage_terminal", { lane, responseId: message.responseId, finalStopReason: message.stopReason, usage: message.usage });
      stream.push({ type: "error", reason: message.stopReason, error: message } as any);
      stream.end();
    }
  })();
  return stream;
}

export default function registerProvider(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "probe_no_effect",
    label: "Probe no-effect tool",
    description: "Returns a deterministic result without side effects.",
    parameters: Type.Object({}),
    async execute(toolCallId) {
      log("probe_tool.execute", { toolCallId });
      return {
        content: [{ type: "text", text: "PROBE_NO_EFFECT_COMPLETE" }],
        details: { noEffect: true },
      };
    },
  });

  const shared = {
    api: "om-probe-api",
    provider: "om-probe",
    input: ["text", "image"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  pi.registerProvider("om-probe", {
    api: "om-probe-api",
    baseUrl: "http://127.0.0.1",
    apiKey: "probe",
    models: [
      { ...shared, id: "foreground", name: "foreground", contextWindow: 40000, maxTokens: 1024 },
      { ...shared, id: "worker", name: "worker", contextWindow: 50000, maxTokens: 2048 },
      { ...shared, id: "child", name: "child", contextWindow: 120000, maxTokens: 2048 },
    ],
    streamSimple,
  });
}
