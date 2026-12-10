import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../runtime.js";
import type { Entry } from "../session-ledger/index.js";
import { deriveMemoryStatus, renderStatusWidget } from "./status.js";

type StatusContext = {
	cwd: string;
	hasUI?: boolean;
	model?: { contextWindow?: number };
	sessionManager: { getBranch(): Entry[] };
	ui?: {
		setWidget(name: string, lines: string[] | undefined, options?: { placement: "belowEditor" }): void;
		notify(message: string, level?: "info" | "warning" | "error"): void;
	};
};

function hasArguments(args: unknown): boolean {
	if (Array.isArray(args)) return args.length > 0;
	if (typeof args === "string") return args.trim().length > 0;
	return args !== undefined && args !== null;
}

export function registerStatusBarCommand(pi: ExtensionAPI, runtime: Runtime): void {
	let latestContext: StatusContext | undefined;
	let presenterActive = true;

	const refresh = (ctx: StatusContext | undefined = latestContext): void => {
		if (!presenterActive) return;
		if (ctx) latestContext = ctx;
		if (!ctx?.hasUI || !ctx.ui) return;
		try {
			runtime.ensureConfig(ctx.cwd);
			if (!runtime.statusBarVisible) {
				ctx.ui.setWidget("om", undefined);
				return;
			}
			const entries = ctx.sessionManager.getBranch();
			const contextWindow = typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
			ctx.ui.setWidget("om", renderStatusWidget(deriveMemoryStatus(entries, runtime, contextWindow)), { placement: "belowEditor" });
		} catch {
			// Presentation must never affect memory work or compaction.
		}
	};

	const previousPresentation = runtime.onMemoryStateChange;
	runtime.onMemoryStateChange = () => {
		try { previousPresentation?.(); } catch { /* presentation callbacks are isolated */ }
		refresh();
	};
	runtime.compactionPolicy.setPresentationCallback(() => runtime.onMemoryStateChange?.());

	const capture = (_event: unknown, ctx: StatusContext) => refresh(ctx);
	pi.on("session_start", (_event: unknown, ctx: StatusContext) => {
		presenterActive = true;
		refresh(ctx);
	});
	pi.on("session_tree", capture);
	pi.on("turn_end", capture);
	pi.on("agent_settled", capture);
	pi.on("session_compact", capture);
	pi.on("session_shutdown", () => {
		presenterActive = false;
		const staleContext = latestContext;
		latestContext = undefined;
		try { staleContext?.ui?.setWidget("om", undefined); } catch { /* best-effort cleanup */ }
	});

	pi.registerCommand("om:status-bar", {
		description: "Toggle the observational memory status widget",
		handler: async (args, ctx: StatusContext) => {
			if (hasArguments(args)) {
				ctx.ui?.notify("Usage: /om:status-bar", "info");
				return;
			}
			if (!ctx.hasUI || !ctx.ui) {
				try { console.error("Observational memory status bar requires an interactive UI."); } catch { /* best-effort diagnostic */ }
				return;
			}
			runtime.ensureConfig(ctx.cwd);
			presenterActive = true;
			latestContext = ctx;
			runtime.statusBarVisible = !runtime.statusBarVisible;
			refresh(ctx);
		},
	});
}
