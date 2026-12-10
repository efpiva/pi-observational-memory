import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ agentDir: "" }));
const fsMock = vi.hoisted(() => ({ appendCalls: 0, failNextAppend: false }));
vi.mock("node:fs", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs")>();
	return {
		...original,
		appendFileSync: (...args: Parameters<typeof original.appendFileSync>) => {
			fsMock.appendCalls++;
			if (fsMock.failNextAppend) {
				fsMock.failNextAppend = false;
				original.writeFileSync(args[0], String(args[1]).slice(0, 5), { flag: "a" });
				throw new Error("USAGE_PRIVATE_SENTINEL");
			}
			return original.appendFileSync(...args);
		},
	};
});
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({

	...await importOriginal<any>(),
	getAgentDir: () => mock.agentDir,
}));

import { createUsageRun } from "../src/usage-log.js";
import { usageInput, usageMessage, usageModel } from "./fixtures/usage.js";

let root: string;

function usageDir(): string {
	return join(mock.agentDir, "observational-memory", "usage");
}

function rows(): Record<string, unknown>[] {
	const files = readdirSync(usageDir());
	return files.flatMap((file) => readFileSync(join(usageDir(), file), "utf8").trimEnd().split("\n").map(JSON.parse));
}

function readUsageFixture(raw: string): { accepted: Record<string, unknown>[]; duplicates: string[]; conflicts: string[]; unsupported: number[]; partial: boolean } {
	const accepted = new Map<string, Record<string, unknown>>();
	const duplicates: string[] = [];
	const conflicts: string[] = [];
	const unsupported: number[] = [];
	const lines = raw.split("\n");
	const partial = lines.at(-1) !== "";
	for (const line of lines.slice(0, partial ? -1 : undefined)) {
		if (!line) continue;
		const row = JSON.parse(line) as Record<string, unknown>;
		if (row.schemaVersion !== 1) { unsupported.push(Number(row.schemaVersion)); continue; }
		const prior = accepted.get(String(row.recordId));
		if (!prior) accepted.set(String(row.recordId), row);
		else if (JSON.stringify(prior) === JSON.stringify(row)) duplicates.push(String(row.recordId));
		else conflicts.push(String(row.recordId));
	}
	return { accepted: [...accepted.values()], duplicates, conflicts, unsupported, partial };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "om-usage-test-"));
	mock.agentDir = root;
	fsMock.appendCalls = 0;
	fsMock.failNextAppend = false;
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

describe("createUsageRun", () => {
	it("writes one allowlisted row and does not double count completion", () => {
		const warn = vi.fn();
		const run = createUsageRun(usageInput, warn);
		expect(existsSync(usageDir())).toBe(false);
		const complete = run.forAttempt(2, 32000).beginRequest(usageModel, { maxTokens: 16000 });
		const message = usageMessage({ responseId: "synthetic-response-3" });
		(message.usage as any).reasoning = 60;
		(message.usage as any).cacheWrite1h = 0;
		(message.usage as any).privatePayload = "USAGE_PRIVATE_SENTINEL";
		(message as any).errorMessage = "USAGE_PRIVATE_SENTINEL";
		message.content = [{ type: "text", text: "USAGE_PRIVATE_SENTINEL" }];
		complete(message);
		complete(message);
		const files = readdirSync(usageDir());
		expect(files).toHaveLength(1);
		const raw = readFileSync(join(usageDir(), files[0]), "utf8");
		expect(raw.endsWith("\n")).toBe(true);
		const parsed = raw.trimEnd().split("\n").map(JSON.parse);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]).toMatchObject({
			schemaVersion: 1, sessionId: "session-a", branchAnchorId: "leaf-a",
			workerRole: "observer", attemptOrdinal: 2, requestOrdinal: 1,
			usageProvenance: "pi-normalized-assistant-message", usageCompleteness: "unknown",
			usage: { input: 1200, output: 180, cacheRead: 800, cacheWrite: 0,
				reasoning: 60, cacheWrite1h: 0, totalTokens: 2180 },
			contextWindow: 128000, requestedOutputTokens: 32000, clampedOutputTokens: 16000,
		});
		expect(parsed[0].recordId).toBe(`${parsed[0].runId}:2:1`);
		expect(files[0]).toBe(`${parsed[0].runId}.jsonl`);
		expect(raw).not.toContain("USAGE_PRIVATE_SENTINEL");
		expect(warn).not.toHaveBeenCalled();
	});

	it("numbers requests independently for each attempt", () => {
		const run = createUsageRun(usageInput);
		run.forAttempt(1, 10).beginRequest(usageModel) (usageMessage());
		run.forAttempt(1, 10).beginRequest(usageModel) (usageMessage());
		run.forAttempt(2, 10).beginRequest(usageModel) (usageMessage());
		expect(rows().map((row) => [row.attemptOrdinal, row.requestOrdinal])).toEqual([[1, 1], [1, 2], [2, 1]]);
	});

	it("uses distinct generated UUID files and skips batches with no responses", () => {
		createUsageRun(usageInput).forAttempt(1, 10);
		expect(existsSync(usageDir())).toBe(false);
		const first = createUsageRun(usageInput);
		const second = createUsageRun(usageInput);
		first.forAttempt(1, 10).beginRequest(usageModel)(usageMessage());
		second.forAttempt(1, 10).beginRequest(usageModel)(usageMessage());
		const files = readdirSync(usageDir());
		expect(files).toHaveLength(2);
		expect(new Set(files).size).toBe(2);
		expect(files.every((file) => /^[0-9a-f-]{36}\.jsonl$/.test(file))).toBe(true);
	});

	it("omits unavailable usage, preserves observed zeros and does not recompute totals", () => {
		const run = createUsageRun({ ...usageInput, sessionId: null, branchAnchorId: null });
		run.forAttempt(1, 10).beginRequest(usageModel)(usageMessage({ usage: undefined as any }));
		run.forAttempt(1, 10).beginRequest(usageModel)(usageMessage({ usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 999,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		} }));
		const parsed = rows();
		expect(parsed[0]).not.toHaveProperty("usage");
		expect(parsed[0]).toMatchObject({ sessionId: null, branchAnchorId: null, usageCompleteness: "unknown" });
		expect(parsed[1]).toMatchObject({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 999 } });
	});

	it("retains a valid captured UUID and disables an invalid path-like UUID", () => {
		const runId = "5af220e7-ee1b-480f-8a7d-ed5a23342c54";
		createUsageRun({ ...usageInput, runId }).forAttempt(1, 10).beginRequest(usageModel)(usageMessage());
		expect(readdirSync(usageDir())).toEqual([`${runId}.jsonl`]);
		const warning = vi.fn();
		createUsageRun({ ...usageInput, runId: "../../private" }, warning).forAttempt(1, 10).beginRequest(usageModel)(usageMessage());
		expect(readdirSync(usageDir())).toEqual([`${runId}.jsonl`]);
		expect(warning).toHaveBeenCalledExactlyOnceWith("initialization");
	});

	it("rejects nonscalar run metadata instead of serializing it", () => {
		const warning = vi.fn();
		const unsafe = {
			...usageInput,
			sessionId: { toJSON: () => "USAGE_PRIVATE_SENTINEL" },
		} as any;
		createUsageRun(unsafe, warning).forAttempt(1, 10).beginRequest(usageModel)(usageMessage());
		expect(existsSync(usageDir())).toBe(false);
		expect(warning).toHaveBeenCalledExactlyOnceWith("initialization");
	});

	it("snapshots origin and model metadata before later mutation", () => {
		const input = structuredClone(usageInput);
		const model = structuredClone(usageModel) as typeof usageModel;
		const complete = createUsageRun(input).forAttempt(1, 10).beginRequest(model);
		input.sessionId = "changed";
		input.requestedModel.id = "changed";
		model.id = "changed";
		complete(usageMessage());
		expect(rows()[0]).toMatchObject({
			sessionId: "session-a", requestedModel: { id: "usage-test" }, resolvedModel: { id: "usage-test" },
		});
	});

	it("uses owner-only mode bits for new directories and files on POSIX", () => {
		createUsageRun(usageInput).forAttempt(1, 10).beginRequest(usageModel)(usageMessage());
		if (process.platform !== "win32") {
			expect(statSync(usageDir()).mode & 0o077).toBe(0);
			expect(statSync(join(usageDir(), readdirSync(usageDir())[0])).mode & 0o077).toBe(0);
		}
	});

	it("disables one run after a partial append failure without affecting another", () => {
		fsMock.failNextAppend = true;
		const warning = vi.fn();
		const failed = createUsageRun(usageInput, warning);
		const first = failed.forAttempt(1, 10).beginRequest(usageModel);
		const second = failed.forAttempt(1, 10).beginRequest(usageModel);
		expect(() => { first(usageMessage()); second(usageMessage()); }).not.toThrow();
		expect(warning).toHaveBeenCalledExactlyOnceWith("storage");
		expect(fsMock.appendCalls).toBe(1);
		createUsageRun(usageInput).forAttempt(1, 10).beginRequest(usageModel)(usageMessage());
		expect(fsMock.appendCalls).toBe(2);
	});

	it("rejects malformed stop reasons without invoking provider serialization", () => {
		const warning = vi.fn();
		const toJSON = vi.fn(() => "USAGE_PRIVATE_SENTINEL");
		const message = usageMessage({ stopReason: { toJSON } as any });
		const complete = createUsageRun(usageInput, warning).forAttempt(1, 10).beginRequest(usageModel);
		expect(() => complete(message)).not.toThrow();
		expect(toJSON).not.toHaveBeenCalled();
		expect(existsSync(usageDir())).toBe(false);
		expect(warning).toHaveBeenCalledExactlyOnceWith("projection");
	});

	it("contains projection, serialization, and warning failures without leaking details", () => {
		const warning = vi.fn(() => { throw new Error("USAGE_PRIVATE_SENTINEL"); });
		const usage = usageMessage();
		Object.defineProperty(usage, "usage", { get() { throw new Error("USAGE_PRIVATE_SENTINEL"); } });
		const complete = createUsageRun(usageInput, warning).forAttempt(1, 10).beginRequest(usageModel);
		expect(() => complete(usage)).not.toThrow();
		expect(warning).toHaveBeenCalledExactlyOnceWith("projection");
		expect(existsSync(usageDir())).toBe(false);
	});

	it("contains JSON serialization failures with a fixed warning code", () => {
		const warning = vi.fn();
		const stringify = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
			throw new Error("USAGE_PRIVATE_SENTINEL");
		});
		const complete = createUsageRun(usageInput, warning).forAttempt(1, 10).beginRequest(usageModel);
		expect(() => complete(usageMessage())).not.toThrow();
		expect(warning).toHaveBeenCalledExactlyOnceWith("serialization");
		expect(existsSync(usageDir())).toBe(false);
		stringify.mockRestore();
	});

	it("keeps reader-facing duplicate, conflict, unsupported, and partial-tail states distinct", () => {
		createUsageRun(usageInput).forAttempt(1, 10).beginRequest(usageModel)(usageMessage({ responseId: "reader-fixture" }));
		const file = join(usageDir(), readdirSync(usageDir())[0]);
		const row = JSON.parse(readFileSync(file, "utf8"));
		const conflict = { ...row, usage: { ...row.usage, input: 999 } };
		const unsupported = { ...row, recordId: "unsupported", schemaVersion: 2 };
		const fixture = `${JSON.stringify(row)}\n${JSON.stringify(row)}\n${JSON.stringify(conflict)}\n${JSON.stringify(unsupported)}\n{\"recordId\":`;
		const before = readFileSync(file, "utf8");
		expect(readUsageFixture(fixture)).toEqual({ accepted: [row], duplicates: [row.recordId], conflicts: [row.recordId], unsupported: [2], partial: true });
		expect(readFileSync(file, "utf8")).toBe(before);
	});
});
