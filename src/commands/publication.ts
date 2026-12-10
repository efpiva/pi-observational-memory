import { isMemoryDetails, type Entry } from "../session-ledger/index.js";

export type MemoryPublication = {
	latestCompaction?: { kind: "OM" | "native" | "other-extension" | "unverified"; date?: string };
	latestOmSnapshot?: { date?: string };
};

export function deriveMemoryPublication(entries: Entry[]): MemoryPublication {
	let latestCompaction: MemoryPublication["latestCompaction"];
	let latestOmSnapshot: MemoryPublication["latestOmSnapshot"];
	let foundOmSnapshot = false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "compaction") continue;
		const om = isMemoryDetails(entry.details);
		if (!latestCompaction) {
			const kind = om
				? "OM"
				: entry.fromHook === false
					? "native"
					: entry.fromHook === true
						? "other-extension"
						: "unverified";
			latestCompaction = { kind, date: entry.timestamp };
		}
		if (!foundOmSnapshot && om) {
			latestOmSnapshot = { date: entry.timestamp };
			foundOmSnapshot = true;
		}
	}
	return { latestCompaction, latestOmSnapshot };
}
