import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	boundedReason,
	runDropperBatch,
	runObservationBatch,
	runReflectionBatch,
	type MemoryContext,
	type WorkFailure,
} from "./memory-work.js";
import type { Runtime } from "./runtime.js";
import {
	buildObservationCoverageData,
	buildObservationsDroppedData,
	buildObservationsRecordedData,
	buildReflectionCoverageData,
	buildReflectionsRecordedData,
	foldLedger,
	isSourceEntry,
	latestCoverageIndex,
	observedSourceTokensSinceReflectionReview,
	rawTokensSinceObservationCoverage,
	reflectionBacklog,
	OM_OBSERVATION_COVERAGE,
	OM_OBSERVATIONS_DROPPED,
	OM_OBSERVATIONS_RECORDED,
	OM_REFLECTION_COVERAGE,
	OM_REFLECTIONS_RECORDED,
	type Entry,
} from "./session-ledger/index.js";

export type MemoryWakeReason = "startup" | "activity" | "settled" | "progress";
export type LanePhase = "idle" | "observer" | "reflector" | "dropper" | "blocked";
export type WorkerLanePhase = Exclude<LanePhase, "idle" | "blocked">;
export type MemoryLaneState = {
	owner?: symbol;
	controller?: AbortController;
	task?: Promise<void>;
	phase: LanePhase;
	draining: boolean;
	retryNotBefore: number;
	lastError?: string;
	lastErrorPhase?: WorkerLanePhase;
};
export type MemoryCoordinatorState = {
	generation: number;
	sessionId?: string;
	sessionFile?: string;
	ctx?: MemoryContext;
	observer: MemoryLaneState;
	maintenance: MemoryLaneState;
	pumpScheduled: boolean;
	pumpOwner?: symbol;
	flushRequested: boolean;
	stopped: boolean;
	/** External wakes are retained while a coalesced progress wake is pending. */
	externalWakePending?: boolean;
};

function lane(): MemoryLaneState {
	return { phase: "idle", draining: false, retryNotBefore: 0 };
}

export function createMemoryCoordinatorState(): MemoryCoordinatorState {
	return { generation: 0, observer: lane(), maintenance: lane(), pumpScheduled: false, flushRequested: false, stopped: true };
}

function identity(ctx: MemoryContext): { id?: string; file?: string } {
	try {
		return { id: ctx.sessionManager.getSessionId?.(), file: ctx.sessionManager.getSessionFile?.() };
	} catch {
		return {};
	}
}

function notifyState(runtime: Runtime): void {
	try { runtime.onMemoryWorkStateChange?.(); } catch { /* functional observers cannot affect work */ }
	try { runtime.onMemoryStateChange?.(); } catch { /* presentation cannot affect work */ }
}

function notifyProgress(runtime: Runtime, generation: number): void {
	const memory = runtime.memory;
	if (memory.generation !== generation || memory.stopped || !memory.ctx) return;
	try { runtime.onMemoryProgress?.(memory.ctx); } catch { /* committed work stays committed */ }
}

function branch(ctx: MemoryContext): Entry[] {
	return [...(ctx.sessionManager.getBranch() as Entry[])];
}

function owns(runtime: Runtime, laneState: MemoryLaneState, owner: symbol, generation: number,
	captured: Entry[], signal: AbortSignal): boolean {
	try {
		const memory = runtime.memory;
		if (signal.aborted || memory.stopped || memory.generation !== generation || laneState.owner !== owner) return false;
		const currentCtx = memory.ctx;
		if (!currentCtx) return false;
		const currentIdentity = identity(currentCtx);
		if (currentIdentity.id !== memory.sessionId || currentIdentity.file !== memory.sessionFile) return false;
		const current = branch(currentCtx);
		return captured.length <= current.length && captured.every((entry, index) => entry.id === current[index]?.id);
	} catch {
		return false;
	}
}

function appendFenced(pi: ExtensionAPI, runtime: Runtime, laneState: MemoryLaneState, owner: symbol,
	generation: number, captured: Entry[], signal: AbortSignal, customType: string, data: unknown): boolean {
	if (!owns(runtime, laneState, owner, generation, captured, signal)) return false;
	pi.appendEntry(customType, data);
	notifyProgress(runtime, generation);
	notifyState(runtime);
	return true;
}

function failLane(runtime: Runtime, target: MemoryLaneState, owner: symbol, generation: number,
	captured: Entry[], signal: AbortSignal, failure: WorkFailure): void {
	if (!owns(runtime, target, owner, generation, captured, signal)) return;
	const failedPhase = target.phase;
	const reason = boundedReason(failure.reason);
	if (failedPhase === "observer" || failedPhase === "reflector" || failedPhase === "dropper") target.lastErrorPhase = failedPhase;
	target.phase = "blocked";
	target.draining = false;
	target.retryNotBefore = Date.now() + 60_000;
	target.lastError = reason;
	if (failure.failureKind !== "model-unavailable") runtime.resolveFailureNotified = false;
	if (failure.status !== "cancelled" && (failure.failureKind !== "model-unavailable" || !runtime.resolveFailureNotified)) {
		const ctx = runtime.memory.ctx;
		if (ctx?.hasUI) {
			const message = failure.failureKind === "model-unavailable"
				? `Observational memory: ${failedPhase} skipped — ${reason}`
				: `Observational memory: ${failedPhase} failed: ${reason}`;
			try {
				ctx.ui.notify(message, "warning");
				if (failure.failureKind === "model-unavailable") runtime.resolveFailureNotified = true;
			} catch { /* terminal warning delivery cannot change lane state */ }
		}
	}
	notifyState(runtime);
}

function release(runtime: Runtime, target: MemoryLaneState, owner: symbol, generation: number): void {
	if (runtime.memory.generation !== generation || (target !== runtime.memory.observer && target !== runtime.memory.maintenance) || target.owner !== owner) return;
	target.owner = undefined;
	target.controller = undefined;
	target.task = undefined;
	if (target.phase !== "blocked") target.phase = "idle";
	notifyState(runtime);
}

function schedule(pi: ExtensionAPI, runtime: Runtime): void {
	const memory = runtime.memory;
	if (!runtime.compactionPolicy.enabled || memory.pumpScheduled || memory.stopped) return;
	const owner = Symbol("memory-pump");
	const generation = memory.generation;
	memory.pumpScheduled = true;
	memory.pumpOwner = owner;
	queueMicrotask(() => {
		if (runtime.memory.generation !== generation || runtime.memory.pumpOwner !== owner) return;
		runtime.memory.pumpScheduled = false;
		runtime.memory.pumpOwner = undefined;
		pump(pi, runtime);
	});
}

function startObserver(pi: ExtensionAPI, runtime: Runtime, ctx: MemoryContext): void {
	const memory = runtime.memory;
	const state = memory.observer;
	const owner = Symbol("memory-observer");
	const controller = new AbortController();
	const generation = memory.generation;
	const captured = branch(ctx);
	state.owner = owner;
	state.controller = controller;
	state.phase = "observer";
	state.draining = true;
	state.lastError = undefined;
	state.lastErrorPhase = undefined;
	notifyState(runtime);
	let madeProgress = false;
	const task = (async () => {
		const result = await runObservationBatch(runtime, ctx, captured, controller.signal);
		if (owns(runtime, state, owner, generation, captured, controller.signal) && !("failureKind" in result && result.failureKind === "model-unavailable")) {
			runtime.resolveFailureNotified = false;
		}
		if (result.status === "complete") {
			const data = result.observations.length > 0
				? buildObservationsRecordedData(result.observations, result.coversUpToId)
				: buildObservationCoverageData(result.coversUpToId);
			const type = result.observations.length > 0 ? OM_OBSERVATIONS_RECORDED : OM_OBSERVATION_COVERAGE;
			if (!data) failLane(runtime, state, owner, generation, captured, controller.signal, { status: "blocked", reason: "observer produced invalid complete-result data" });
			else if (appendFenced(pi, runtime, state, owner, generation, captured, controller.signal, type, data)) madeProgress = true;
		} else if (result.status !== "idle") failLane(runtime, state, owner, generation, captured, controller.signal, result);
	})().catch((error) => failLane(runtime, state, owner, generation, captured, controller.signal, { status: "failed", reason: error instanceof Error ? error.message : String(error) }))
		.finally(() => {
			release(runtime, state, owner, generation);
			if (madeProgress && runtime.memory.generation === generation && runtime.memory.ctx) {
				const current = branch(runtime.memory.ctx);
				const covered = latestCoverageIndex(current, OM_OBSERVATIONS_RECORDED);
				if (!current.slice(covered + 1).some(isSourceEntry)) runtime.memory.flushRequested = true;
				wakeMemoryCoordinator(pi, runtime, runtime.memory.ctx, "progress");
			}
		});
	state.task = task;
}

function startMaintenance(pi: ExtensionAPI, runtime: Runtime, ctx: MemoryContext): void {
	const memory = runtime.memory;
	const state = memory.maintenance;
	const owner = Symbol("memory-maintenance");
	const controller = new AbortController();
	const generation = memory.generation;
	const captured = branch(ctx);
	state.owner = owner;
	state.controller = controller;
	state.phase = "reflector";
	state.draining = true;
	state.lastError = undefined;
	state.lastErrorPhase = undefined;
	notifyState(runtime);
	let madeProgress = false;
	const task = (async () => {
		const result = await runReflectionBatch(runtime, ctx, captured, controller.signal);
		if (owns(runtime, state, owner, generation, captured, controller.signal) && !("failureKind" in result && result.failureKind === "model-unavailable")) {
			runtime.resolveFailureNotified = false;
		}
		if (result.status === "idle") return;
		if (result.status !== "complete") { failLane(runtime, state, owner, generation, captured, controller.signal, result); return; }
		const reflectionData = result.reflections.length > 0
			? buildReflectionsRecordedData(result.reflections, result.coversUpToId, result.observationEntryId)
			: buildReflectionCoverageData(result.observationEntryId, result.coversUpToId);
		const reflectionType = result.reflections.length > 0 ? OM_REFLECTIONS_RECORDED : OM_REFLECTION_COVERAGE;
		if (!reflectionData) { failLane(runtime, state, owner, generation, captured, controller.signal, { status: "blocked", reason: "reflector produced invalid complete-result data" }); return; }
		if (!appendFenced(pi, runtime, state, owner, generation, captured, controller.signal, reflectionType, reflectionData)) return;
		madeProgress = true;
		if (result.reflections.length === 0 || !owns(runtime, state, owner, generation, captured, controller.signal)) return;
		state.phase = "dropper";
		notifyState(runtime);
		const dropResult = await runDropperBatch(runtime, ctx, captured, result.reflections, result.coversUpToId, controller.signal);
		if (owns(runtime, state, owner, generation, captured, controller.signal) && !("failureKind" in dropResult && dropResult.failureKind === "model-unavailable")) {
			runtime.resolveFailureNotified = false;
		}
		if (dropResult.status !== "complete") { failLane(runtime, state, owner, generation, captured, controller.signal, dropResult); return; }
		if (dropResult.observationIds.length === 0) return;
		const capturedActive = new Set(foldLedger(captured).activeObservations.map((item) => item.id));
		const currentCtx = runtime.memory.ctx;
		if (!currentCtx) return;
		const currentActive = new Set(foldLedger(branch(currentCtx)).activeObservations.map((item) => item.id));
		const ids = dropResult.observationIds.filter((id) => capturedActive.has(id) && currentActive.has(id));
		const data = buildObservationsDroppedData(ids, dropResult.coversUpToId);
		if (ids.length > 0 && !data) { failLane(runtime, state, owner, generation, captured, controller.signal, { status: "blocked", reason: "dropper produced invalid complete-result data" }); return; }
		if (data && appendFenced(pi, runtime, state, owner, generation, captured, controller.signal, OM_OBSERVATIONS_DROPPED, data)) madeProgress = true;
	})().catch((error) => failLane(runtime, state, owner, generation, captured, controller.signal, { status: "failed", reason: error instanceof Error ? error.message : String(error) }))
		.finally(() => {
			release(runtime, state, owner, generation);
			if (madeProgress && runtime.memory.generation === generation && runtime.memory.ctx) wakeMemoryCoordinator(pi, runtime, runtime.memory.ctx, "progress");
		});
	state.task = task;
}

function eligible(target: MemoryLaneState, external: boolean): boolean {
	if (target.owner) return false;
	if (target.phase !== "blocked") return true;
	if (!external || Date.now() < target.retryNotBefore) return false;
	target.phase = "idle";
	target.lastError = undefined;
	target.lastErrorPhase = undefined;
	target.retryNotBefore = 0;
	return true;
}

function pump(pi: ExtensionAPI, runtime: Runtime): void {
	const memory = runtime.memory;
	const ctx = memory.ctx;
	if (!runtime.compactionPolicy.enabled || !ctx || memory.stopped || runtime.config.passive) return;
	const external = memory.externalWakePending === true;
	memory.externalWakePending = false;
	const entries = branch(ctx);
	const coverageIndex = latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED);
	const rawPending = entries.slice(coverageIndex + 1).some(isSourceEntry);
	const reflection = reflectionBacklog(entries);
	const observerDue = rawPending && (memory.flushRequested || memory.observer.draining
		|| rawTokensSinceObservationCoverage(entries) >= runtime.config.observeAfterTokens);
	const maintenanceDue = reflection.hasUnreviewedBatch && (reflection.pendingObservationIds.length === 0
		|| memory.flushRequested || memory.maintenance.draining
		|| observedSourceTokensSinceReflectionReview(entries) >= runtime.config.reflectAfterTokens);
	if (observerDue && eligible(memory.observer, external)) startObserver(pi, runtime, ctx);
	if (maintenanceDue && eligible(memory.maintenance, external)) startMaintenance(pi, runtime, ctx);
	if (!rawPending && !reflection.hasUnreviewedBatch && !memory.observer.owner && !memory.maintenance.owner) {
		memory.flushRequested = false;
		memory.observer.draining = false;
		memory.maintenance.draining = false;
	}
	// A scheduled pump that found no work is still a real terminal event for
	// fixed-cut admissions. It converts an apparent catch-up into unavailable.
	notifyState(runtime);
}

export function wakeMemoryCoordinator(pi: ExtensionAPI, runtime: Runtime, ctx: MemoryContext, reason: MemoryWakeReason): void {
	if (!runtime.compactionPolicy.enabled || runtime.config.passive) return;
	const next = identity(ctx);
	const memory = runtime.memory;
	if (memory.stopped || memory.sessionId !== next.id || memory.sessionFile !== next.file) {
		stopMemoryCoordinator(runtime, "session replaced");
		memory.generation++;
		memory.sessionId = next.id;
		memory.sessionFile = next.file;
		memory.ctx = ctx;
		memory.stopped = false;
		memory.observer = lane();
		memory.maintenance = lane();
		runtime.resolveFailureNotified = false;
	}
	memory.ctx = ctx;
	if (reason === "startup" || reason === "settled") memory.flushRequested = true;
	if (reason !== "progress") memory.externalWakePending = true;
	schedule(pi, runtime);
}

/** Explicit operator retry: clear blocked cooldown once and flush through the existing owner. */
export function retryMemoryCoordinator(pi: ExtensionAPI, runtime: Runtime, ctx: MemoryContext): void {
	if (!runtime.compactionPolicy.enabled || runtime.config.passive) return;
	for (const laneState of [runtime.memory.observer, runtime.memory.maintenance]) {
		if (laneState.phase === "blocked" && !laneState.owner) laneState.retryNotBefore = 0;
	}
	runtime.memory.externalWakePending = true;
	runtime.memory.flushRequested = true;
	wakeMemoryCoordinator(pi, runtime, ctx, "settled");
}

export function stopMemoryCoordinator(runtime: Runtime, reason: string): void {
	const proactiveOwner = runtime.proactiveCompactionOwner;
	if (proactiveOwner) runtime.finishProactiveCompaction(proactiveOwner);
	const memory = runtime.memory;
	memory.generation++;
	memory.observer.controller?.abort(reason);
	memory.maintenance.controller?.abort(reason);
	memory.observer = lane();
	memory.maintenance = lane();
	memory.pumpScheduled = false;
	memory.pumpOwner = undefined;
	memory.flushRequested = false;
	memory.externalWakePending = false;
	memory.stopped = true;
	memory.ctx = undefined;
	memory.sessionId = undefined;
	memory.sessionFile = undefined;
	notifyState(runtime);
}
