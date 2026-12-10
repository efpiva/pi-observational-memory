import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../runtime.js";
import { copyTextToClipboard } from "../clipboard.js";
import {
	foldLedger,
	fullProjection,
	observationToSummaryLine,
	reflectionToSummaryLine,
	visibleProjection,
	type Entry,
	type Projection,
} from "../session-ledger/index.js";
import { deriveMemoryPublication } from "./publication.js";

function firstArg(args: unknown): string | undefined {
	if (Array.isArray(args)) return typeof args[0] === "string" ? args[0] : undefined;
	if (typeof args === "string") return args.trim().split(/\s+/)[0];
	if (args && typeof args === "object" && "mode" in args) {
		const mode = (args as { mode?: unknown }).mode;
		return typeof mode === "string" ? mode : undefined;
	}
	return undefined;
}

function renderList<T>(items: T[], render: (item: T) => string, empty: string): string {
	return items.length > 0 ? items.map(render).join("\n") : empty;
}

function renderContentOnlyProjection(
	projection: Projection,
	heading: string,
	emptyScope: "published" | "active",
	note: string,
): string {
	return [
		`── ${heading} ──`,
		note,
		"",
		"── Reflections ──",
		renderList(projection.reflections, reflectionToSummaryLine, `No ${emptyScope} reflections.`),
		"",
		"── Observations ──",
		renderList(projection.observations, observationToSummaryLine, `No ${emptyScope} observations.`),
	].join("\n");
}

interface ViewCommandOptions {
	copyToClipboard?: (text: string) => Promise<boolean>;
}

export function registerViewCommand(pi: ExtensionAPI, runtime: Runtime, options: ViewCommandOptions = {}): void {
	const copyToClipboard = options.copyToClipboard ?? copyTextToClipboard;

	pi.registerCommand("om:view", {
		description: "Print and copy observational memory content (visible by default, full for recorded memory)",
		handler: async (args, ctx) => {
			runtime.ensureConfig(ctx.cwd);
			const entries = ctx.sessionManager.getBranch() as Entry[];
			const mode = firstArg(args);

			const notifyWithCopy = async (output: string) => {
				const copied = await copyToClipboard(output).catch(() => false);
				ctx.ui.notify(
					copied
						? `${output}\n\nCopied /om:view output to clipboard.`
						: `${output}\n\nWarning: failed to copy /om:view output to clipboard.`,
					"info",
				);
			};

			if (mode === "full") {
				const folded = foldLedger(entries);
				await notifyWithCopy(renderContentOnlyProjection(
					fullProjection(entries),
					"Current active memory (after drops)",
					"active",
					`${folded.observations.length} total recorded observations; ${folded.droppedObservationIds.size} dropped. This view is active memory, not all historical records.`,
				));
				return;
			}

			if (mode && mode !== "visible") {
				ctx.ui.notify("Usage: /om:view [full]", "info");
				return;
			}

			const published = deriveMemoryPublication(entries);
			const snapshotLabel = published.latestOmSnapshot
				? published.latestOmSnapshot.date ?? "date unavailable"
				: "no snapshot";
			const latestNote = published.latestCompaction
				? `Latest actual compaction: ${published.latestCompaction.kind} at ${published.latestCompaction.date ?? "date unavailable"}.`
				: "No compaction has been published.";
			await notifyWithCopy(renderContentOnlyProjection(
				visibleProjection(entries),
				`Last published OM memory · ${snapshotLabel}`,
				"published",
				published.latestOmSnapshot
					? `Snapshot date: ${snapshotLabel}. ${latestNote} Active records after the snapshot are not shown here.`
					: `No OM snapshot has been published. ${latestNote}`,
			));
		},
	});
}
