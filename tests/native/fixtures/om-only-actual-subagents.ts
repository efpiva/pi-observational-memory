import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const trace = process.env.OM_EXTENSION_TRACE!;
const cwd = process.env.OM_ACTUAL_SUBAGENT_CWD!;
const marker = "CONTROLLED_ACTUAL_CHILD_MARKER";
function write(event: string, data: unknown): void {
  appendFileSync(trace, `${JSON.stringify({ source: "actual-subagents", at: Date.now(), tNs: process.hrtime.bigint().toString(), event, data })}\n`);
}

export default function actualSubagents(pi: ExtensionAPI): void {
  for (const event of ["subagents:ready", "subagents:started", "subagents:completed", "subagents:failed", "subagents:created"]) {
    pi.events.on(event, (data) => write(event, data));
  }
  pi.registerCommand("om-spawn-controlled-subagent", {
    description: "Spawn one controlled actual pi-subagents child",
    handler: async () => {
      const pingId = `ping-${Date.now()}`;
      const pingReply = new Promise((resolve) => {
        const off = pi.events.on(`subagents:rpc:ping:reply:${pingId}`, (data) => { off(); resolve(data); });
      });
      pi.events.emit("subagents:rpc:ping", { requestId: pingId });
      write("subagents:ping:reply", await pingReply);
      const requestId = `spawn-${Date.now()}`;
      const reply = new Promise<any>((resolve) => {
        const off = pi.events.on(`subagents:rpc:spawn:reply:${requestId}`, (data) => { off(); resolve(data); });
      });
      pi.events.emit("subagents:rpc:spawn", {
        requestId, type: "general-purpose", prompt: marker,
        options: { description: "controlled native composition", model: "om-probe/child", isBackground: true, isolated: true, inheritContext: false, maxTurns: 2, thinkingLevel: "off", cwd },
      });
      const envelope = await reply;
      write("subagents:spawn:reply", envelope);
      if (!envelope?.success || typeof envelope?.data?.id !== "string") throw new Error(`bad spawn reply: ${JSON.stringify(envelope)}`);
    },
  });
}
