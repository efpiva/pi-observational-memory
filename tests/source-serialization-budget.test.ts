import { describe, expect, it } from "vitest";

import { renderRecallSourceEntry, serializeSourceAddressedBranchEntries } from "../src/serialize.js";
import { estimateStringTokens } from "../src/tokens.js";

function customEntry(id: string, content: string) {
	return {
		type: "custom_message",
		id,
		timestamp: "2026-05-02T10:00:00.000Z",
		content,
	};
}

function bashExecutionEntry(id: string, overrides: Record<string, unknown> = {}) {
	return {
		type: "message",
		id,
		timestamp: "2026-05-02T10:00:00.000Z",
		message: {
			role: "bashExecution",
			command: "printf 'DISTINCTIVE-COMMAND'",
			output: "DISTINCTIVE-OUTPUT",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
			...overrides,
		},
	};
}

function toolResultEntry(id: string, text: string) {
	return {
		type: "message",
		id,
		timestamp: "2026-05-02T10:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: "tool-1",
			toolName: "bash",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
		},
	};
}

describe("source-addressed serialization budget", () => {
	it("preserves all source blocks when they fit", () => {
		const entries = [
			customEntry("raw-1", "first"),
			customEntry("raw-2", "second"),
		];
		const result = serializeSourceAddressedBranchEntries(entries, {
			maxTokens: 1_000,
		});

		expect(result.sourceEntryIds).toEqual(["raw-1", "raw-2"]);
		expect(result.truncatedSourceEntryIds).toEqual([]);
		expect(result.text).toContain("[Source entry id: raw-1]");
		expect(result.text).toContain("[Source entry id: raw-2]");
		expect(result.estimatedTokens).toBe(estimateStringTokens(result.text));
	});

	it("keeps later complete entries for the next run when the budget is full", () => {
		const first = customEntry("raw-1", "a".repeat(80));
		const second = customEntry("raw-2", "b".repeat(80));
		const firstOnly = serializeSourceAddressedBranchEntries([first]);
		const result = serializeSourceAddressedBranchEntries([first, second], {
			maxTokens: firstOnly.estimatedTokens,
		});

		expect(result.sourceEntryIds).toEqual(["raw-1"]);
		expect(result.truncatedSourceEntryIds).toEqual([]);
		expect(result.text).not.toContain("raw-2");
	});

	it("returns no source instead of truncating the source label under an unusably small budget", () => {
		const result = serializeSourceAddressedBranchEntries(
			[customEntry("raw-1", "content")],
			{ maxTokens: 1 },
		);

		expect(result).toEqual({
			text: "",
			sourceEntryIds: [],
			estimatedTokens: 0,
			truncatedSourceEntryIds: ["raw-1"],
		});
	});

	it("serializes Pi bashExecution command and recorded output without losing the source label", () => {
		const result = serializeSourceAddressedBranchEntries([bashExecutionEntry("raw-bash")], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual(["raw-bash"]);
		expect(result.truncatedSourceEntryIds).toEqual([]);
		expect(result.text).toContain("[Source entry id: raw-bash]");
		expect(result.text).toContain("[Bash execution");
		expect(result.text).toContain("Command: printf 'DISTINCTIVE-COMMAND'");
		expect(result.text).toContain("Output:\nDISTINCTIVE-OUTPUT");
		expect(result.text).toContain("Exit code: 0");
	});

	it("preserves an intentionally context-excluded bashExecution without exposing command or output", () => {
		const result = serializeSourceAddressedBranchEntries([
			bashExecutionEntry("raw-excluded", { excludeFromContext: true }),
		], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual(["raw-excluded"]);
		expect(result.text).toContain("[Bash execution intentionally excluded from context");
		expect(result.text).not.toContain("DISTINCTIVE-COMMAND");
		expect(result.text).not.toContain("DISTINCTIVE-OUTPUT");
	});

	it("stops at an unsupported source instead of covering it through a later source id", () => {
		const unsupported = {
			type: "message",
			id: "raw-unsupported",
			timestamp: "2026-05-02T10:00:00.000Z",
			message: { role: "unknown", payload: "DISTINCTIVE-UNSUPPORTED" },
		};
		const result = serializeSourceAddressedBranchEntries([
			unsupported,
			customEntry("raw-later", "later supported content"),
		], { maxTokens: 1_000 });

		expect(result).toEqual({
			text: "",
			sourceEntryIds: [],
			estimatedTokens: 0,
			truncatedSourceEntryIds: [],
		});
	});

	it("strict mode preserves surrounding user text and replaces a known image with a payload-free placeholder", () => {
		const multimodal = {
			type: "message",
			id: "raw-image",
			timestamp: "2026-05-02T10:00:00.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "TEXT-BEFORE" },
					{ type: "image", data: "SENSITIVE-IMAGE-DATA-SENTINEL", mimeType: "image/png" },
					{ type: "text", text: "TEXT-AFTER" },
				],
				timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
			},
		};
		const result = serializeSourceAddressedBranchEntries([
			multimodal,
			customEntry("raw-later", "later supported content"),
		], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual(["raw-image", "raw-later"]);
		expect(result.text).toMatch(/TEXT-BEFORE[\s\S]*\[image content not supplied to text observer\][\s\S]*TEXT-AFTER/);
		expect(result.text).not.toContain("SENSITIVE-IMAGE-DATA-SENTINEL");
	});

	it.each([
		["null", null],
		["number", 42],
		["object", { url: "https://example.invalid/sensitive-image" }],
	] as const)("strict mode rejects a %s image data value before later text", (_label, data) => {
		const malformed = {
			type: "message",
			id: "raw-malformed-image",
			timestamp: "2026-05-02T10:00:00.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "TEXT-BEFORE" },
					{ type: "image", data, mimeType: "image/png" },
					{ type: "text", text: "TEXT-AFTER" },
				],
				timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
			},
		};
		const result = serializeSourceAddressedBranchEntries([
			malformed,
			customEntry("raw-later", "later source must remain uncovered"),
		], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual([]);
		expect(result.text).toBe("");
	});

	it("strict mode rejects an image data accessor without invoking it or crossing to later text", () => {
		const image: Record<string, unknown> = { type: "image", mimeType: "image/png" };
		const getter = () => { throw new Error("IMAGE DATA GETTER MUST NOT RUN"); };
		Object.defineProperty(image, "data", { enumerable: true, get: getter });
		const malformed = {
			type: "message",
			id: "raw-accessor-image",
			timestamp: "2026-05-02T10:00:00.000Z",
			message: {
				role: "user",
				content: [{ type: "text", text: "before" }, image, { type: "text", text: "after" }],
				timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
			},
		};

		expect(() => serializeSourceAddressedBranchEntries([
			malformed,
			customEntry("raw-later", "later source must remain uncovered"),
		], { maxTokens: 1_000 })).not.toThrow();
		const result = serializeSourceAddressedBranchEntries([malformed], { maxTokens: 1_000 });
		expect(result.sourceEntryIds).toEqual([]);
		expect(result.text).toBe("");
	});

	it("strict mode preserves tool-result text around a known image without exposing payload", () => {
		const toolResult = toolResultEntry("raw-tool-image", "ignored");
		(toolResult.message as any).content = [
			{ type: "text", text: "TOOL-TEXT-BEFORE" },
			{ type: "image", data: "SENSITIVE-TOOL-IMAGE-SENTINEL", mimeType: "image/jpeg" },
			{ type: "text", text: "TOOL-TEXT-AFTER" },
		];
		const result = serializeSourceAddressedBranchEntries([toolResult], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual(["raw-tool-image"]);
		expect(result.text).toMatch(/TOOL-TEXT-BEFORE[\s\S]*\[image content not supplied to text observer\][\s\S]*TOOL-TEXT-AFTER/);
		expect(result.text).not.toContain("SENSITIVE-TOOL-IMAGE-SENTINEL");
	});

	it("treats an unknown assistant content block as unsupported instead of covering it", () => {
		const unsupportedAssistant = {
			type: "message",
			id: "raw-assistant",
			timestamp: "2026-05-02T10:00:00.000Z",
			message: {
				role: "assistant",
				content: [{ type: "future-content", value: "DISTINCTIVE-FUTURE-CONTENT" }],
				timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
			},
		};
		const result = serializeSourceAddressedBranchEntries([unsupportedAssistant], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual([]);
		expect(result.text).toBe("");
	});

	it.each([
		["error", "provider returned an empty error"],
		["aborted", undefined],
	] as const)("strict mode serializes empty assistant %s metadata", (stopReason, errorMessage) => {
		const entry = {
			type: "message",
			id: `raw-${stopReason}`,
			timestamp: "2026-05-02T10:00:00.000Z",
			message: {
				role: "assistant",
				content: [],
				stopReason,
				...(errorMessage ? { errorMessage } : {}),
				timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
			},
		};
		const result = serializeSourceAddressedBranchEntries([entry], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual([`raw-${stopReason}`]);
		expect(result.text).toContain(`Stop reason: ${stopReason}`);
		if (errorMessage) expect(result.text).toContain(`Error message: ${errorMessage}`);
	});

	it.each([
		{ label: "no blocks", content: [] },
		{ label: "empty signed text", content: [{ type: "text", text: "", textSignature: "OPAQUE-SIGNATURE" }] },
	])("preserves coverage through an empty successful assistant with $label", ({ content }) => {
		const entry = {
			type: "message",
			id: "raw-empty-stop",
			timestamp: "2026-05-02T10:00:00.000Z",
			message: { role: "assistant", content, stopReason: "stop", timestamp: Date.now() },
		};
		const result = serializeSourceAddressedBranchEntries([
			entry,
			customEntry("raw-later", "later supported content"),
		], { maxTokens: 1_000 });

		expect(result.sourceEntryIds).toEqual(["raw-empty-stop", "raw-later"]);
		expect(result.truncatedSourceEntryIds).toEqual([]);
		expect(result.text).toContain("[Source entry id: raw-empty-stop]");
		expect(result.text).toContain("[empty assistant stop result]");
		expect(result.text).toContain("Stop reason: stop");
		expect(result.text).toContain("later supported content");
		expect(result.text).not.toContain("OPAQUE-SIGNATURE");
		expect(renderRecallSourceEntry(entry)).toContain("[empty assistant stop result]");
	});

	it("strict structural dry-run drains the synthetic target shape without unsupported or truncated entries", () => {
		const entries: any[] = [];
		for (let i = 0; i < 9_205; i++) entries.push(customEntry(`text-${i}`, `ordinary text ${i}`));
		for (let i = 0; i < 77; i++) entries.push({
			type: "message",
			id: `error-${i}`,
			timestamp: "2026-05-02T10:00:00.000Z",
			message: { role: "assistant", content: [], stopReason: "error", errorMessage: `provider error ${i}`, timestamp: Date.now() },
		});
		for (let i = 0; i < 5; i++) entries.push({
			type: "message",
			id: `aborted-${i}`,
			timestamp: "2026-05-02T10:00:00.000Z",
			message: { role: "assistant", content: [], stopReason: "aborted", timestamp: Date.now() },
		});
		for (let i = 0; i < 2; i++) {
			const entry = toolResultEntry(`tool-image-${i}`, "ignored");
			(entry.message as any).content = [
				{ type: "text", text: `tool text ${i}` },
				{ type: "image", data: `STRUCTURAL-SENSITIVE-IMAGE-${i}`, mimeType: "image/png" },
			];
			entries.push(entry);
		}

		let remaining = entries;
		let covered = 0;
		let rendered = "";
		while (remaining.length > 0) {
			const result = serializeSourceAddressedBranchEntries(remaining, { maxTokens: 512 });
			expect(result.sourceEntryIds.length).toBeGreaterThan(0);
			expect(result.truncatedSourceEntryIds).toEqual([]);
			covered += result.sourceEntryIds.length;
			rendered += result.text;
			remaining = remaining.slice(result.sourceEntryIds.length);
		}

		expect(covered).toBe(9_289);
		expect(rendered.match(/Stop reason: error/g)).toHaveLength(77);
		expect(rendered.match(/Stop reason: aborted/g)).toHaveLength(5);
		expect(rendered.match(/\[image content not supplied to text observer\]/g)).toHaveLength(2);
		expect(rendered).not.toContain("STRUCTURAL-SENSITIVE-IMAGE");
	});

	it("refuses an oversized source without falsely advancing coverage and recall remains complete", () => {
		const source = `HEAD:${"m".repeat(1_000)}DISTINCTIVE-MIDDLE-FACT${"n".repeat(1_000)}:TAIL`;
		const hugeEntry = toolResultEntry("raw-huge", source);
		const result = serializeSourceAddressedBranchEntries(
			[hugeEntry, customEntry("raw-next", "later")],
			{ maxTokens: 100 },
		);

		expect(result.sourceEntryIds).toEqual([]);
		expect(result.truncatedSourceEntryIds).toEqual(["raw-huge"]);
		expect(result.text).toBe("");
		expect(renderRecallSourceEntry(hugeEntry)).toContain(source);
	});
});
