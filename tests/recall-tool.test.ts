import { describe, expect, it, vi } from "vitest";

import {
	RECALL_OBSERVATION_TOOL_NAME,
	formatRecallCallForTui,
	formatRecallRenderedResultForTui,
	recallObservationTool,
	registerRecallTool,
} from "../src/tools/recall-observation.js";
import {
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2ObservationEntry,
	rawMessage,
	reflection,
	reflectionsRecordedEntry,
	type TestEntry,
} from "./fixtures/session.js";

function fakeCtx(entries: TestEntry[]) {
	const getBranch = vi.fn(() => entries);
	const getEntries = vi.fn(() => {
		throw new Error("recall tool must not use getEntries");
	});
	return { ctx: { sessionManager: { getBranch, getEntries } }, getBranch, getEntries };
}

async function execute(id: string, entries: TestEntry[]) {
	const { ctx, getBranch, getEntries } = fakeCtx(entries);
	const result = await recallObservationTool.execute("tool-1", { id }, undefined as any, undefined as any, ctx as any);
	const text = result.content.filter((part): part is { type: "text"; text: string } => part.type === "text").map((part) => part.text).join("\n");
	return { result, text, getBranch, getEntries };
}

describe("V3 recall tool", () => {
	it("keeps the public tool name and TUI call rendering", () => {
		const pi = { registerTool: vi.fn() };
		registerRecallTool(pi as any);

		expect(RECALL_OBSERVATION_TOOL_NAME).toBe("recall");
		expect(recallObservationTool.name).toBe("recall");
		expect(recallObservationTool.label).toBe("Recall memory evidence");
		expect(formatRecallCallForTui("aaaaaaaaaaaa")).toBe("recall aaaaaaaaaaaa");
		expect(pi.registerTool).toHaveBeenCalledWith(recallObservationTool);
	});

	it("renders active observation source evidence", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "User likes tea.", sourceEntryIds: ["raw-1"] });
		const entries = [rawMessage("raw-1", "I like tea."), observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" })];

		const { result, text, getBranch, getEntries } = await execute("aaaaaaaaaaaa", entries);

		expect(getBranch).toHaveBeenCalledOnce();
		expect(getEntries).not.toHaveBeenCalled();
		expect(result.details?.status).toBe("ok");
		expect(result.details?.matches[0].observation.status).toBe("active");
		expect(text).toContain("I like tea.");
		expect(formatRecallRenderedResultForTui(result as any, false)).toContain("✓ observation");
	});

	it("renders dropped observations as recallable but dropped", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "User likes tea.", sourceEntryIds: ["raw-1"] });
		const entries = [
			rawMessage("raw-1", "I like tea."),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "om-obs" }),
		];

		const { result, text } = await execute("aaaaaaaaaaaa", entries);
		const tui = formatRecallRenderedResultForTui(result as any, false);

		expect(result.details?.matches[0].observation.status).toBe("dropped");
		expect(text).toContain("dropped from active memory but remains recallable");
		expect(tui).toContain("[dropped]");
	});

	it("renders reflection recall with supporting observations and sources", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "User likes tea.", sourceEntryIds: ["raw-1"] });
		const ref = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "User likes tea." });
		const entries = [
			rawMessage("raw-1", "I like tea."),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref", { reflections: [ref], coversUpToId: "om-obs" }),
		];

		const { result, text } = await execute("eeeeeeeeeeee", entries);

		expect(result.details?.status).toBe("ok");
		expect(result.details?.reflections).toHaveLength(1);
		expect(result.details?.observations).toHaveLength(1);
		expect(text).toContain("Reflections:");
		expect(text).toContain("[eeeeeeeeeeee] User likes tea.");
		expect(text).toContain("Observations:");
		expect(text).toContain("Sources:");
		expect(text).toContain("I like tea.");
	});

	it("recovers exact Bash and empty assistant failure evidence through dropped and reflection lookups", async () => {
		const bashObservation = observation("aaaaaaaaaaaa", { content: "Build output evidence.", sourceEntryIds: ["bash-1", "bash-excluded"] });
		const errorObservation = observation("bbbbbbbbbbbb", { content: "Provider failure evidence.", sourceEntryIds: ["assistant-error", "assistant-abort"] });
		const durableReflection = reflection("eeeeeeeeeeee", ["bbbbbbbbbbbb"], { content: "Provider failures are recoverable." });
		const entries: TestEntry[] = [
			{
				type: "message", id: "bash-1", parentId: null, timestamp: "2026-05-02T10:00:00.000Z",
				message: { role: "bashExecution", command: "printf exact", output: `exact output\n${"z".repeat(12_000)}`, exitCode: 7, cancelled: false, truncated: true, fullOutputPath: "/tmp/full-output", timestamp: Date.parse("2026-05-02T10:01:00.000Z") },
			},
			{
				type: "message", id: "bash-excluded", parentId: null, timestamp: "2026-05-02T10:00:00.000Z",
				message: { role: "bashExecution", command: "secret command", output: "secret output", cancelled: false, truncated: true, fullOutputPath: "/tmp/secret", excludeFromContext: true },
			},
			{
				type: "message", id: "assistant-error", parentId: null, timestamp: "2026-05-02T10:02:00.000Z",
				message: { role: "assistant", content: [], stopReason: "error", errorMessage: "provider unavailable", rawStopReason: "upstream_503" },
			},
			{
				type: "message", id: "assistant-abort", parentId: null, timestamp: "2026-05-02T10:03:00.000Z",
				message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "cancelled by owner", rawStopReason: "abort_signal" },
			},
			observationsRecordedEntry("om-obs", { observations: [bashObservation, errorObservation], coversUpToId: "assistant-abort" }),
			reflectionsRecordedEntry("om-ref", { reflections: [durableReflection], coversUpToId: "om-obs" }),
			observationsDroppedEntry("om-drop", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "om-ref" }),
		];
		const snapshot = structuredClone(entries);

		const dropped = await execute("aaaaaaaaaaaa", entries);
		const reflected = await execute("eeeeeeeeeeee", entries);

		expect(entries).toEqual(snapshot);
		expect(dropped.result.details?.matches[0].observation.status).toBe("dropped");
		expect(dropped.text).toContain("Command: printf exact");
		expect(dropped.text).toContain(`exact output\n${"z".repeat(12_000)}`);
		expect(dropped.text).toContain("Exit code: 7");
		expect(dropped.text).toContain("Output truncated: yes");
		expect(dropped.text).toContain("Full output path: /tmp/full-output");
		expect(dropped.text).toContain("Bash execution intentionally excluded from context");
		expect(dropped.text).not.toContain("secret command");
		expect(dropped.text).not.toContain("secret output");
		expect(dropped.text).not.toContain("/tmp/secret");
		expect(reflected.text).toContain("[empty assistant error result]");
		expect(reflected.text).toContain("Error message: provider unavailable");
		expect(reflected.text).toContain("Raw stop reason: upstream_503");
		expect(reflected.text).toContain("[empty assistant aborted result]");
		expect(reflected.text).toContain("Error message: cancelled by owner");
		expect(reflected.text).toContain("Raw stop reason: abort_signal");
	});

	it("reports missing sources as partial", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["missing-raw"] });
		const entries = [observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "om-obs" })];

		const { result, text } = await execute("aaaaaaaaaaaa", entries);

		expect(result.details?.status).toBe("partial");
		expect(result.details?.missingSourceEntryIds).toEqual(["missing-raw"]);
		expect(text).toContain("missing: missing-raw");
	});

	it("reports invalid ids without reading the branch", async () => {
		const { result, text, getBranch } = await execute("not-valid", []);

		expect(result.details?.status).toBe("invalid_id");
		expect(text).toContain("Memory id must be 12 lowercase hex characters");
		expect(getBranch).not.toHaveBeenCalled();
	});

	it("reports not found and ignores old V2 memory", async () => {
		const entries = [oldV2ObservationEntry("v2-obs")];

		const { result, text } = await execute("aaaaaaaaaaaa", entries);

		expect(result.details?.status).toBe("not_found");
		expect(text).toContain("No observation or reflection with id aaaaaaaaaaaa was found");
	});
});
