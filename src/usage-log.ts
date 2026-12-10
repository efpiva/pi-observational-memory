import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";

export type UsageWorkerRole = "observer" | "reflector" | "dropper";
export type UsageWarningCode = "initialization" | "projection" | "serialization" | "storage";

export interface UsageModelSelection {
	requestedModel: { selection: "configured" | "session"; provider: string; id: string };
	modelFallback: "none" | "configured-model-unavailable";
}

export interface UsageRunInput extends UsageModelSelection {
	runId?: string;
	sessionId: string | null;
	branchAnchorId: string | null;
	workerRole: UsageWorkerRole;
	omVersion?: string;
	purpose?: "continuous-memory" | "pre-compaction-coverage";
	trigger?: "startup" | "activity" | "settled" | "progress";
}

export interface UsageAttempt {
	beginRequest(model: Model<any>, options?: SimpleStreamOptions): (message: AssistantMessage) => void;
}

export interface UsageRun {
	forAttempt(attemptOrdinal: number, requestedOutputTokens: number): UsageAttempt;
}

type UsageRow = Record<string, unknown>;

type RunSnapshot = Omit<UsageRunInput, "runId" | "requestedModel"> & {
	runId: string;
	requestedModel: UsageRunInput["requestedModel"];
};

const usageFields = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "totalTokens"] as const;
const costFields = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

export function createUsageRun(input: UsageRunInput, warn?: (code: UsageWarningCode) => void): UsageRun {
	let disabled = false;
	let warned = false;
	const warnOnce = (code: UsageWarningCode) => {
		if (warned) return;
		warned = true;
		try {
			if (warn) warn(code);
			else process.stderr.write(`observational-memory usage logging disabled: ${code}\n`);
		} catch {
			// Usage warnings must never affect memory work.
		}
	};

	let snapshot: RunSnapshot;
	try {
		snapshot = snapshotRunInput(input);
	} catch {
		disabled = true;
		warnOnce("initialization");
		return inertRun;
	}

	const requestOrdinals = new Map<number, number>();
	return {
		forAttempt(attemptOrdinal, requestedOutputTokens) {
			return {
				beginRequest(model, options) {
					const requestOrdinal = (requestOrdinals.get(attemptOrdinal) ?? 0) + 1;
					requestOrdinals.set(attemptOrdinal, requestOrdinal);
					let complete = false;
					let started: RequestSnapshot;
					try {
						started = snapshotRequest(model, options, new Date().toISOString());
					} catch {
						disabled = true;
						warnOnce("projection");
						return () => {};
					}
					return (message) => {
						if (complete || disabled) return;
						complete = true;
						let row: UsageRow;
						try {
							row = projectRow(snapshot, started, attemptOrdinal, requestOrdinal, requestedOutputTokens, message);
						} catch {
							disabled = true;
							warnOnce("projection");
							return;
						}
						let line: string;
						try {
							line = `${JSON.stringify(row)}\n`;
						} catch {
							disabled = true;
							warnOnce("serialization");
							return;
						}
						try {
							const directory = join(getAgentDir(), "observational-memory", "usage");
							fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
							const path = join(directory, `${snapshot.runId}.jsonl`);
							fs.appendFileSync(path, line, { encoding: "utf8", mode: 0o600 });
						} catch {
							disabled = true;
							warnOnce("storage");
						}
					};
				},
			};
		},
	};
}

const inertRun: UsageRun = {
	forAttempt: () => ({ beginRequest: () => () => {} }),
};

function snapshotRunInput(input: UsageRunInput): RunSnapshot {
	const runId = input.runId ?? randomUUID();
	if (!isUuid(runId)) throw new Error("invalid run ID");
	if (!nullableString(input.sessionId) || !nullableString(input.branchAnchorId)) throw new Error("invalid origin");
	if (!isWorkerRole(input.workerRole) || !isModelFallback(input.modelFallback)) throw new Error("invalid run metadata");
	const requestedModel = {
		selection: input.requestedModel.selection,
		provider: input.requestedModel.provider,
		id: input.requestedModel.id,
	};
	if (!isModelSelection(requestedModel.selection) || !allStrings(requestedModel)) throw new Error("invalid model selection");
	if (!optionalString(input.omVersion) || !optionalPurpose(input.purpose) || !optionalTrigger(input.trigger)) {
		throw new Error("invalid optional metadata");
	}
	return {
		runId,
		sessionId: input.sessionId,
		branchAnchorId: input.branchAnchorId,
		workerRole: input.workerRole,
		omVersion: input.omVersion,
		purpose: input.purpose,
		trigger: input.trigger,
		requestedModel,
		modelFallback: input.modelFallback,
	};
}

interface RequestSnapshot {
	resolvedModel: { provider: string; id: string; api: string };
	contextWindow?: number;
	clampedOutputTokens?: number;
	startedAt: string;
}

function snapshotRequest(model: Model<any>, options: SimpleStreamOptions | undefined, startedAt: string): RequestSnapshot {
	const resolvedModel = { provider: model.provider, id: model.id, api: model.api };
	if (!allStrings(resolvedModel)) throw new Error("invalid model identity");
	return {
		resolvedModel,
		contextWindow: positiveNumber(model.contextWindow),
		clampedOutputTokens: finiteNumber(options?.maxTokens),
		startedAt,
	};
}

function projectRow(
	run: RunSnapshot,
	started: RequestSnapshot,
	attemptOrdinal: number,
	requestOrdinal: number,
	requestedOutputTokens: number,
	message: AssistantMessage,
): UsageRow {
	const response = { provider: message.provider, model: message.model, api: message.api };
	const stopReason = message.stopReason;
	if (!allStrings(response) || !isStopReason(stopReason)) throw new Error("invalid response metadata");
	const row: UsageRow = {
		schemaVersion: 1,
		recordId: `${run.runId}:${attemptOrdinal}:${requestOrdinal}`,
		runId: run.runId,
		attemptOrdinal,
		requestOrdinal,
		sessionId: run.sessionId,
		branchAnchorId: run.branchAnchorId,
		workerRole: run.workerRole,
		requestedModel: run.requestedModel,
		resolvedModel: started.resolvedModel,
		modelFallback: run.modelFallback,
		response,
		startedAt: started.startedAt,
		completedAt: new Date().toISOString(),
		stopReason,
		usageProvenance: "pi-normalized-assistant-message",
		usageCompleteness: "unknown",
	};
	addString(row, "omVersion", run.omVersion);
	addString(row, "purpose", run.purpose);
	addString(row, "trigger", run.trigger);
	addString(row.response as Record<string, unknown>, "responseModel", message.responseModel);
	addString(row.response as Record<string, unknown>, "responseId", message.responseId);
	addNumber(row, "contextWindow", started.contextWindow);
	addNumber(row, "requestedOutputTokens", finiteNumber(requestedOutputTokens));
	addNumber(row, "clampedOutputTokens", started.clampedOutputTokens);
	const usage = projectUsage(message.usage);
	if (usage) row.usage = usage;
	return row;
}

function projectUsage(value: unknown): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object") return undefined;
	const source = value as Record<string, unknown>;
	const usage: Record<string, unknown> = {};
	for (const field of usageFields) addNumber(usage, field, finiteNumber(source[field]));
	const costValue = source.cost;
	if (costValue && typeof costValue === "object") {
		const cost: Record<string, unknown> = {};
		for (const field of costFields) addNumber(cost, field, finiteNumber((costValue as Record<string, unknown>)[field]));
		if (Object.keys(cost).length > 0) usage.cost = cost;
	}
	return Object.keys(usage).length > 0 ? usage : undefined;
}

function addString(target: Record<string, unknown>, field: string, value: unknown): void {
	if (typeof value === "string") target[field] = value;
}

function addNumber(target: Record<string, unknown>, field: string, value: number | undefined): void {
	if (value !== undefined) target[field] = value;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
	const number = finiteNumber(value);
	return number !== undefined && number > 0 ? number : undefined;
}

function allStrings(value: Record<string, unknown>): value is Record<string, string> {
	return Object.values(value).every((field) => typeof field === "string");
}

function isUuid(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function nullableString(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function optionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === "string";
}

function isWorkerRole(value: unknown): value is UsageWorkerRole {
	return value === "observer" || value === "reflector" || value === "dropper";
}

function isModelSelection(value: unknown): value is UsageModelSelection["requestedModel"]["selection"] {
	return value === "configured" || value === "session";
}

function isModelFallback(value: unknown): value is UsageModelSelection["modelFallback"] {
	return value === "none" || value === "configured-model-unavailable";
}

function isStopReason(value: unknown): value is AssistantMessage["stopReason"] {
	return value === "stop" || value === "toolUse" || value === "length" || value === "error" || value === "aborted";
}

function optionalPurpose(value: unknown): boolean {
	return value === undefined || value === "continuous-memory" || value === "pre-compaction-coverage";
}

function optionalTrigger(value: unknown): boolean {
	return value === undefined || value === "startup" || value === "activity" || value === "settled" || value === "progress";
}
