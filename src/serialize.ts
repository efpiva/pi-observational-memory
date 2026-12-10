import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateStringTokens } from "./tokens.js";

function pad(n: number): string {
	return n.toString().padStart(2, "0");
}

function fmtLocal(d: Date): string {
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTimestamp(v: number | string | undefined): string {
	if (v === undefined) return "????-??-?? ??:??";
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? "????-??-?? ??:??" : fmtLocal(d);
}

function formatRecallTimestamp(...values: Array<number | string | undefined>): string {
	for (const v of values) {
		if (v === undefined) continue;
		const d = new Date(v);
		if (!Number.isNaN(d.getTime())) return fmtLocal(d);
	}
	return "Unknown time";
}

function textAndPlaceholders(
	content: unknown,
	options: { omitRedactedThinking?: boolean; includeThinking?: boolean } = {},
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "[non-text content omitted]";

	const parts: string[] = [];
	for (const block of content as Array<Record<string, unknown>>) {
		if (!block || typeof block !== "object") {
			parts.push("[non-text content omitted]");
			continue;
		}
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
			continue;
		}
		if (block.type === "thinking") {
			if (options.omitRedactedThinking && block.redacted === true) continue;
			if (options.includeThinking && typeof block.thinking === "string") {
				parts.push(`[thinking: ${block.thinking}]`);
				continue;
			}
			parts.push("[non-text content omitted]");
			continue;
		}
		if (block.type === "toolCall" && typeof block.name === "string") {
			parts.push(`[${block.name}(${JSON.stringify(block.arguments ?? {})})]`);
			continue;
		}
		parts.push("[non-text content omitted]");
	}
	return parts.join("\n");
}

const IMAGE_CONTENT_PLACEHOLDER = "[image content not supplied to text observer]";

function hasOwnStringImageData(block: object): boolean {
	const descriptor = Object.getOwnPropertyDescriptor(block, "data");
	return descriptor !== undefined && "value" in descriptor && typeof descriptor.value === "string";
}

function strictTextAndKnownImages(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") return undefined;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
			continue;
		}
		if (
			block.type === "image"
			&& typeof block.mimeType === "string"
			&& block.mimeType.length > 0
			&& hasOwnStringImageData(block)
		) {
			// Deliberately do not read image data. The text observer gets only this
			// fixed marker and must not claim visual interpretation.
			parts.push(IMAGE_CONTENT_PLACEHOLDER);
			continue;
		}
		return undefined;
	}
	return parts.join("\n");
}

function isSupportedAssistantContent(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.every((block) => {
		if (!block || typeof block !== "object") return false;
		if (block.type === "text") return typeof block.text === "string";
		if (block.type === "thinking") return block.redacted === true || typeof block.thinking === "string";
		if (block.type === "toolCall") return typeof block.name === "string" && !!block.name;
		return false;
	});
}


type BashExecutionMessage = {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode?: number;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	excludeFromContext?: boolean;
	timestamp?: number;
};

type SerializableMessage = Message | BashExecutionMessage;

function renderBashExecution(msg: BashExecutionMessage, time: string): string | null {
	if (typeof msg.command !== "string" || typeof msg.output !== "string") return null;
	if (msg.excludeFromContext === true) return `[Bash execution intentionally excluded from context @ ${time}]`;
	const metadata = [
		`Exit code: ${typeof msg.exitCode === "number" ? msg.exitCode : "unknown"}`,
		`Cancelled: ${msg.cancelled ? "yes" : "no"}`,
		`Output truncated: ${msg.truncated ? "yes" : "no"}`,
	];
	if (msg.truncated && msg.fullOutputPath) metadata.push(`Full output path: ${msg.fullOutputPath}`);
	return `[Bash execution @ ${time}]\nCommand: ${msg.command}\nOutput:\n${msg.output}\n${metadata.join("\n")}`;
}

function renderEmptyAssistantResult(msg: { stopReason?: unknown; errorMessage?: unknown; rawStopReason?: unknown }, time: string): string | null {
	if (msg.stopReason !== "stop" && msg.stopReason !== "error" && msg.stopReason !== "aborted") return null;
	const lines = [
		`[Assistant @ ${time}]: [empty assistant ${msg.stopReason} result]`,
		`Stop reason: ${msg.stopReason}`,
	];
	if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) lines.push(`Error message: ${msg.errorMessage}`);
	if (typeof msg.rawStopReason === "string" && msg.rawStopReason.trim()) lines.push(`Raw stop reason: ${msg.rawStopReason}`);
	return lines.join("\n");
}

function serializeMessage(message: unknown): string | null {
	if (!message || typeof message !== "object") return null;
	const msg = message as SerializableMessage;
	const time = formatTimestamp(msg.timestamp);
	if (msg.role === "bashExecution") return renderBashExecution(msg, time);
	if (msg.role === "user") {
		const text = strictTextAndKnownImages(msg.content);
		return text === undefined ? null : `[User @ ${time}]: ${text}`;
	}
	if (msg.role === "assistant") {
		if (!isSupportedAssistantContent(msg.content)) return null;
		const body = textAndPlaceholders(msg.content, {
			includeThinking: true,
			omitRedactedThinking: true,
		})
			.split("\n")
			.filter(Boolean)
			.join("\n");
		if (!body) return renderEmptyAssistantResult(msg, time);
		return `[Assistant @ ${time}]: ${body}`;
	}
	if (msg.role !== "toolResult" || typeof msg.toolName !== "string" || !msg.toolName) return null;
	const text = strictTextAndKnownImages(msg.content);
	return text === undefined ? null : `[Tool result for ${msg.toolName} @ ${time}]: ${text}`;
}

export function serializeConversation(messages: Message[]): string {
	return messages
		.map((message) => serializeMessage(message))
		.filter((line): line is string => line !== null)
		.join("\n\n");
}

export function nowTimestamp(): string {
	return fmtLocal(new Date());
}

export const MAX_RECORD_CONTENT_CHARS = 10_000;

export function truncateRecordContent(content: string): string {
	if (content.length <= MAX_RECORD_CONTENT_CHARS) return content;
	const head = content.slice(0, MAX_RECORD_CONTENT_CHARS);
	const dropped = content.length - MAX_RECORD_CONTENT_CHARS;
	return `${head} … [truncated ${dropped} chars]`;
}

export type RenderableEntry = {
	type: string;
	id?: string;
	timestamp?: string;
	message?: unknown;
	customType?: string;
	content?: unknown;
	summary?: unknown;
};

function renderCustomMessage(
	entry: RenderableEntry,
	options: { recallFormat: boolean },
): string | null {
	const time = options.recallFormat ? formatRecallTimestamp(entry.timestamp) : formatTimestamp(entry.timestamp);
	const text = options.recallFormat
		? textAndPlaceholders(entry.content)
		: strictTextAndKnownImages(entry.content);
	if (text === undefined) return null;
	if (options.recallFormat) {
		const origin = entry.customType ? `Custom message (${entry.customType})` : "Custom message";
		return `[${origin} @ ${time}]: ${text}`;
	}
	const tag = entry.customType ? `Custom (${entry.customType})` : "Custom";
	return `[${tag} @ ${time}]: ${text}`;
}

export function serializeBranchEntries(entries: RenderableEntry[]): string {
	const blocks: string[] = [];
	for (const entry of entries) {
		if (entry.type === "message" && entry.message) {
			const part = serializeConversation([entry.message as Message]);
			if (part) blocks.push(part);
			continue;
		}
		if (entry.type === "custom_message") {
			const part = renderCustomMessage(entry, { recallFormat: false });
			if (part) blocks.push(part);
			continue;
		}
		if (entry.type === "branch_summary" && typeof entry.summary === "string") {
			const time = formatTimestamp(entry.timestamp);
			blocks.push(`[Branch summary @ ${time}]: ${entry.summary}`);
		}
	}
	return blocks.join("\n\n");
}

export type SourceAddressedSerialization = {
	text: string;
	sourceEntryIds: string[];
	estimatedTokens: number;
	truncatedSourceEntryIds: string[];
};

export type SourceAddressedSerializationOptions = {
	/** Maximum estimated tokens in the final source-addressed text. */
	maxTokens?: number;
};

function isSourceRenderableEntry(entry: RenderableEntry): boolean {
	return entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary";
}

/**
 * Serialize complete source entries up to the token budget. Unsupported input
 * or a first entry that exceeds the budget refuses progress rather than treating
 * unseen or excerpted content as covered. Recall still reads the original ledger.
 */
export function serializeSourceAddressedBranchEntries(
	entries: RenderableEntry[],
	options: SourceAddressedSerializationOptions = {},
): SourceAddressedSerialization {
	const blocks: string[] = [];
	const sourceEntryIds: string[] = [];
	const truncatedSourceEntryIds: string[] = [];
	let estimatedTokens = 0;

	for (const entry of entries) {
		if (!entry.id || !isSourceRenderableEntry(entry)) continue;
		const rendered = serializeBranchEntries([entry]);
		if (!rendered.trim()) break;
		const label = `[Source entry id: ${entry.id}]`;
		const block = `${label}\n${rendered}`;
		const separator = blocks.length > 0 ? "\n\n" : "";
		const blockTokens = estimateStringTokens(`${separator}${block}`);
		const maxTokens = options.maxTokens;

		if (maxTokens !== undefined && estimatedTokens + blockTokens > maxTokens) {
			if (blocks.length === 0) truncatedSourceEntryIds.push(entry.id);
			break;
		}

		blocks.push(block);
		sourceEntryIds.push(entry.id);
		estimatedTokens += blockTokens;
	}

	const text = blocks.join("\n\n");
	return { text, sourceEntryIds, estimatedTokens: estimateStringTokens(text), truncatedSourceEntryIds };
}

function renderRecallMessage(entry: RenderableEntry): string | null {
	if (!entry.message || typeof entry.message !== "object") return null;
	const msg = entry.message as SerializableMessage;
	const time = formatRecallTimestamp(msg.timestamp, entry.timestamp);
	if (msg.role === "bashExecution") return renderBashExecution(msg, time);
	if (msg.role === "user") {
		return `[User @ ${time}]: ${textAndPlaceholders(msg.content)}`;
	}
	if (msg.role === "assistant") {
		const body = textAndPlaceholders(msg.content, {
			includeThinking: true,
			omitRedactedThinking: true,
		})
			.split("\n")
			.filter(Boolean)
			.join("\n");
		if (!body) return renderEmptyAssistantResult(msg, time);
		return `[Assistant @ ${time}]: ${body}`;
	}
	return `[Tool result: ${(msg as ToolResultMessage).toolName} @ ${time}]: ${textAndPlaceholders(msg.content)}`;
}

export function renderRecallSourceEntry(entry: RenderableEntry): string | null {
	if (entry.type === "message") return renderRecallMessage(entry);
	if (entry.type === "custom_message") return renderCustomMessage(entry, { recallFormat: true });
	if (entry.type === "branch_summary" && typeof entry.summary === "string") {
		const time = formatRecallTimestamp(entry.timestamp);
		return `[Branch summary @ ${time}]: ${entry.summary}`;
	}
	return null;
}

export function renderRecallSourceEntries(entries: RenderableEntry[]): string {
	return entries
		.map(renderRecallSourceEntry)
		.filter((block): block is string => block !== null && block.trim().length > 0)
		.join("\n\n");
}
