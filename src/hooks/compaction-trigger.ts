import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { findNewCompactionEntry, type CompactionResultView } from "../compaction-proof.js";
import { resolveCompactAfterTokens } from "../config.js";
import type { MemoryContext } from "../memory-work.js";
import {
	isMemoryDetails,
	isSourceEntry,
	latestCoverageIndex,
	OM_OBSERVATIONS_RECORDED,
	rawTokensSinceLastCompaction,
	type Entry,
} from "../session-ledger/index.js";
import type { Runtime } from "../runtime.js";

function sessionIdentity(ctx: MemoryContext): { id?: string; file?: string } {
	return {
		id: ctx.sessionManager.getSessionId?.() ?? ctx.sessionManager.getSessionFile?.(),
		file: ctx.sessionManager.getSessionFile?.(),
	};
}

function latestCompactionId(entries: Entry[]): string | undefined {
	return [...entries].reverse().find((entry) => entry.type === "compaction")?.id;
}

function completionMessage(runtime: Runtime, owner: symbol, entries: Entry[], result: CompactionResultView | undefined): string {
	const attempt = runtime.proactiveCompactionAttempt;
	if (!result || !attempt || attempt.owner !== owner) return "Observational memory: compaction complete: origin unverified";
	const saved = findNewCompactionEntry(entries, attempt.priorEntryIds, result);
	if (!saved) return "Observational memory: compaction complete: origin unverified";
	if (saved.fromHook === true && isMemoryDetails(saved.details)) return "Observational memory: OM compaction complete";
	if (saved.fromHook === true) return "Observational memory: other-extension compaction complete";
	if (saved.fromHook !== false) return "Observational memory: compaction complete: origin unverified";
	const decision = attempt.decision;
	const reason = !attempt.decisionAmbiguous
		&& decision?.firstKeptEntryId === result.firstKeptEntryId
		&& decision.tokensBefore === result.tokensBefore
		&& decision.priorCompactionId === attempt.priorCompactionId
		? decision.reason
		: undefined;
	return `Observational memory: native fallback compaction complete: ${reason ?? "reason unavailable for this attempt"}`;
}

function sourceFrontier(entries: Entry[]): { id: string; index: number } | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (isSourceEntry(entries[index])) return { id: entries[index].id, index };
	}
	return undefined;
}

function thresholdFor(runtime: Runtime, ctx: MemoryContext): number {
	const contextWindow = typeof (ctx.model as { contextWindow?: unknown } | undefined)?.contextWindow === "number"
		? (ctx.model as { contextWindow: number }).contextWindow
		: undefined;
	return resolveCompactAfterTokens(runtime.config, contextWindow);
}

function notify(ctx: MemoryContext, message: string, level: "info" | "error"): void {
	if (!ctx.hasUI) return;
	try { ctx.ui.notify(message, level); } catch { /* presentation cannot affect compaction */ }
}

function currentAttemptContext(runtime: Runtime, owner: symbol): MemoryContext | undefined {
	const attempt = runtime.proactiveCompactionAttempt;
	const memory = runtime.memory;
	const ctx = memory.ctx;
	if (
		!runtime.isProactiveCompactionOwner(owner)
		|| !attempt
		|| attempt.owner !== owner
		|| memory.stopped
		|| attempt.generation !== memory.generation
		|| attempt.sessionId !== memory.sessionId
		|| attempt.sessionFile !== memory.sessionFile
		|| !ctx
	) return undefined;
	try {
		const identity = sessionIdentity(ctx);
		return identity.id === attempt.sessionId && identity.file === attempt.sessionFile ? ctx : undefined;
	} catch {
		return undefined;
	}
}

function discardStaleAttempt(runtime: Runtime, owner: symbol): void {
	runtime.finishProactiveCompaction(owner);
}

export function maybeRequestProactiveCompaction(runtime: Runtime, wakeCtx: MemoryContext): void {
	const memory = runtime.memory;
	const ctx = memory.ctx;
	if (
		runtime.config.passive
		|| runtime.compactInFlight
		|| memory.stopped
		|| !ctx
		|| ctx !== wakeCtx
		|| sessionIdentity(ctx).id !== memory.sessionId
		|| sessionIdentity(ctx).file !== memory.sessionFile
		|| !ctx.isIdle()
	) return;
	const entries = ctx.sessionManager.getBranch?.() as Entry[] | undefined;
	if (!entries) return;
	const threshold = thresholdFor(runtime, ctx);
	const progress = rawTokensSinceLastCompaction(entries);
	if (progress < threshold) return;
	const expectedSessionId = sessionIdentity(ctx).id;
	const frontier = sourceFrontier(entries);
	if (!expectedSessionId || !frontier) return;
	if (latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED) < frontier.index) return;
	const loopFence = runtime.lastSuccessfulProactiveCompaction;
	if (loopFence?.sessionId === expectedSessionId) {
		const fencedFrontierIndex = entries.findIndex((entry) => entry.id === loopFence.sourceFrontierId);
		if (fencedFrontierIndex < 0) {
			runtime.lastSuccessfulProactiveCompaction = undefined;
		} else if (!entries.slice(fencedFrontierIndex + 1).some(isSourceEntry)) {
			return;
		}
	}

	const expectedGeneration = memory.generation;
	const expectedSessionFile = memory.sessionFile;
	const expectedCompactionId = latestCompactionId(entries);
	const capturedIds = entries.map((entry) => entry.id);
	const owner = runtime.beginProactiveCompaction(expectedSessionId, frontier.id);
	if (!owner) return;
	notify(ctx, `Observational memory: compaction threshold reached (~${progress.toLocaleString()} estimated source tokens); triggering compaction`, "info");

	setTimeout(() => {
		try {
			if (!runtime.isProactiveCompactionOwner(owner)) return;
			const currentMemory = runtime.memory;
			const currentCtx = currentMemory.ctx;
			if (
				currentMemory.stopped
				|| currentMemory.generation !== expectedGeneration
				|| currentMemory.sessionId !== expectedSessionId
				|| currentMemory.sessionFile !== expectedSessionFile
				|| !currentCtx
				|| sessionIdentity(currentCtx).id !== expectedSessionId
				|| sessionIdentity(currentCtx).file !== expectedSessionFile
			) {
				runtime.finishProactiveCompaction(owner);
				return;
			}
			const current = currentCtx.sessionManager.getBranch?.() as Entry[] | undefined;
			const currentFrontier = current ? sourceFrontier(current) : undefined;
			const prefixMatches = current !== undefined && capturedIds.every((id, index) => current[index]?.id === id);
			if (
				!current
				|| !prefixMatches
				|| currentFrontier?.id !== frontier.id
				|| latestCompactionId(current) !== expectedCompactionId
				|| !currentCtx.isIdle()
			) {
				if (runtime.finishProactiveCompaction(owner)) {
					notify(currentCtx, "Observational memory: compaction deferred — agent became busy before compaction", "info");
				}
				return;
			}
			if (rawTokensSinceLastCompaction(current) < threshold) {
				if (runtime.finishProactiveCompaction(owner)) {
					notify(currentCtx, "Observational memory: compaction skipped — another compaction already ran before deferred compaction", "info");
				}
				return;
			}
			if (latestCoverageIndex(current, OM_OBSERVATIONS_RECORDED) < currentFrontier.index) {
				runtime.finishProactiveCompaction(owner);
				return;
			}
			if (!runtime.prepareProactiveCompactionAttempt(owner, current.map((entry) => entry.id), expectedCompactionId)) return;
			currentCtx.compact({
				onComplete: (result?: CompactionResultView) => {
					let callbackCtx = currentAttemptContext(runtime, owner);
					if (!callbackCtx) {
						discardStaleAttempt(runtime, owner);
						return;
					}
					let message = "Observational memory: compaction complete: origin unverified";
					try {
						const completionEntries = callbackCtx.sessionManager.getBranch?.() as Entry[] | undefined;
						if (completionEntries) message = completionMessage(runtime, owner, completionEntries, result);
					} catch {
						// The compaction is already persisted. Origin inspection is diagnostic only.
					}
					callbackCtx = currentAttemptContext(runtime, owner);
					if (!callbackCtx) {
						discardStaleAttempt(runtime, owner);
						return;
					}
					if (!runtime.finishProactiveCompaction(owner, true)) return;
					notify(callbackCtx, message, "info");
				},
				onError: (error) => {
					const callbackCtx = currentAttemptContext(runtime, owner);
					if (!callbackCtx) {
						discardStaleAttempt(runtime, owner);
						return;
					}
					if (!runtime.finishProactiveCompaction(owner)) return;
					if (error.message !== "Compaction cancelled") notify(callbackCtx, `Observational memory: ${error.message}`, "error");
				},
			});
		} catch (error) {
			if (!runtime.finishProactiveCompaction(owner)) return;
			const currentCtx = runtime.memory.ctx;
			if (currentCtx) notify(currentCtx, `Observational memory: compact threw: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}, 0);
}

export function registerCompactionTrigger(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("agent_settled", (_event, ctx: MemoryContext) => {
		try {
			runtime.ensureConfig(ctx.cwd);
			maybeRequestProactiveCompaction(runtime, ctx);
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.")) return;
			throw error;
		}
	});
	runtime.onMemoryProgress = (ctx) => maybeRequestProactiveCompaction(runtime, ctx);
}
