import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const TRANSFORM_MARKER = "SYNTHETIC_PRECEDING_CONTEXT_TRANSFORM";

export default function transform(pi: ExtensionAPI): void {
  pi.on("context", (event) => ({
    messages: [
      { role: "user", content: TRANSFORM_MARKER, timestamp: Date.now() },
      ...event.messages,
    ],
  }));
}
