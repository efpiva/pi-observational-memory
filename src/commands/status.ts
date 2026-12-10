import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { observationPoolMetrics } from "../agents/dropper/pool.js";
import { resolveCompactAfterTokens } from "../config.js";
import type { Runtime } from "../runtime.js";
import {
	foldLedger,
	isSourceEntry,
	latestCoverageIndex,
	rawTokensSinceLastCompaction,
	rawTokensSinceObservationCoverage,
	reflectionBacklog,
	visibleProjection,
	OM_OBSERVATIONS_RECORDED,
	type Entry,
} from "../session-ledger/index.js";
import { deriveMemoryPublication } from "./publication.js";

const MAX_ERROR_CHARS = 160;

function bounded(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return value.length <= MAX_ERROR_CHARS ? value : `${value.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

export type MemoryStatus = ReturnType<typeof deriveMemoryStatus>;

export function deriveMemoryStatus(entries: Entry[], runtime: Runtime, contextWindow?: number) {
	const folded = foldLedger(entries);
	const visible = visibleProjection(entries);
	const coverageIndex = latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED);
	const observerPendingSources = entries.slice(coverageIndex + 1).filter(isSourceEntry).length;
	const reflection = reflectionBacklog(entries);
	const activePool = observationPoolMetrics(folded.activeObservations, runtime.config.observationsPoolTargetTokens);
	const publication = deriveMemoryPublication(entries);
	const compactThreshold = resolveCompactAfterTokens(runtime.config, contextWindow);
	const policy = runtime.compactionPolicy.snapshot();
	return {
		passive: runtime.config.passive === true,
		policyMode: policy.mode,
		policyReason: bounded(policy.reason),
		heldWork: policy.heldWork,
		observerPendingSources,
		observerPendingTokens: rawTokensSinceObservationCoverage(entries),
		reflectionPendingObservations: reflection.pendingObservationIds.length,
		activeObservations: folded.activeObservations.length,
		recordedObservations: folded.observations.length,
		droppedObservations: folded.droppedObservationIds.size,
		recordedReflections: folded.reflections.length,
		visibleObservations: visible.observations.length,
		visibleReflections: visible.reflections.length,
		poolTokens: activePool.observationTokens,
		poolTargetTokens: runtime.config.observationsPoolTargetTokens,
		poolExcessTokens: Math.max(0, activePool.observationTokens - runtime.config.observationsPoolTargetTokens),
		maintenancePhase: runtime.memory.maintenance.phase,
		observerRunning: runtime.memory.observer.owner !== undefined,
		maintenanceRunning: runtime.memory.maintenance.owner !== undefined,
		observerError: bounded(runtime.memory.observer.lastError),
		maintenanceError: bounded(runtime.memory.maintenance.lastError),
		maintenanceErrorPhase: runtime.memory.maintenance.lastErrorPhase,
		latestCompaction: publication.latestCompaction,
		latestOmSnapshot: publication.latestOmSnapshot,
		compactionSourceTokens: rawTokensSinceLastCompaction(entries),
		compactThreshold,
	};
}

function dated(kind: string, date: string | undefined): string {
	return date ? `${kind} at ${date}` : `${kind} (date unavailable)`;
}

function maintenanceLabel(phase: MemoryStatus["maintenancePhase"]): string {
	if (phase === "reflector") return "reflecting";
	if (phase === "dropper") return "cleaning";
	if (phase === "idle") return "waiting";
	return phase;
}

export function renderStatusWidget(status: MemoryStatus): string[] {
	const publication = status.latestCompaction
		? dated(`${status.latestCompaction.kind} compaction`, status.latestCompaction.date)
		: "unpublished";
	const omSnapshot = !status.latestOmSnapshot
		? "no OM snapshot"
		: status.latestOmSnapshot.date
			? `last OM snapshot ${status.latestOmSnapshot.date}`
			: "last OM snapshot date unavailable";
	const lines = [
		`OM policy: ${status.policyMode}${status.heldWork > 0 ? ` · ${status.heldWork} held` : ""}`,
		`Observer: ${status.observerPendingSources.toLocaleString()} source entr${status.observerPendingSources === 1 ? "y" : "ies"} (~${status.observerPendingTokens.toLocaleString()} tokens)${status.observerRunning ? " · running" : ""}`,
		`Reflection: ${status.reflectionPendingObservations.toLocaleString()} active observation${status.reflectionPendingObservations === 1 ? "" : "s"} · maintenance ${maintenanceLabel(status.maintenancePhase)}`,
		`Pool: ~${status.poolTokens.toLocaleString()} / ${status.poolTargetTokens.toLocaleString()} target tokens${status.poolExcessTokens > 0 ? ` · ~${status.poolExcessTokens.toLocaleString()} over target` : ""}`,
		`Published: ${publication} · ${omSnapshot}`,
	];
	if (status.passive) lines.unshift("Passive: background workers and OM auto-compaction disabled");
	if (status.policyReason) lines.push(`OM pause: ${status.policyReason}`);
	if (status.observerError) lines.push(`Observer error: ${status.observerError}`);
	if (status.maintenanceError) lines.push(`Maintenance ${maintenanceLabel(status.maintenanceErrorPhase ?? status.maintenancePhase)} error: ${status.maintenanceError}`);
	return lines;
}

export function renderDetailedStatus(status: MemoryStatus): string[] {
	return [
		...(status.passive ? ["── Mode ──", "Passive: automatic memory workers and auto-compaction disabled; commands and recall remain available", ""] : []),
		"── Memory ──",
		`Observations: ${status.recordedObservations} recorded / ${status.droppedObservations} dropped / ${status.activeObservations} active / ${status.visibleObservations} in last OM snapshot`,
		`Reflections: ${status.recordedReflections} recorded / ${status.visibleReflections} in last OM snapshot`,
		`Current active memory: ${status.activeObservations} observations / ${status.recordedReflections} reflections`,
		"",
		"── Continuous work ──",
		...renderStatusWidget(status),
		`Compaction source clock (retained tail included): ~${status.compactionSourceTokens.toLocaleString()} / ${status.compactThreshold.toLocaleString()} estimated source tokens`,
	];
}

export function registerStatusCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:status", {
		description: "Show observational memory status",
		handler: async (_args, ctx) => {
			runtime.ensureConfig(ctx.cwd);
			const entries = ctx.sessionManager.getBranch() as Entry[];
			const contextWindow = typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
			ctx.ui.notify(renderDetailedStatus(deriveMemoryStatus(entries, runtime, contextWindow)).join("\n"), "info");
		},
	});
}
