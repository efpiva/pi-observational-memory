import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	captureCompactionTarget,
	findSufficientOMPublication,
	isCompactionTargetCurrent,
	isVerifiedOMPublicationCurrent,
	type CompactionIdentity,
	type CompactionOffer,
	type PreparedCompactionTarget,
	type VerifiedOMPublication,
} from "./compaction-proof.js";
import {
	buildCompactionProjection,
	observationCoverageThroughPreparedBoundary,
	projectionOmitsCrossingDiscardedObservations,
	renderSummary,
	type Entry,
} from "./session-ledger/index.js";

const MAX_REASON = 240;
export const PAUSE_REASONS = {
	identity: "current session identity is unavailable",
	boundary: "prepared compaction boundary is unavailable",
	branch: "current session branch is unavailable",
	changed: "prepared compaction source prefix changed",
	observer: "observer cannot cover the prepared compaction boundary",
	unavailable: "observer work is unavailable for the prepared compaction boundary",
	crossing: "projection omits discarded-source observations",
	empty: "OM projection is empty",
	failure: "compaction policy assessment failed",
	context: "host context cancellation signal is unavailable",
	publication: "saved compaction provenance is unavailable",
} as const;

export type PolicyMode = "enabled" | "catching-up" | "paused" | "disabled";
export type PolicySnapshot = { enabled: boolean; mode: PolicyMode; reason?: string; heldWork: number; generation: number };
type Waiter = { resolve: () => void; signal?: AbortSignal; abort?: () => void };
export type HoldKind = "hook" | "context" | "retained" | "safety";
export type HoldLease = { owner: symbol; generation: number; kind: HoldKind };
export type RecoveryLease = { owner: symbol; generation: number; kind: "recovery"; sessionId: string; sessionFile?: string };
export type Readiness =
	| { mode: "ready"; summary: string; details: unknown }
	| { mode: "catching-up" }
	| { mode: "paused"; reason: string };

function bounded(reason: string): string {
	const clean = reason.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
	return clean.length <= MAX_REASON ? clean : `${clean.slice(0, MAX_REASON - 1)}…`;
}

/** One fail-closed assessment shared by prepared hooks and paused contexts. */
export function assessCompactionReadiness(args: {
	target: PreparedCompactionTarget;
	identity: CompactionIdentity | undefined;
	entries: readonly Entry[] | undefined;
	observerPhase: string;
	passive: boolean;
	observationsPoolMaxTokens: number;
}): Readiness {
	try {
		if (!args.identity) return { mode: "paused", reason: PAUSE_REASONS.identity };
		if (!args.entries) return { mode: "paused", reason: PAUSE_REASONS.branch };
		if (!isCompactionTargetCurrent(args.target, args.identity, args.entries)) return { mode: "paused", reason: PAUSE_REASONS.changed };
		const entries = [...args.entries];
		const coverage = observationCoverageThroughPreparedBoundary(entries, args.target.firstKeptEntryId);
		if (!coverage.safe) {
			if (coverage.reason !== "incomplete") return { mode: "paused", reason: PAUSE_REASONS.boundary };
			if (args.passive || args.observerPhase === "blocked" || args.observerPhase === "idle") {
				return { mode: "paused", reason: args.observerPhase === "blocked" ? PAUSE_REASONS.observer : PAUSE_REASONS.unavailable };
			}
			return { mode: "catching-up" };
		}
		const projection = buildCompactionProjection(entries, args.target.firstKeptEntryId, { observationsPoolMaxTokens: args.observationsPoolMaxTokens });
		if (projectionOmitsCrossingDiscardedObservations(entries, args.target.firstKeptEntryId, projection)) return { mode: "paused", reason: PAUSE_REASONS.crossing };
		const summary = renderSummary(projection.reflections, projection.observations);
		if (!summary) return { mode: "paused", reason: PAUSE_REASONS.empty };
		return { mode: "ready", summary, details: projection.details };
	} catch {
		return { mode: "paused", reason: PAUSE_REASONS.failure };
	}
}

export class CompactionPolicy {
	enabled = true;
	generation = 0;
	identity?: CompactionIdentity;
	reason?: string;
	catchingUp = false;
	readonly required = new Map<symbol, PreparedCompactionTarget>();
	readonly offers: CompactionOffer[] = [];
	publication?: VerifiedOMPublication;
	private revision = 0;
	private waiters = new Set<Waiter>();
	private holds = new Map<symbol, { generation: number; kind: HoldKind; reason?: string }>();
	private retainedOrder: symbol[] = [];
	private handedOff?: symbol;
	private recovery?: RecoveryLease;
	private recoverySettlement?: RecoveryLease;
	private recoveryBlocked = false;
	private assessments = new Map<symbol, Readiness>();
	private onPresentationChange?: () => void;

	snapshot(): PolicySnapshot {
		return {
			enabled: this.enabled,
			mode: !this.enabled ? "disabled" : this.reason ? "paused" : this.catchingUp ? "catching-up" : "enabled",
			reason: this.reason,
			heldWork: this.required.size + this.holds.size + (this.recovery || this.recoverySettlement ? 1 : 0),
			generation: this.generation,
		};
	}

	setPresentationCallback(callback: (() => void) | undefined): void {
		this.onPresentationChange = callback;
	}

	start(identity: CompactionIdentity): void {
		this.generation++;
		this.identity = { ...identity, generation: this.generation };
		this.reason = undefined;
		this.catchingUp = false;
		this.required.clear();
		this.assessments.clear();
		this.offers.length = 0;
		this.publication = undefined;
		this.holds.clear();
		this.retainedOrder = [];
		this.handedOff = undefined;
		this.recovery = undefined;
		this.recoverySettlement = undefined;
		this.recoveryBlocked = false;
		this.pulse();
	}

	stop(): void {
		this.generation++;
		this.identity = undefined;
		this.reason = undefined;
		this.catchingUp = false;
		this.required.clear();
		this.assessments.clear();
		this.offers.length = 0;
		this.publication = undefined;
		this.holds.clear();
		this.retainedOrder = [];
		this.handedOff = undefined;
		this.recovery = undefined;
		this.recoverySettlement = undefined;
		this.recoveryBlocked = false;
		this.pulse();
	}

	disable(): void {
		const changed = this.enabled || this.reason !== undefined || this.catchingUp;
		this.enabled = false;
		this.reason = undefined;
		this.catchingUp = false;
		this.clearDisabledSafetyDebt();
		if (changed) this.pulse();
	}

	canEnable(ctx: Pick<ExtensionContext, "isIdle">): boolean {
		return !this.enabled && !this.hasHeldWork() && this.safeIdle(ctx);
	}

	enable(identity: CompactionIdentity): void {
		this.enabled = true;
		this.start(identity);
	}
	transition(readiness: Pick<Readiness, "mode"> & { reason?: string }): boolean {
		const reason = readiness.mode === "paused" ? bounded(readiness.reason ?? PAUSE_REASONS.failure) : undefined;
		const catching = readiness.mode === "catching-up";
		if (this.reason === reason && this.catchingUp === catching) return false;
		this.reason = reason; this.catchingUp = catching; this.pulse(); return true;
	}
	pause(reason: string): void {
		this.transition({ mode: "paused", reason });
	}

	markCatchingUp(): void {
		if (this.enabled) this.transition({ mode: "catching-up" });
	}

	rearmRecovery(): void {
		if (this.recovery || !this.recoveryBlocked) return;
		this.recoveryBlocked = false;
		this.pulse();
	}
	hasHeldWork(): boolean {
		return this.required.size > 0 || this.holds.size > 0 || this.recovery !== undefined || this.recoverySettlement !== undefined;
	}

	acquireHold(kind: HoldKind): HoldLease {
		const lease = { owner: Symbol(`om-${kind}`), generation: this.generation, kind };
		this.holds.set(lease.owner, { generation: lease.generation, kind });
		if (kind === "retained") this.retainedOrder.push(lease.owner);
		this.pulse();
		return lease;
	}

	releaseHold(lease: HoldLease): void {
		const held = this.holds.get(lease.owner);
		if (!held || held.generation !== lease.generation || held.kind !== lease.kind || lease.generation !== this.generation) return;
		this.holds.delete(lease.owner);
		this.retainedOrder = this.retainedOrder.filter((owner) => owner !== lease.owner);
		if (this.handedOff === lease.owner) this.handedOff = undefined;
		this.clearDisabledSafetyDebt();
		this.aggregateAssessments();
		this.pulse();
	}

	isRetainedTurn(lease: HoldLease): boolean {
		return lease.generation === this.generation
			&& this.retainedOrder[0] === lease.owner
			&& this.handedOff === undefined;
	}

	reserveHandoff(lease: HoldLease): boolean {
		if (!this.isRetainedTurn(lease)) return false;
		this.handedOff = lease.owner;
		this.pulse();
		return true;
	}

	nativeStarted(): void {
		const owner = this.handedOff;
		if (!owner) return;
		const held = this.holds.get(owner);
		this.handedOff = undefined;
		if (held) this.releaseHold({ owner, generation: held.generation, kind: held.kind });
		else this.pulse();
	}

	reserveRecovery(identity: CompactionIdentity): RecoveryLease | undefined {
		if (this.recovery || this.recoverySettlement || this.recoveryBlocked || identity.generation !== this.generation) return undefined;
		const lease: RecoveryLease = {
			owner: Symbol("om-recovery"), generation: this.generation, kind: "recovery",
			sessionId: identity.sessionId, sessionFile: identity.sessionFile,
		};
		this.recovery = lease;
		this.pulse();
		return lease;
	}

	ownsRecovery(lease: RecoveryLease, identity: CompactionIdentity | undefined): boolean {
		return this.recovery?.owner === lease.owner
			&& this.recovery.generation === lease.generation
			&& lease.generation === this.generation
			&& identity?.sessionId === lease.sessionId
			&& identity.sessionFile === lease.sessionFile;
	}

	ownsRecoverySettlement(lease: RecoveryLease, identity: CompactionIdentity | undefined): boolean {
		return this.recoverySettlement?.owner === lease.owner
			&& this.recoverySettlement.generation === lease.generation
			&& lease.generation === this.generation
			&& identity?.sessionId === lease.sessionId
			&& identity.sessionFile === lease.sessionFile;
	}

	releaseRecovery(lease: RecoveryLease, failed = false): void {
		if (lease.generation !== this.generation) return;
		if (this.recovery?.owner === lease.owner && this.recovery.generation === lease.generation) this.recovery = undefined;
		else if (this.recoverySettlement?.owner === lease.owner && this.recoverySettlement.generation === lease.generation) this.recoverySettlement = undefined;
		else return;
		if (failed) this.recoveryBlocked = true;
		this.pulse();
	}

	completeRecovery(identity: CompactionIdentity): void {
		const lease = this.recovery;
		if (!lease || !this.ownsRecovery(lease, identity)) return;
		this.recovery = undefined;
		this.recoverySettlement = lease;
		this.pulse();
	}

	settleRecovery(lease: RecoveryLease, identity: CompactionIdentity | undefined): void {
		if (this.ownsRecoverySettlement(lease, identity)) this.releaseRecovery(lease);
	}

	ownsRecoveryOrSettlement(lease: RecoveryLease, identity: CompactionIdentity | undefined): boolean {
		return this.ownsRecovery(lease, identity) || this.ownsRecoverySettlement(lease, identity);
	}

	safeIdle(ctx: Pick<ExtensionContext, "isIdle"> & { signal?: AbortSignal }): boolean {
		try {
			if (!ctx.isIdle()) return false;
			return ctx.signal === undefined;
		} catch {
			return false;
		}
	}

	activeHookCount(): number {
		return [...this.holds.values()].filter((hold) => hold.kind === "hook").length;
	}
	updateAssessment(owner: symbol, readiness: Readiness): void {
		if (!this.required.has(owner)) return;
		this.assessments.set(owner, readiness);
		this.aggregateAssessments();
	}
	acquireSafetyDebt(reason: string): HoldLease {
		const lease = this.acquireHold("safety");
		const held = this.holds.get(lease.owner);
		if (held) held.reason = bounded(reason);
		this.pause(reason);
		return lease;
	}
	private aggregateAssessments(): void {
		const safety = [...this.holds.values()].find((hold) => hold.kind === "safety");
		if (safety) { this.transition({ mode: "paused", reason: safety.reason ?? PAUSE_REASONS.failure }); return; }
		const values = [...this.required.keys()].map((owner) => this.assessments.get(owner)).filter((item): item is Readiness => !!item);
		const paused = values.find((item): item is Extract<Readiness, { mode: "paused" }> => item.mode === "paused");
		if (paused) this.transition(paused);
		else if (values.some((item) => item.mode === "catching-up")) this.transition({ mode: "catching-up" });
		else if (values.length === this.required.size) this.transition({ mode: "ready" });
	}
	captureRequired(identity: CompactionIdentity, entries: readonly Entry[], firstKeptEntryId: string, tokensBefore: number): symbol | undefined {
		const target = captureCompactionTarget(identity, entries, firstKeptEntryId, tokensBefore);
		if (!target) return undefined;
		const owner = Symbol("om-compaction");
		this.required.set(owner, target);
		this.pulse();
		return owner;
	}

	requiredTarget(owner: symbol): PreparedCompactionTarget | undefined {
		return this.required.get(owner);
	}
	release(owner: symbol): void {
		if (!this.required.delete(owner)) return;
		this.assessments.delete(owner);
		this.clearDisabledSafetyDebt();
		this.aggregateAssessments();
		this.prune();
		this.pulse();
	}
	recordOffer(offer: CompactionOffer): void {
		this.offers.push(offer);
		this.pulse();
	}

	refreshOfferPublications(identity: CompactionIdentity, entries: readonly Entry[]): void {
		let current: VerifiedOMPublication | undefined;
		let currentIndex = -1;
		for (const offer of this.offers) {
			if (offer.failed) continue;
			const proof = findSufficientOMPublication(offer.target, [offer], identity, entries);
			if (!proof) continue;
			offer.publishedEntryId = proof.entryId;
			const index = entries.findIndex((entry) => entry.id === proof.entryId);
			if (index > currentIndex) {
				current = proof;
				currentIndex = index;
			}
		}
		if (current) this.publication = current;
		else if (this.publication && !isVerifiedOMPublicationCurrent(this.publication, this.publication.target, identity, entries)) {
			this.publication = undefined;
		}
	}

	hasUnpublishedOffers(): boolean {
		return this.offers.some((offer) => !offer.failed && !offer.publishedEntryId);
	}

	failOffer(offer: CompactionOffer): void {
		if (!offer.failed) {
			offer.failed = true;
			this.prune();
			this.pulse();
		}
	}
	verify(required: PreparedCompactionTarget, identity: CompactionIdentity, entries: readonly Entry[]): VerifiedOMPublication | undefined {
		this.refreshOfferPublications(identity, entries);
		if (this.publication && isVerifiedOMPublicationCurrent(this.publication, required, identity, entries)) return this.publication;
		const found = findSufficientOMPublication(required, this.offers, identity, entries);
		if (found) this.publication = found;
		return found;
	}
	/** Functional pulse for a real external event, even if state text is unchanged. */
	pulse(): void {
		this.revision++;
		for (const waiter of [...this.waiters]) {
			this.waiters.delete(waiter);
			if (waiter.signal && waiter.abort) waiter.signal.removeEventListener("abort", waiter.abort);
			waiter.resolve();
		}
		try { this.onPresentationChange?.(); } catch { /* presentation cannot affect policy */ }
	}

	wake(): void {
		this.pulse();
	}

	async waitForChange(observedRevision: number, signal?: AbortSignal): Promise<void> {
		if (this.revision !== observedRevision || signal?.aborted) return;
		await new Promise<void>((resolve) => {
			const waiter: Waiter = { resolve, signal };
			waiter.abort = () => {
				this.waiters.delete(waiter);
				resolve();
			};
			this.waiters.add(waiter);
			if (this.revision !== observedRevision) {
				this.waiters.delete(waiter);
				resolve();
				return;
			}
			signal?.addEventListener("abort", waiter.abort, { once: true });
		});
	}

	currentRevision(): number {
		return this.revision;
	}

	disarmDisabledIfDrained(ctx: Pick<ExtensionContext, "isIdle"> & { signal?: AbortSignal }): void {
		if (this.enabled || !this.safeIdle(ctx) || this.recovery || this.recoverySettlement) return;
		if ([...this.holds.values()].some((hold) => hold.kind !== "safety")) return;
		this.required.clear();
		this.assessments.clear();
		for (const [owner, hold] of this.holds) if (hold.kind === "safety") this.holds.delete(owner);
		this.reason = undefined;
		this.catchingUp = false;
		this.prune();
		this.pulse();
	}

	private clearDisabledSafetyDebt(): void {
		if (this.enabled || this.required.size > 0 || this.recovery || this.recoverySettlement) return;
		const hasOwnership = [...this.holds.values()].some((hold) => hold.kind !== "safety");
		if (hasOwnership) return;
		for (const [owner, hold] of this.holds) if (hold.kind === "safety") this.holds.delete(owner);
	}

	private prune(): void {
		for (let index = this.offers.length - 1; index >= 0; index--) {
			if (this.offers[index].failed) this.offers.splice(index, 1);
		}
		if (this.required.size === 0 && !this.hasHeldWork() && !this.hasUnpublishedOffers()) this.offers.length = 0;
	}
}
