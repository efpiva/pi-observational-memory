import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { observationPoolMetrics, runDropper } from "./agents/dropper/agent.js";
import { runObserverWithOutcome } from "./agents/observer/agent.js";
import {
	ReflectorRecordingContractError,
	ReflectorStreamError,
	runReflector,
} from "./agents/reflector/agent.js";
import { resolveObserverChunkMaxTokens } from "./config.js";
import { debugLog, withDebugLogContext } from "./debug-log.js";
import { createUsageRun, type UsageModelSelection, type UsageRun, type UsageWorkerRole } from "./usage-log.js";
import { AGENT_LOOP_MAX_TOKENS } from "./model-budget.js";
import type { ResolveResult, Runtime } from "./runtime.js";
import { serializeSourceAddressedBranchEntries } from "./serialize.js";
import {
	foldLedger,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	observationToSummaryLine,
	reflectionBacklog,
	reflectionToSummaryLine,
	OM_OBSERVATIONS_RECORDED,
	type Entry,
	type Observation,
	type Reflection,
} from "./session-ledger/index.js";

export type MemoryContext = Pick<ExtensionContext,
	"cwd" | "hasUI" | "ui" | "model" | "modelRegistry" | "sessionManager" | "isIdle" | "compact">;

export type WorkFailure = {
	status: "failed" | "blocked" | "cancelled";
	reason: string;
	/** Lets the current-owned coordinator deduplicate model-unavailable warnings across lanes. */
	failureKind?: "model-unavailable";
	/** Observer diagnostics for temporary callers; not scheduler state. */
	attempts?: number;
	contractRetries?: number;
};
export type ObservationBatchResult = WorkFailure | { status: "idle" } | {
	status: "complete";
	observations: Observation[];
	coversUpToId: string;
	attempts: number;
	contractRetries: number;
};
export type ReflectionBatchResult = WorkFailure | { status: "idle" } | {
	status: "complete";
	reflections: Reflection[];
	observationEntryId: string;
	coversUpToId: string;
};
export type DropperBatchResult = WorkFailure | {
	status: "complete";
	observationIds: string[];
	coversUpToId: string;
};

export const OBSERVER_MAX_RECORDING_ATTEMPTS = 3;
type Stage = "observer" | "reflector" | "dropper";
type Resolved = Extract<ResolveResult, { ok: true }>;

export function boundedReason(value: unknown): string {
	const text = value instanceof Error ? value.message : String(value);
	return text.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 512);
}

function notifyRoutine(runtime: Runtime, ctx: MemoryContext, message: string): void {
	if (!runtime.config.showWorkerNotifications || !ctx.hasUI) return;
	try { ctx.ui.notify(message, "info"); } catch { /* routine presentation cannot affect work */ }
}

async function resolveWorkerRequest(runtime: Runtime, ctx: MemoryContext, stage: Stage): Promise<Resolved | WorkFailure> {
	const resolved = await runtime.resolveModel({
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		hasUI: ctx.hasUI,
		ui: ctx.hasUI ? ctx.ui : undefined,
	});
	if (!resolved.ok) {
		debugLog(`${stage}.model_unavailable`, { reason: resolved.reason });
		return { status: "failed", reason: boundedReason(resolved.reason), failureKind: "model-unavailable" };
	}
	const model = (resolved.model ?? {}) as { provider?: string; baseUrl?: string };
	if (model.provider !== "opencode" && model.provider !== "opencode-go" && !model.baseUrl?.includes("opencode.ai")) return resolved;
	const sessionId = ctx.sessionManager.getSessionId?.();
	if (!sessionId) return resolved;
	return {
		...resolved,
		headers: {
			...(resolved.headers ?? {}),
			"x-opencode-session": sessionId,
			"x-opencode-client": "pi",
		},
	};
}

type CapturedUsageOrigin = {
	runId?: string;
	sessionId: string | null;
	branchAnchorId: string | null;
};

function captureUsageOrigin(ctx: MemoryContext, entries: readonly Entry[]): CapturedUsageOrigin {
	let runId: string | undefined;
	let sessionId: string | null = null;
	try { runId = randomUUID(); } catch { /* logger creation reports the bounded warning */ }
	try { sessionId = ctx.sessionManager.getSessionId?.() ?? null; } catch { /* preserve missing origin */ }
	return { runId, sessionId, branchAnchorId: entries.at(-1)?.id ?? null };
}

function warnUsage(ctx: MemoryContext): void {
	try {
		if (ctx.hasUI) {
			ctx.ui.notify("Observational memory usage logging disabled", "warning");
			return;
		}
		process.stderr.write("observational-memory usage logging disabled\n");
	} catch {
		// Presentation failures cannot affect memory work.
	}
}

function usageRun(
	ctx: MemoryContext,
	origin: CapturedUsageOrigin,
	workerRole: UsageWorkerRole,
	selection: UsageModelSelection | undefined,
): UsageRun | undefined {
	if (!origin.runId || !selection) {
		warnUsage(ctx);
		return undefined;
	}
	try {
		return createUsageRun({ ...origin, workerRole, ...selection }, () => warnUsage(ctx));
	} catch {
		warnUsage(ctx);
		return undefined;
	}
}

function debugContext(runtime: Runtime, ctx: MemoryContext, stage: Stage) {
	return {
		enabled: runtime.config.debugLog === true,
		cwd: ctx.cwd,
		sessionId: ctx.sessionManager.getSessionId?.(),
		sessionFile: ctx.sessionManager.getSessionFile?.(),
		runId: `${stage}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`,
	};
}

export function runObservationBatch(
	runtime: Runtime,
	ctx: MemoryContext,
	entries: Entry[],
	signal: AbortSignal,
): Promise<ObservationBatchResult> {
	const origin = captureUsageOrigin(ctx, entries);
	return withDebugLogContext<Promise<ObservationBatchResult>>(debugContext(runtime, ctx, "observer"), async () => {
		debugLog("observer.batch_start", { capturedEntries: entries.length });
		const coverageIndex = latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED);
		const backlog = entries.slice(coverageIndex + 1).filter(isSourceEntry);
		if (backlog.length === 0) return { status: "idle" };

		const resolved = await resolveWorkerRequest(runtime, ctx, "observer");
		if ("status" in resolved) return resolved;
		const usage = usageRun(ctx, origin, "observer", resolved.usageModelSelection);
		const maxTokens = resolveObserverChunkMaxTokens(runtime.config, (resolved.model as { contextWindow?: number }).contextWindow);
		const serialized = serializeSourceAddressedBranchEntries(backlog, { maxTokens });
		const truncated = serialized.truncatedSourceEntryIds[0];
		if (truncated) return { status: "blocked", reason: `source entry ${truncated} exceeds the observer chunk budget` };
		const coversUpToId = serialized.sourceEntryIds.at(-1);
		if (!serialized.text.trim() || !coversUpToId || serialized.sourceEntryIds[0] !== backlog[0]?.id) {
			return { status: "blocked", reason: "remaining source history could not be serialized" };
		}

		const memory = fullProjection(entries);
		const requestedOutputTokens = runtime.config.agentMaxTokens ?? AGENT_LOOP_MAX_TOKENS;
		const input = {
			model: resolved.model as any,
			apiKey: resolved.apiKey,
			headers: resolved.headers,
			env: resolved.env,
			priorReflections: memory.reflections.map(reflectionToSummaryLine),
			priorObservations: memory.observations.map(observationToSummaryLine),
			chunk: serialized.text,
			allowedSourceEntryIds: serialized.sourceEntryIds,
			signal,
			maxTurns: runtime.config.agentMaxTurns,
			maxOutputTokens: requestedOutputTokens,
			thinkingLevel: runtime.config.model?.thinking ?? "low",
			modelRegistry: ctx.modelRegistry,
			usage: usage?.forAttempt(1, requestedOutputTokens),
		};
		notifyRoutine(runtime, ctx, `Observational memory: observer running on ~${serialized.estimatedTokens.toLocaleString()}-token chunk`);
		let attempts = 1;
		let outcome = await runObserverWithOutcome(input);
		while (outcome.status === "failed" && outcome.failureKind === "recording-contract" && attempts < OBSERVER_MAX_RECORDING_ATTEMPTS) {
			if (signal.aborted) return { status: "cancelled", reason: "observer request aborted", attempts, contractRetries: attempts - 1 };
			attempts++;
			outcome = await runObserverWithOutcome({
				...input,
				recordingContractRetry: { attempt: attempts },
				usage: usage?.forAttempt(attempts, requestedOutputTokens),
			});
		}
		if (outcome.status === "complete" || outcome.status === "clean-empty") {
			return { status: "complete", observations: outcome.observations, coversUpToId, attempts, contractRetries: attempts - 1 };
		}
		if (outcome.status === "aborted" || signal.aborted) {
			return { status: "cancelled", reason: boundedReason(outcome.error ?? "observer request aborted"), attempts, contractRetries: attempts - 1 };
		}
		const reason = outcome.status === "turn-exhausted"
			? `observer exhausted its turn/output allowance (${outcome.stopReason})`
			: outcome.status === "failed" && outcome.failureKind === "recording-contract" && attempts === OBSERVER_MAX_RECORDING_ATTEMPTS
				? `recording-contract failure after ${attempts} attempts: ${outcome.error ?? outcome.stopReason}`
				: outcome.error ?? `observer ended with ${outcome.stopReason}`;
		return { status: outcome.status === "turn-exhausted" ? "blocked" : "failed", reason: boundedReason(reason), attempts, contractRetries: attempts - 1 };
	});
}

export function runReflectionBatch(
	runtime: Runtime,
	ctx: MemoryContext,
	entries: Entry[],
	signal: AbortSignal,
): Promise<ReflectionBatchResult> {
	const origin = captureUsageOrigin(ctx, entries);
	return withDebugLogContext<Promise<ReflectionBatchResult>>(debugContext(runtime, ctx, "reflector"), async () => {
		debugLog("reflector.batch_start", { capturedEntries: entries.length });
		const backlog = reflectionBacklog(entries);
		if (!backlog.hasUnreviewedBatch) return { status: "idle" };
		if (!backlog.observationEntryId || !backlog.coversUpToId) {
			return { status: "blocked", reason: "reflection backlog has no valid observation batch frontier" };
		}
		if (backlog.pendingObservationIds.length === 0) {
			return { status: "complete", reflections: [], observationEntryId: backlog.observationEntryId, coversUpToId: backlog.coversUpToId };
		}
		const resolved = await resolveWorkerRequest(runtime, ctx, "reflector");
		if ("status" in resolved) return resolved;
		const usage = usageRun(ctx, origin, "reflector", resolved.usageModelSelection);
		notifyRoutine(runtime, ctx, `Observational memory: reflector running on ${backlog.pendingObservationIds.length.toLocaleString()} pending observation${backlog.pendingObservationIds.length === 1 ? "" : "s"}`);
		try {
			const reflections = await runReflector({
				model: resolved.model as any, apiKey: resolved.apiKey, headers: resolved.headers, env: resolved.env,
				reflections: backlog.reflections, observations: backlog.activeObservations, signal,
				maxTurns: runtime.config.agentMaxTurns, maxOutputTokens: runtime.config.agentMaxTokens,
				thinkingLevel: runtime.config.model?.thinking ?? "low", modelRegistry: ctx.modelRegistry,
				usage: usage?.forAttempt(1, runtime.config.agentMaxTokens),
			});
			return { status: "complete", reflections: reflections ?? [], observationEntryId: backlog.observationEntryId, coversUpToId: backlog.coversUpToId };
		} catch (error) {
			const reason = boundedReason(error);
			if (signal.aborted || (error instanceof ReflectorStreamError && error.stopReason === "aborted")) return { status: "cancelled", reason };
			return { status: error instanceof ReflectorRecordingContractError ? "failed" : "blocked", reason };
		}
	});
}

export function runDropperBatch(
	runtime: Runtime,
	ctx: MemoryContext,
	entries: Entry[],
	acceptedReflections: Reflection[],
	coversUpToId: string,
	signal: AbortSignal,
): Promise<DropperBatchResult> {
	const origin = captureUsageOrigin(ctx, entries);
	return withDebugLogContext<Promise<DropperBatchResult>>(debugContext(runtime, ctx, "dropper"), async () => {
		if (acceptedReflections.length === 0) return { status: "complete", observationIds: [], coversUpToId };
		const folded = foldLedger(entries);
		const metrics = observationPoolMetrics(folded.activeObservations, runtime.config.observationsPoolTargetTokens);
		if (!metrics.ready) return { status: "complete", observationIds: [], coversUpToId };
		const resolved = await resolveWorkerRequest(runtime, ctx, "dropper");
		if ("status" in resolved) return resolved;
		const usage = usageRun(ctx, origin, "dropper", resolved.usageModelSelection);
		const seen = new Set(folded.reflections.map((reflection) => reflection.id));
		const reflections = [...folded.reflections, ...acceptedReflections.filter((reflection) => !seen.has(reflection.id))];
		notifyRoutine(runtime, ctx, "Observational memory: dropper running after reflection");
		try {
			const observationIds = await runDropper({
				model: resolved.model as any, apiKey: resolved.apiKey, headers: resolved.headers, env: resolved.env,
				reflections, observations: folded.activeObservations, targetTokens: runtime.config.observationsPoolTargetTokens,
				signal, maxTurns: runtime.config.agentMaxTurns, maxOutputTokens: runtime.config.agentMaxTokens,
				thinkingLevel: runtime.config.model?.thinking ?? "low", modelRegistry: ctx.modelRegistry,
				usage: usage?.forAttempt(1, runtime.config.agentMaxTokens),
			});
			return { status: "complete", observationIds: observationIds ?? [], coversUpToId };
		} catch (error) {
			const reason = boundedReason(error);
			if (signal.aborted || /aborted/i.test(reason)) return { status: "cancelled", reason };
			return { status: "failed", reason };
		}
	});
}
