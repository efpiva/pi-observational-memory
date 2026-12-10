import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const releaseKey = Symbol.for("om-only:settlement-hold-release");

export default function settlementHold(pi: ExtensionAPI): void {
	pi.on("session_compact", async (event) => {
		if (event.reason !== "manual") return;
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		(globalThis as Record<symbol, unknown>)[releaseKey] = release;
		appendFileSync(process.env.OM_EXTENSION_TRACE!, `${JSON.stringify({
			source: "settlement-hold",
			at: Date.now(),
			tNs: process.hrtime.bigint().toString(),
			event: "probe.settlement_hold.enter",
		})}\n`);
		await held;
		delete (globalThis as Record<symbol, unknown>)[releaseKey];
	});
}
