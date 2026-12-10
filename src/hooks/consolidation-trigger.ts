import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { stopMemoryCoordinator, wakeMemoryCoordinator, type MemoryWakeReason } from "../coordinator.js";
import type { MemoryContext } from "../memory-work.js";
import type { Runtime } from "../runtime.js";

export function registerConsolidationTrigger(pi: ExtensionAPI, runtime: Runtime): void {
	const wake = (reason: MemoryWakeReason) => (_event: unknown, ctx: MemoryContext) => {
		runtime.ensureConfig(ctx.cwd);
		if (reason === "startup") {
			try {
				const sessionId = ctx.sessionManager.getSessionId?.() ?? ctx.sessionManager.getSessionFile?.();
				if (sessionId) runtime.compactionPolicy.start({ generation: runtime.compactionPolicy.generation, sessionId, sessionFile: ctx.sessionManager.getSessionFile?.() });
			} catch { runtime.compactionPolicy.pause("current session identity is unavailable"); }
		}
		wakeMemoryCoordinator(pi, runtime, ctx, reason);
	};
	const stop = (reason: string) => () => {
		if (runtime.compactionPolicy.hasHeldWork()) return;
		stopMemoryCoordinator(runtime, reason);
		runtime.compactionPolicy.stop();
	};

	pi.on("session_start", wake("startup"));
	pi.on("agent_start", wake("activity"));
	pi.on("turn_end", wake("activity"));
	pi.on("agent_settled", (event, ctx: MemoryContext) => {
		try {
			wake("settled")(event, ctx);
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.")) return;
			throw error;
		}
	});
	pi.on("session_shutdown", stop("session shutdown"));
	pi.on("session_before_switch", stop("session switch"));
	pi.on("session_before_fork", stop("session fork"));
	pi.on("session_before_tree", stop("session tree replacement"));
	pi.on("session_tree", (_event, ctx: MemoryContext) => {
		stopMemoryCoordinator(runtime, "session tree replacement");
		runtime.ensureConfig(ctx.cwd);
		try {
			const sessionId = ctx.sessionManager.getSessionId?.() ?? ctx.sessionManager.getSessionFile?.();
			if (sessionId) runtime.compactionPolicy.start({
				generation: runtime.compactionPolicy.generation,
				sessionId,
				sessionFile: ctx.sessionManager.getSessionFile?.(),
			});
		} catch {
			runtime.compactionPolicy.pause("current session identity is unavailable");
		}
		wakeMemoryCoordinator(pi, runtime, ctx, "startup");
	});
}
