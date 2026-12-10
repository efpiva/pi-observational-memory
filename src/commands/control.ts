import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { retryMemoryCoordinator, stopMemoryCoordinator } from "../coordinator.js";
import type { Runtime } from "../runtime.js";

function currentIdentity(runtime: Runtime, ctx: Pick<ExtensionCommandContext, "sessionManager">) {
	try {
		const sessionId = ctx.sessionManager.getSessionId?.() ?? ctx.sessionManager.getSessionFile?.();
		return sessionId ? { generation: runtime.compactionPolicy.generation, sessionId, sessionFile: ctx.sessionManager.getSessionFile?.() } : undefined;
	} catch { return undefined; }
}

function notify(ctx: Pick<ExtensionCommandContext, "hasUI" | "ui">, message: string, level: "info" | "warning"): void {
	try {
		if (ctx.hasUI) ctx.ui.notify(message, level);
		else console.warn(message);
	} catch {
		try { console.warn(message); } catch { /* diagnostics cannot affect control state */ }
	}
}

export function registerControlCommands(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:disable", {
		description: "Disable OM compaction for this runtime and allow native compaction",
		handler: async (_args, ctx) => {
			runtime.compactionPolicy.disable();
			stopMemoryCoordinator(runtime, "OM explicitly disabled");
			runtime.compactionPolicy.disarmDisabledIfDrained(ctx);
			notify(ctx, "Observational memory disabled for this runtime. Native compaction is allowed after outstanding work drains.", "warning");
		},
	});
	pi.registerCommand("om:enable", {
		description: "Enable OM compaction after native work has settled",
		handler: async (_args, ctx) => {
			runtime.compactionPolicy.disarmDisabledIfDrained(ctx);
			if (!runtime.compactionPolicy.canEnable(ctx)) {
				notify(ctx, "Observational memory remains disabled: native compaction or retained input is still unsettled.", "warning");
				return;
			}
			const identity = currentIdentity(runtime, ctx);
			if (!identity) { notify(ctx, "Observational memory remains disabled: session identity is unavailable.", "warning"); return; }
			runtime.compactionPolicy.enable(identity);
			retryMemoryCoordinator(pi, runtime, ctx);
			notify(ctx, "Observational memory enabled for this runtime.", "info");
		},
	});
	pi.registerCommand("om:retry", {
		description: "Retry one blocked OM flush",
		handler: async (_args, ctx) => {
			if (!runtime.compactionPolicy.enabled) { notify(ctx, "Observational memory is disabled; enable it before retrying.", "warning"); return; }
			runtime.compactionPolicy.rearmRecovery();
			retryMemoryCoordinator(pi, runtime, ctx);
		},
	});
}
