import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { assessCompactionReadiness, PAUSE_REASONS, type HoldLease } from "../compaction-policy.js";
import type { CompactionIdentity } from "../compaction-proof.js";
import type { Runtime } from "../runtime.js";
import type { Entry } from "../session-ledger/index.js";

function identity(runtime: Runtime, ctx: Pick<ExtensionContext, "sessionManager">): CompactionIdentity | undefined {
	try {
		const sessionId = ctx.sessionManager.getSessionId?.() ?? ctx.sessionManager.getSessionFile?.();
		return sessionId
			? { generation: runtime.compactionPolicy.generation, sessionId, sessionFile: ctx.sessionManager.getSessionFile?.() }
			: undefined;
	} catch {
		return undefined;
	}
}

function branch(ctx: Pick<ExtensionContext, "sessionManager">): Entry[] | undefined {
	try {
		return [...(ctx.sessionManager.getBranch() as Entry[])];
	} catch {
		return undefined;
	}
}

function sameScope(runtime: Runtime, ctx: Pick<ExtensionContext, "sessionManager">, generation: number, expected: CompactionIdentity): boolean {
	if (runtime.compactionPolicy.generation !== generation) return false;
	const current = identity(runtime, ctx);
	return current?.sessionId === expected.sessionId && current.sessionFile === expected.sessionFile;
}

function notifyRefusal(ctx: ExtensionContext): void {
	const message = "Observational memory is holding unfinished compaction or input work. Finish or recover it, or disable OM and let native work drain, then retry.";
	try {
		if (ctx.hasUI) ctx.ui.notify(message, "warning");
		else console.warn(message);
	} catch {
		try { console.warn(message); } catch { /* diagnostics cannot affect admission */ }
	}
}

function poolMax(runtime: Runtime): number {
	const value = (runtime.config as { observationsPoolMaxTokens?: unknown }).observationsPoolMaxTokens;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 20_000;
}

export function registerCompactionAdmission(pi: ExtensionAPI, runtime: Runtime): void {
	const policy = runtime.compactionPolicy;
	const refresh = (): void => {
		try {
			if (!policy.enabled) return;
			const ctx = runtime.memory.ctx;
			const currentIdentity = ctx ? identity(runtime, ctx as ExtensionContext) : undefined;
			const entries = ctx ? branch(ctx as ExtensionContext) : undefined;
			for (const [owner, target] of policy.required) {
				policy.updateAssessment(owner, assessCompactionReadiness({
					target,
					identity: currentIdentity,
					entries,
					observerPhase: runtime.memory.observer.lastError ? "blocked" : runtime.memory.pumpScheduled ? "scheduled" : runtime.memory.observer.phase,
					passive: runtime.config.passive,
					observationsPoolMaxTokens: poolMax(runtime),
				}));
			}
		} catch {
			// The owning hook/context assessment remains fail closed.
		}
	};

	runtime.onMemoryWorkStateChange = () => {
		refresh();
		policy.pulse();
	};

	const refuseHeld = (_event: unknown, ctx: ExtensionContext) => {
		if (!policy.hasHeldWork()) return;
		notifyRefusal(ctx);
		return { cancel: true };
	};
	pi.on("session_before_switch", refuseHeld);
	pi.on("session_before_fork", refuseHeld);
	pi.on("session_before_tree", refuseHeld);

	pi.on("agent_start", () => {
		policy.nativeStarted();
		refresh();
	});
	pi.on("agent_settled", (_event, ctx) => {
		policy.disarmDisabledIfDrained(ctx);
		refresh();
		policy.pulse();
	});

	pi.on("context", async (event: ContextEvent, ctx: ExtensionContext) => {
		if (!policy.enabled || policy.snapshot().mode !== "paused") return;
		const capturedGeneration = policy.generation;
		let capturedSignal: AbortSignal;
		try {
			const signal = ctx.signal;
			if (!signal || typeof signal.aborted !== "boolean") throw new Error("signal unavailable");
			capturedSignal = signal;
		} catch {
			policy.acquireSafetyDebt(PAUSE_REASONS.context);
			await new Promise<void>(() => {});
			return;
		}
		const lease = policy.acquireHold("context");
		try {
			for (;;) {
				if (capturedSignal.aborted) return { messages: event.messages };
				if (policy.generation !== capturedGeneration) {
					await new Promise<void>((resolve) => capturedSignal.addEventListener("abort", () => resolve(), { once: true }));
					return { messages: event.messages };
				}
				refresh();
				if (!policy.enabled || policy.snapshot().mode !== "paused") return { messages: event.messages };
				const revision = policy.currentRevision();
				await policy.waitForChange(revision, capturedSignal);
			}
		} finally {
			policy.releaseHold(lease);
		}
	});

	pi.on("session_compact", (_event, ctx) => {
		const currentIdentity = identity(runtime, ctx);
		const entries = branch(ctx);
		if (!currentIdentity || !entries) {
			policy.pause(PAUSE_REASONS.publication);
			return;
		}
		policy.refreshOfferPublications(currentIdentity, entries);
		for (const [owner, required] of [...policy.required]) {
			if (policy.verify(required, currentIdentity, entries)) policy.release(owner);
		}
		policy.completeRecovery(currentIdentity);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		const capturedGeneration = policy.generation;
		const capturedIdentity = identity(runtime, ctx);
		if (!capturedIdentity) {
			policy.acquireSafetyDebt(PAUSE_REASONS.identity);
			return await new Promise<void>(() => {});
		}
		const lease = policy.acquireHold("retained");
		let handedOff = false;
		let cancellationSignal: AbortSignal | undefined;
		try {
			for (;;) {
				if (!sameScope(runtime, ctx, capturedGeneration, capturedIdentity)) return await new Promise<void>(() => {});
				if (cancellationSignal?.aborted) return;

				const currentIdentity = identity(runtime, ctx);
				const entries = branch(ctx);
				if (policy.enabled) {
					if (!currentIdentity || !entries) policy.pause(PAUSE_REASONS.publication);
					else {
						policy.refreshOfferPublications(currentIdentity, entries);
						for (const [owner, required] of [...policy.required]) {
							if (policy.verify(required, currentIdentity, entries)) policy.release(owner);
						}
					}
				}

				const idle = policy.safeIdle(ctx);
				if (!policy.enabled) policy.disarmDisabledIfDrained(ctx);
				if (idle && !cancellationSignal) {
					try { cancellationSignal = ctx.signal; } catch { policy.pause(PAUSE_REASONS.context); }
				}
				const publicationReady = !policy.enabled || policy.required.size === 0;
				if (idle && publicationReady && policy.isRetainedTurn(lease) && policy.reserveHandoff(lease)) {
					handedOff = true;
					return;
				}

				if (policy.enabled && idle && !publicationReady) {
					const recovery = policy.reserveRecovery(capturedIdentity);
					if (recovery) {
						try { ctx.compact({
							onComplete: () => {
								policy.settleRecovery(recovery, identity(runtime, ctx));
							},
							onError: () => {
								const liveIdentity = identity(runtime, ctx);
								if (!policy.ownsRecoveryOrSettlement(recovery, liveIdentity)) return;
								const liveEntries = branch(ctx);
								const alreadySaved = policy.ownsRecoverySettlement(recovery, liveIdentity)
									|| !!(liveEntries && [...policy.required.values()].some((required) => policy.verify(required, liveIdentity!, liveEntries)));
								policy.releaseRecovery(recovery, !alreadySaved && policy.enabled);
								if (!alreadySaved && policy.enabled) policy.pause("requested OM compaction did not publish");
							},
						}); } catch {
							policy.releaseRecovery(recovery, policy.enabled);
							if (policy.enabled) policy.pause("requested OM compaction did not publish");
						}
					}
				}
				const revision = policy.currentRevision();
				await policy.waitForChange(revision, cancellationSignal);
			}
		} finally {
			if (!handedOff) policy.releaseHold(lease);
		}
	});

	pi.on("session_shutdown", () => policy.stop());
}
