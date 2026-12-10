import { describe, expect, it, vi } from "vitest";

import { registerStatusCommand } from "../src/commands/status.js";
import { Runtime } from "../src/runtime.js";
import {
	compactionEntry,
	memoryDetails,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	reflection,
	reflectionsRecordedEntry,
	textCustomMessage,
	type TestEntry,
} from "./fixtures/session.js";

function setup(entries: TestEntry[], configure?: (runtime: Runtime) => void, model?: unknown) {
	let handler: ((args: unknown, ctx: any) => Promise<void>) | undefined;
	const pi = { registerCommand: vi.fn((_name: string, command: { handler: typeof handler }) => { handler = command.handler; }) };
	const runtime = new Runtime();
	runtime.configLoaded = true;
	runtime.config = { ...runtime.config, observeAfterTokens: 10, reflectAfterTokens: 20, compactAfterTokens: 30, observationsPoolTargetTokens: 20 };
	configure?.(runtime);
	registerStatusCommand(pi as any, runtime);
	const notify = vi.fn();
	const ctx = { cwd: "/tmp/project", ui: { notify }, sessionManager: { getBranch: () => entries }, model };
	return async () => {
		await handler!(undefined, ctx);
		return notify.mock.calls.at(-1)?.[0] as string;
	};
}

describe("/om:status", () => {
	it("shows physical pending source entries independently of estimated tokens", async () => {
		const zeroTokenSource = { ...textCustomMessage("raw-zero", ""), content: "" };
		const output = await setup([zeroTokenSource])();
		expect(output).toContain("Observer: 1 source entry (~0 tokens)");
		expect(output).not.toContain("%");
	});

	it("shows pending active observations and honest recorded/dropped counts", async () => {
		const obsA = observation("aaaaaaaaaaaa");
		const obsB = observation("bbbbbbbbbbbb");
		const entries = [
			textCustomMessage("raw-1", "source"),
			observationsRecordedEntry("obs", { observations: [obsA, obsB], coversUpToId: "raw-1" }),
			observationsDroppedEntry("drop", { observationIds: [obsA.id], coversUpToId: "obs" }),
		];
		const output = await setup(entries)();
		expect(output).toContain("Observations: 2 recorded / 1 dropped / 1 active");
		expect(output).toContain("Reflection: 1 active observation");
	});

	it("separates latest native compaction from the older OM snapshot", async () => {
		const obs = observation("aaaaaaaaaaaa");
		const om = { ...compactionEntry("om", { firstKeptEntryId: "raw-1", details: memoryDetails({ observations: [obs], reflections: [] }) }), timestamp: "2026-09-17T10:00:00.000Z" };
		const native = { ...compactionEntry("native", { firstKeptEntryId: "raw-2" }), timestamp: "2026-09-17T11:00:00.000Z", fromHook: false };
		const output = await setup([textCustomMessage("raw-1", "one"), om, textCustomMessage("raw-2", "two"), native])();
		expect(output).toContain("Published: native compaction at 2026-09-17T11:00:00.000Z");
		expect(output).toContain("last OM snapshot 2026-09-17T10:00:00.000Z");
	});

	it("distinguishes other-extension and unverified compactions from native", async () => {
		const other = { ...compactionEntry("other", { firstKeptEntryId: "raw-1", details: { type: "other" } as any }), timestamp: "2026-09-17T11:00:00.000Z", fromHook: true };
		const unverified = { ...compactionEntry("unknown", { firstKeptEntryId: "raw-2" }), timestamp: "2026-09-17T12:00:00.000Z" };
		expect(await setup([other])()).toContain("Published: other-extension compaction at 2026-09-17T11:00:00.000Z");
		expect(await setup([unverified])()).toContain("Published: unverified compaction at 2026-09-17T12:00:00.000Z");
	});

	it("does not borrow an older OM date when the newest OM snapshot is undated", async () => {
		const obs = observation("aaaaaaaaaaaa");
		const older = { ...compactionEntry("older", { firstKeptEntryId: "raw-1", details: memoryDetails({ observations: [obs], reflections: [] }) }), timestamp: "2026-09-17T09:00:00.000Z" };
		const newest = { ...compactionEntry("newest", { firstKeptEntryId: "raw-2", details: memoryDetails({ observations: [obs], reflections: [] }) }), timestamp: undefined };
		const native = { ...compactionEntry("native", { firstKeptEntryId: "raw-3" }), timestamp: "2026-09-17T11:00:00.000Z" };
		const output = await setup([textCustomMessage("raw-1", "one"), older, textCustomMessage("raw-2", "two"), newest, textCustomMessage("raw-3", "three"), native])();
		expect(output).toContain("last OM snapshot date unavailable");
		expect(output).not.toContain("last OM snapshot 2026-09-17T09:00:00.000Z");
		expect(output).not.toContain("no OM snapshot");
	});

	it("labels no compaction as unpublished and no OM snapshot", async () => {
		const output = await setup([])();
		expect(output).toContain("Published: unpublished · no OM snapshot");
	});

	it("shows passive mode, maintenance phase, pool pressure, and bounded lane errors", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "x".repeat(100) });
		const entries = [textCustomMessage("raw", "source"), observationsRecordedEntry("obs", { observations: [obs], coversUpToId: "raw" })];
		const output = await setup(entries, (runtime) => {
			runtime.config.passive = true;
			runtime.memory.maintenance.phase = "dropper";
			runtime.memory.maintenance.lastError = "x".repeat(300);
		})()
		expect(output).toContain("Passive: automatic memory workers");
		expect(output).toContain("maintenance cleaning");
		expect(output).toContain("over target");
		const errorLine = output.split("\n").find((line) => line.startsWith("Maintenance cleaning error:"));
		expect(errorLine?.length).toBeLessThan(200);
	});

	it("labels blocked reflector and dropper errors by the stage that failed", async () => {
		for (const [phase, label] of [["reflector", "reflecting"], ["dropper", "cleaning"]] as const) {
			const output = await setup([], (runtime) => {
				runtime.memory.maintenance.phase = "blocked";
				runtime.memory.maintenance.lastErrorPhase = phase;
				runtime.memory.maintenance.lastError = "model unavailable";
			})();
			expect(output).toContain(`Maintenance ${label} error: model unavailable`);
		}
	});

	it("shows administrative reflection coverage as zero model backlog", async () => {
		const obs = observation("aaaaaaaaaaaa");
		const ref = reflection("eeeeeeeeeeee", [obs.id]);
		const entries = [
			textCustomMessage("raw", "source"),
			observationsRecordedEntry("obs", { observations: [obs], coversUpToId: "raw" }),
			reflectionsRecordedEntry("ref", { reflections: [ref], coversUpToId: "raw", observationEntryId: "obs" }),
		];
		const output = await setup(entries)();
		expect(output).toContain("Reflection: 0 active observations");
	});

	it("calls retained source after compaction a source clock rather than publication lag", async () => {
		const entries = [
			textCustomMessage("raw-1", "retained"),
			compactionEntry("native", { firstKeptEntryId: "raw-1" }),
		];
		const output = await setup(entries)();
		expect(output).toContain("Compaction source clock (retained tail included): ~2 / 30 estimated source tokens");
		expect(output).not.toContain("Publication lag");
	});

	it("uses model context for the compaction source clock without percentages", async () => {
		const output = await setup([], (runtime) => {
			runtime.config.compactAfterTokensMode = "ratio";
			runtime.config.compactAfterTokensRatio = 0.5;
		}, { contextWindow: 100_000 })();
		expect(output).toContain("Compaction source clock (retained tail included): ~0 / 50,000 estimated source tokens");
		expect(output).not.toContain("%");
	});
});
