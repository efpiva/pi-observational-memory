import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const trace = process.env.OM_EXTENSION_TRACE!;
let nextAttempt = 0;
const attempts: Array<{ attemptId: number; reason: unknown; firstKeptEntryId: unknown; tokensBefore: unknown; prefixIds: string[] }> = [];
const seenCompactionIds = new Set<string>();
function write(event: string, data: unknown): void {
  appendFileSync(trace, `${JSON.stringify({ source: "diagnostic", at: Date.now(), tNs: process.hrtime.bigint().toString(), event, data })}\n`);
}

export default function diagnostic(pi: ExtensionAPI): void {
  pi.on("session_before_compact", (event, ctx) => {
    const attemptId = ++nextAttempt;
    const prefixIds = event.branchEntries.map((entry) => entry.id);
    attempts.push({ attemptId, reason: event.reason, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, prefixIds });
    event.signal.addEventListener("abort", () => write("probe.compaction.abort", { attemptId }), { once: true });
    write("probe.compaction.prepared", {
      attemptId, reason: event.reason, firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
      branchPrefix: event.branchEntries.map((entry) => ({ id: entry.id, type: entry.type })),
      signalInitiallyAborted: event.signal.aborted, sessionFile: ctx.sessionManager.getSessionFile?.(),
    });
  });
  pi.on("session_compact", (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const actualNew = branch.filter((entry) => entry.type === "compaction" && !seenCompactionIds.has(entry.id));
    for (const entry of branch.filter((candidate) => candidate.type === "compaction")) seenCompactionIds.add(entry.id);
    const matching = attempts.filter((candidate) =>
      candidate.reason === event.reason &&
      candidate.firstKeptEntryId === event.compactionEntry.firstKeptEntryId &&
      candidate.prefixIds.includes(event.compactionEntry.firstKeptEntryId));
    write("probe.compaction.persisted", {
      attemptAttribution: matching.length === 1 ? { kind: "unique", attemptId: matching[0].attemptId } : { kind: "ambiguous", candidates: matching.map((x) => x.attemptId) },
      eventEntryId: event.compactionEntry.id,
      latestBranchId: branch.at(-1)?.id,
      reason: event.reason,
      newPersistedEntries: actualNew,
    });
  });
  pi.on("session_compact_failed", (event) => write("probe.compaction.failed", event));
}
