import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function log(event: string, data: Record<string, unknown> = {}): void {
  appendFileSync(process.env.OM_EXTENSION_TRACE!, `${JSON.stringify({ source: "later-veto", at: Date.now(), tNs: process.hrtime.bigint().toString(), event, ...data })}\n`);
}

export default function lifecycleVeto(pi: ExtensionAPI): void {
  pi.on("session_before_switch", () => {
    log("later-veto.switch");
    return { cancel: true };
  });
  pi.on("session_before_fork", () => {
    log("later-veto.fork");
    return { cancel: true };
  });
  pi.on("session_before_tree", () => {
    log("later-veto.tree");
    return { cancel: true };
  });
}
