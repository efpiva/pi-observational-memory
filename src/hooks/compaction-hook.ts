import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

import { captureCompactionTarget, isCompactionTargetCurrent, type CompactionOffer, type CompactionIdentity } from "../compaction-proof.js";
import { assessCompactionReadiness, PAUSE_REASONS, type HoldLease } from "../compaction-policy.js";
import { wakeMemoryCoordinator } from "../coordinator.js";
import type { Runtime } from "../runtime.js";
import type { Entry } from "../session-ledger/index.js";

type SessionBeforeCompactResult = { cancel?: boolean; compaction?: { summary: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown } };
const DEFAULT_OBSERVATIONS_POOL_MAX_TOKENS = 20_000;

function observationsPoolMaxTokens(runtime: Runtime): number {
	const value = (runtime.config as { observationsPoolMaxTokens?: unknown }).observationsPoolMaxTokens;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_OBSERVATIONS_POOL_MAX_TOKENS;
}
function identity(runtime: Runtime, ctx: ExtensionContext): CompactionIdentity | undefined {
	try { const sessionId = ctx.sessionManager.getSessionId?.() ?? ctx.sessionManager.getSessionFile?.(); return sessionId ? { generation: runtime.compactionPolicy.generation, sessionId, sessionFile: ctx.sessionManager.getSessionFile?.() } : undefined; } catch { return undefined; }
}
function notify(ctx: ExtensionContext, reason: string): void {
	try { if (ctx.hasUI) ctx.ui.notify(`Observational memory paused: ${reason}`, "warning"); } catch { /* presentation is best effort */ }
}

export function registerCompactionHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx: ExtensionContext): Promise<SessionBeforeCompactResult | void> => {
		const policy = runtime.compactionPolicy;
		if (!policy.enabled) return;
		let owner: symbol | undefined;
		let offer: CompactionOffer | undefined;
		let hookLease: HoldLease | undefined;
		let safetyLease: HoldLease | undefined;
		let coordinatorWoken = false;
		let lastNotifiedReason: string | undefined;
		try {
			const originalEntries = event.branchEntries as Entry[];
			const preparedDecision = {
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				priorCompactionId: [...originalEntries].reverse().find((entry) => entry.type === "compaction")?.id,
			} as Parameters<Runtime["recordCurrentProactiveCompactionDecision"]>[0];
			runtime.recordCurrentProactiveCompactionDecision(preparedDecision);
			runtime.ensureConfig(ctx.cwd);
			const originalIdentity = identity(runtime, ctx);
			if (!originalIdentity) { safetyLease = policy.acquireSafetyDebt(PAUSE_REASONS.identity); notify(ctx, PAUSE_REASONS.identity); return { cancel: true }; }
			owner = policy.captureRequired(originalIdentity, originalEntries, event.preparation.firstKeptEntryId, event.preparation.tokensBefore);
			if (!owner) { safetyLease = policy.acquireSafetyDebt(PAUSE_REASONS.boundary); notify(ctx, PAUSE_REASONS.boundary); return { cancel: true }; }
			hookLease = policy.acquireHold("hook");
			runtime.compactHookInFlight = true;
			for (;;) {
				if (!policy.enabled) {
					const disabledIdentity = identity(runtime, ctx);
					let disabledEntries: Entry[] | undefined;
					try { disabledEntries = [...(ctx.sessionManager.getBranch() as Entry[])]; } catch { disabledEntries = undefined; }
					const target = policy.requiredTarget(owner);
					if (!target || !disabledIdentity || !disabledEntries || !isCompactionTargetCurrent(target, disabledIdentity, disabledEntries)) return { cancel: true };
					policy.release(owner); return;
				}
				if (event.signal.aborted) return { cancel: true };
				const currentIdentity = identity(runtime, ctx);
				let entries: Entry[] | undefined;
				try { entries = [...(ctx.sessionManager.getBranch() as Entry[])]; } catch { entries = undefined; }
				const readiness = assessCompactionReadiness({
					target: policy.requiredTarget(owner)!, identity: currentIdentity, entries,
					observerPhase: runtime.memory.observer.lastError
						? "blocked"
						: !coordinatorWoken && !runtime.config.passive && runtime.memory.observer.phase === "idle"
							? "available"
							: runtime.memory.pumpScheduled ? "scheduled" : runtime.memory.observer.phase,
					passive: runtime.config.passive, observationsPoolMaxTokens: observationsPoolMaxTokens(runtime),
				});
				policy.updateAssessment(owner, readiness);
				if (readiness.mode === "paused") {
					preparedDecision.reason = readiness.reason === PAUSE_REASONS.boundary ? "missing discard boundary"
						: readiness.reason === PAUSE_REASONS.crossing ? "projection omits observations from discarded source history"
						: readiness.reason === PAUSE_REASONS.empty ? "OM projection is empty"
						: "observation coverage incomplete through the prepared discard boundary";
					if (lastNotifiedReason !== readiness.reason) {
						lastNotifiedReason = readiness.reason;
						notify(ctx, readiness.reason);
					}
				}
				if (readiness.mode !== "ready") {
					// One attempt owns at most one final-tail wake. Rechecks never schedule work.
					if (readiness.mode === "catching-up" && !coordinatorWoken) {
						coordinatorWoken = true;
						wakeMemoryCoordinator(pi, runtime, ctx, "settled");
					}
					const revision = policy.currentRevision(); await policy.waitForChange(revision, event.signal); continue;
				}
				if (!entries || !currentIdentity) continue;
				const offerTarget = captureCompactionTarget(currentIdentity, entries, event.preparation.firstKeptEntryId, event.preparation.tokensBefore);
				if (!offerTarget) { policy.updateAssessment(owner, { mode: "paused", reason: PAUSE_REASONS.boundary }); continue; }
				offer = { target: offerTarget, result: { summary: readiness.summary, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, details: readiness.details }, failed: false };
				policy.recordOffer(offer);
				return { compaction: offer.result };
			}
		} catch {
			if (offer) policy.failOffer(offer);
			if (owner) policy.updateAssessment(owner, { mode: "paused", reason: PAUSE_REASONS.failure });
			else if (!safetyLease) safetyLease = policy.acquireSafetyDebt(PAUSE_REASONS.failure);
			notify(ctx, PAUSE_REASONS.failure);
			return { cancel: true };
		} finally {
			if (hookLease) policy.releaseHold(hookLease);
			// Safety debt intentionally survives this attempt. R2 owns its retained-admission handoff.
			runtime.compactHookInFlight = policy.activeHookCount() > 0;
		}
	});
}
