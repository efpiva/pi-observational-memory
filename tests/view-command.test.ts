import { describe, expect, it, vi } from "vitest";

import { registerViewCommand } from "../src/commands/view.js";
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

function setup(entries: TestEntry[], clipboardResult = true) {
	let handler: ((args: unknown, ctx: any) => Promise<void>) | undefined;
	const pi = { registerCommand: vi.fn((_name: string, command: { handler: typeof handler }) => { handler = command.handler; }) };
	const copyToClipboard = vi.fn(async () => clipboardResult);
	registerViewCommand(pi as any, { ensureConfig: vi.fn() } as any, { copyToClipboard });
	const notify = vi.fn();
	const ctx = { cwd: "/tmp/project", ui: { notify }, sessionManager: { getBranch: () => entries } };
	return async (args: unknown = []) => {
		await handler!(args, ctx);
		return { output: notify.mock.calls.at(-1)?.[0] as string, copied: copyToClipboard.mock.calls.at(-1)?.[0] as string | undefined, copyToClipboard };
	};
}

describe("/om:view", () => {
	it("labels an absent published snapshot honestly and copies exactly that view", async () => {
		const { output, copied } = await setup([])();
		expect(copied).toContain("── Last published OM memory · no snapshot ──");
		expect(copied).toContain("No OM snapshot has been published.");
		expect(output).toBe(`${copied}\n\nCopied /om:view output to clipboard.`);
	});

	it("labels the last published OM snapshot with its actual date", async () => {
		const obs = observation("aaaaaaaaaaaa");
		const entry = { ...compactionEntry("om", { firstKeptEntryId: "raw", details: memoryDetails({ observations: [obs], reflections: [] }) }), timestamp: "2026-09-17T10:00:00.000Z" };
		const { copied } = await setup([textCustomMessage("raw", "source"), entry])();
		expect(copied).toContain("Last published OM memory · 2026-09-17T10:00:00.000Z");
		expect(copied).toContain("Latest actual compaction: OM at 2026-09-17T10:00:00.000Z.");
		expect(copied).toContain("Active records after the snapshot are not shown here.");
		expect(copied).toContain(obs.id);
	});

	it("does not borrow an older date for an undated newest OM snapshot", async () => {
		const obs = observation("aaaaaaaaaaaa");
		const older = { ...compactionEntry("older", { firstKeptEntryId: "raw-1", details: memoryDetails({ observations: [obs], reflections: [] }) }), timestamp: "2026-09-17T09:00:00.000Z" };
		const newest = { ...compactionEntry("newest", { firstKeptEntryId: "raw-2", details: memoryDetails({ observations: [obs], reflections: [] }) }), timestamp: undefined };
		const native = { ...compactionEntry("native", { firstKeptEntryId: "raw-3" }), timestamp: "2026-09-17T11:00:00.000Z" };
		const { copied } = await setup([textCustomMessage("raw-1", "one"), older, textCustomMessage("raw-2", "two"), newest, textCustomMessage("raw-3", "three"), native])();
		expect(copied).toContain("Last published OM memory · date unavailable");
		expect(copied).not.toContain("Last published OM memory · 2026-09-17T09:00:00.000Z");
		expect(copied).not.toContain("No OM snapshot has been published");
	});

	it("states when a newer native compaction follows the OM snapshot", async () => {
		const obs = observation("aaaaaaaaaaaa");
		const om = { ...compactionEntry("om", { firstKeptEntryId: "raw-1", details: memoryDetails({ observations: [obs], reflections: [] }) }), timestamp: "2026-09-17T10:00:00.000Z" };
		const native = { ...compactionEntry("native", { firstKeptEntryId: "raw-2" }), timestamp: "2026-09-17T11:00:00.000Z", fromHook: false };
		const { copied } = await setup([textCustomMessage("raw-1", "one"), om, textCustomMessage("raw-2", "two"), native])();
		expect(copied).toContain("Last published OM memory · 2026-09-17T10:00:00.000Z");
		expect(copied).toContain("Latest actual compaction: native at 2026-09-17T11:00:00.000Z.");
	});

	it("full means current active memory after drops, not all history", async () => {
		const dropped = observation("aaaaaaaaaaaa", { content: "dropped content" });
		const active = observation("bbbbbbbbbbbb", { content: "active content" });
		const ref = reflection("eeeeeeeeeeee", [active.id]);
		const entries = [
			textCustomMessage("raw", "source"),
			observationsRecordedEntry("obs", { observations: [dropped, active], coversUpToId: "raw" }),
			reflectionsRecordedEntry("ref", { reflections: [ref], coversUpToId: "raw", observationEntryId: "obs" }),
			observationsDroppedEntry("drop", { observationIds: [dropped.id], coversUpToId: "ref" }),
		];
		const { copied } = await setup(entries)(["full"]);
		expect(copied).toContain("── Current active memory (after drops) ──");
		expect(copied).toContain("2 total recorded observations; 1 dropped");
		expect(copied).toContain("not all historical records");
		expect(copied).toContain(active.id);
		expect(copied).not.toContain(dropped.content);
	});

	it("preserves output when mocked clipboard copying fails", async () => {
		const { output, copied } = await setup([], false)();
		expect(output).toBe(`${copied}\n\nWarning: failed to copy /om:view output to clipboard.`);
	});

	it("rejects unsupported arguments without clipboard side effects", async () => {
		const { output, copyToClipboard } = await setup([])(["diff"]);
		expect(output).toBe("Usage: /om:view [full]");
		expect(copyToClipboard).not.toHaveBeenCalled();
	});
});
