import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TRACE = process.env.OM_CROSSING_DIAGNOSTIC_TRACE!;
function write(event: string, data: unknown) {
	appendFileSync(TRACE, `${JSON.stringify({ event, data })}\n`);
}

export default function (pi: ExtensionAPI) {
	pi.on("session_before_compact", (event) => {
		write("session_before_compact", {
			reason: event.reason,
			preparation: {
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
			branchEntries: event.branchEntries.map((entry) => ({
				id: entry.id,
				type: entry.type,
				customType: entry.type === "custom" ? entry.customType : undefined,
				coversUpToId: entry.type === "custom" && entry.data && typeof entry.data === "object" && "coversUpToId" in entry.data
					? (entry.data as { coversUpToId?: unknown }).coversUpToId
					: undefined,
			})),
		});
	});
	pi.on("session_compact", (event) => write("session_compact", {
		entryId: event.compactionEntry.id,
		firstKeptEntryId: event.compactionEntry.firstKeptEntryId,
		fromExtensionPresent: Object.hasOwn(event, "fromExtension"),
		fromExtension: event.fromExtension,
		reason: event.reason,
	}));
	pi.on("session_compact_failed", (event) => write("session_compact_failed", event));
}
