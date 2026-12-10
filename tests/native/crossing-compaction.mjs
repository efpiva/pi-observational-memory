import { spawn, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StringDecoder } from "node:string_decoder";

const here = dirname(fileURLToPath(import.meta.url));
const testRoot = resolve(join(here, "../.."));
for (const name of ["OM_CANDIDATE_ROOT", "PI_EXECUTABLE", "PI_PACKAGE_ROOT", "OM_EXPECTED_CANDIDATE_SHA", "OM_CROSSING_OUTPUT_DIR"]) {
	if (!process.env[name]) throw new Error(`${name} is required`);
}
const candidateRoot = resolve(process.env.OM_CANDIDATE_ROOT);
const piExecutable = resolve(process.env.PI_EXECUTABLE);
const piPackageRoot = resolve(process.env.PI_PACKAGE_ROOT);
const expectedCandidate = process.env.OM_EXPECTED_CANDIDATE_SHA;
const sentinel = "CROSSING_DISCARDED_FACT_MUST_SURVIVE";
const nativeSummaryMarker = "NATIVE CONTROLLED SUMMARY";
const expectedNativeMessage = "Observational memory: native fallback compaction complete: projection omits observations from discarded source history";
const outputDir = resolve(process.env.OM_CROSSING_OUTPUT_DIR);
const evidencePath = join(outputDir, "crossing-native-evidence.json");
const reportPath = join(outputDir, "crossing-native-repro-report.md");

function assert(value, message) { if (!value) throw new Error(message); }
function sha256(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function git(args, cwd) {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	return result.stdout.trim();
}
async function readJsonl(path) { return (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse); }
async function readTrace(path) { return existsSync(path) ? readJsonl(path) : []; }
async function sleep(ms) { await new Promise((done) => setTimeout(done, ms)); }

class Rpc {
	constructor(child) {
		this.child = child; this.events = []; this.pending = new Map(); this.seq = 0; this.stderr = "";
		child.stderr.on("data", (data) => { this.stderr += data.toString(); });
		const decoder = new StringDecoder("utf8"); let buffer = "";
		child.stdout.on("data", (chunk) => {
			buffer += decoder.write(chunk);
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline).replace(/\r$/, ""); buffer = buffer.slice(newline + 1);
				if (!line) continue;
				const event = JSON.parse(line); this.events.push(event);
				if (event.type === "response" && this.pending.has(event.id)) { this.pending.get(event.id)(event); this.pending.delete(event.id); }
			}
		});
		this.exit = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));
	}
	request(command, timeout = 30000) {
		const id = `crossing-${++this.seq}`;
		return new Promise((done, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout ${command.type}: ${this.stderr}`)); }, timeout);
			this.pending.set(id, (response) => { clearTimeout(timer); response.success ? done(response.data ?? response) : reject(new Error(JSON.stringify(response))); });
			this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		});
	}
	async entries() { return (await this.request({ type: "get_entries" })).entries; }
	async close() { if (this.child.exitCode === null) this.child.kill("SIGTERM"); return this.exit; }
}

function messageRows(root, withPriorSnapshot, simpleOm = false) {
	const now = "2026-09-17T12:00:00.000Z";
	const rows = [{ type: "session", version: 3, id: "10000000-0000-4000-8000-000000000001", timestamp: now, cwd: root }];
	let parentId = null;
	if (withPriorSnapshot) {
		rows.push({ type: "message", id: "prior-source", parentId, timestamp: now, message: { role: "user", content: "prior source", timestamp: Date.parse(now) } }); parentId = "prior-source";
		rows.push({ type: "compaction", id: "prior-om-snapshot", parentId, timestamp: "2026-09-17T12:01:00.000Z", summary: "prior OM snapshot", firstKeptEntryId: "prior-source", tokensBefore: 10, details: { type: "om.folded", version: 1, fullFold: false, observations: [], reflections: [] } }); parentId = "prior-om-snapshot";
	}
	const sources = [];
	let batch;
	for (let index = 0; index < 100; index++) {
		const userId = `u${String(index).padStart(3, "0")}`;
		const sourceText = index === 10 ? `Synthetic crossing source ${index}: ${sentinel} ` : `Synthetic crossing source ${index} `;
		rows.push({ type: "message", id: userId, parentId, timestamp: now, message: { role: "user", content: sourceText.padEnd(1800, String(index % 10)), timestamp: Date.parse(now) + index * 2 } }); parentId = userId; sources.push(userId);
		const assistantId = `a${String(index).padStart(3, "0")}`;
		rows.push({ type: "message", id: assistantId, parentId, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: `Synthetic crossing reply ${index}` }], api: "om-controlled-api", provider: "om-controlled", model: "memory", usage: { input: 500, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 508, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.parse(now) + index * 2 + 1 } }); parentId = assistantId;
		if (index === 0) {
			rows.push({ type: "compaction", id: "old-repeated-summary", parentId, timestamp: "2026-09-17T12:00:30.000Z", summary: nativeSummaryMarker, firstKeptEntryId: userId, tokensBefore: 50, details: { readFiles: [] }, usage: { totalTokens: 2 }, fromHook: false });
			parentId = "old-repeated-summary";
		}
		if (simpleOm && index === 10) {
			batch = { type: "custom", id: "simple-observation-batch", parentId, timestamp: now, customType: "om.observations.recorded", data: { observations: [{ id: "c0ffee123456", content: sentinel, timestamp: "2026-09-17 12:00", relevance: "critical", sourceEntryIds: [userId], tokenCount: 12 }], coversUpToId: assistantId } };
			rows.push(batch); parentId = batch.id;
		}
	}
	const lastSourceId = parentId;
	if (!simpleOm) {
		batch = { type: "custom", id: "crossing-observation-batch", parentId, timestamp: now, customType: "om.observations.recorded", data: { observations: [{ id: "c0ffee123456", content: sentinel, timestamp: "2026-09-17 12:00", relevance: "critical", sourceEntryIds: [sources[10]], tokenCount: 12 }], coversUpToId: lastSourceId } };
		rows.push(batch); parentId = batch.id;
	} else {
		rows.push({ type: "custom", id: "simple-final-coverage", parentId, timestamp: now, customType: "om.observation.coverage", data: { version: 1, coversUpToId: lastSourceId } });
		parentId = "simple-final-coverage";
	}
	rows.push({ type: "custom", id: "crossing-reflection-examination", parentId, timestamp: now, customType: "om.reflection.coverage", data: { version: 1, observationEntryId: batch.id, coversUpToId: lastSourceId } });
	return { rows, sources, batch };
}

async function prepareCase(name, withPriorSnapshot, simpleOm = false) {
	const root = await mkdtemp(join(tmpdir(), `om-crossing-${name}-`));
	try {
		const packageRoot = join(root, "candidate"), agentDir = join(root, "agent"), sessions = join(root, "sessions"), fixtures = join(packageRoot, "fixtures");
		await Promise.all([mkdir(agentDir), mkdir(sessions), mkdir(fixtures, { recursive: true })]);
		await cp(join(candidateRoot, "src"), join(packageRoot, "src"), { recursive: true });
		await cp(join(candidateRoot, "package.json"), join(packageRoot, "package.json"));
		await cp(join(testRoot, "tests/native/fixtures/controlled-provider.ts"), join(fixtures, "controlled-provider.ts"));
		await cp(join(testRoot, "tests/native/fixtures/crossing-diagnostic.ts"), join(fixtures, "crossing-diagnostic.ts"));
		await symlink(piPackageRoot, join(packageRoot, "node_modules"));
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, "observational-memory": {
			passive: false, observeAfterTokens: 1, reflectAfterTokens: 1000000, observerChunkMaxTokens: 500,
			compactAfterTokens: 1, observationsPoolMaxTokens: 10000, observationsPoolTargetTokens: 9000,
			agentMaxTurns: 12, agentMaxTokens: 2048, showWorkerNotifications: false, debugLog: true,
			model: { provider: "om-controlled", id: "memory", thinking: "off" },
		} }));
		const trace = join(root, "trace.jsonl"), diagnosticTrace = join(root, "diagnostic.jsonl"), control = join(root, "control.txt"), session = join(sessions, `${name}.jsonl`);
		await writeFile(trace, ""); await writeFile(diagnosticTrace, ""); await writeFile(control, "");
		const fixture = messageRows(root, withPriorSnapshot, simpleOm);
		await writeFile(session, `${fixture.rows.map(JSON.stringify).join("\n")}\n`);
		return { root, packageRoot, agentDir, sessions, fixtures, trace, diagnosticTrace, control, session, fixture };
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		throw error;
	}
}

function launch(env) {
	const args = ["--mode", "rpc", "--offline", "--no-extensions", "--approve", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-builtin-tools", "--session-dir", env.sessions, "--provider", "om-controlled", "--model", "memory", "-e", join(env.fixtures, "controlled-provider.ts"), "-e", join(env.fixtures, "crossing-diagnostic.ts"), "-e", join(env.packageRoot, "src/index.ts")];
	return new Rpc(spawn(piExecutable, args, { cwd: env.root, env: { ...process.env, PI_CODING_AGENT_DIR: env.agentDir, PI_OFFLINE: "1", OM_NATIVE_TRACE: env.trace, OM_CROSSING_DIAGNOSTIC_TRACE: env.diagnosticTrace, OM_NATIVE_CONTROL: env.control, OM_NATIVE_SCENARIO: "crossing" }, stdio: ["pipe", "pipe", "pipe"] }));
}

async function waitForCompletion(rpc, session, startEventIndex, expectedMessage) {
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		const rows = await readJsonl(session);
		const compaction = [...rows].reverse().find((row) => row.type === "compaction" && row.id !== "prior-om-snapshot");
		const notices = rpc.events.slice(startEventIndex).filter((event) => event.type === "extension_ui_request" && event.method === "notify");
		if (compaction && notices.some((event) => JSON.stringify(event).includes(expectedMessage))) return { rows, compaction, notices };
		await sleep(25);
	}
	throw new Error(`actual owner completion notification not observed: ${rpc.stderr}\n${JSON.stringify(rpc.events.slice(-20))}`);
}

async function runCase(name, withPriorSnapshot, simpleOm = false) {
	let env; let rpc;
	try {
		env = await prepareCase(name, withPriorSnapshot, simpleOm);
		rpc = launch(env); await rpc.request({ type: "get_state" });
		await rpc.request({ type: "set_auto_compaction", enabled: false });
		await rpc.request({ type: "switch_session", sessionPath: env.session });
		const cursor = rpc.events.length;
		await rpc.request({ type: "prompt", message: `Qualify crossing compaction ${name}.` });
		const expectedMessage = simpleOm ? "Observational memory: OM compaction complete" : expectedNativeMessage;
		const completed = await waitForCompletion(rpc, env.session, cursor, expectedMessage);
		const rows = completed.rows, compaction = completed.compaction;
		const diagnostic = await readTrace(env.diagnosticTrace);
		const preparedFrames = diagnostic.filter((row) => row.event === "session_before_compact");
		const compactFrames = diagnostic.filter((row) => row.event === "session_compact");
		assert(preparedFrames.length === 1 && compactFrames.length === 1, `expected one correlated compaction attempt: ${JSON.stringify(diagnostic)}`);
		const prepared = preparedFrames[0].data, compacted = compactFrames[0].data;
		if (!simpleOm) {
			assert(compacted.entryId === "old-repeated-summary", `real host did not expose the repeated-summary stale event entry: ${JSON.stringify(compacted)}`);
			assert(compacted.entryId !== compaction.id, "repeated-summary host trap was not exercised");
		}
		assert(compacted.fromExtensionPresent === true && compacted.fromExtension === simpleOm, "actual extension attribution differs from expected mechanism");
		assert(prepared.preparation.firstKeptEntryId === compaction.firstKeptEntryId, "persisted cut differs from independently captured prepared cut");
		const branch = prepared.branchEntries;
		const indexes = new Map(branch.map((row, index) => [row.id, index]));
		const sourceId = env.fixture.sources[10], cutId = prepared.preparation.firstKeptEntryId, batchId = env.fixture.batch.id, coverageId = env.fixture.batch.data.coversUpToId;
		const ordering = { citedSourceIndex: indexes.get(sourceId), actualCutIndex: indexes.get(cutId), batchEntryIndex: indexes.get(batchId), batchCoverageSourceIndex: indexes.get(coverageId), sourceId, cutId, batchId, coversUpToId: coverageId };
		if (!simpleOm) assert(ordering.citedSourceIndex < ordering.actualCutIndex && ordering.actualCutIndex < ordering.batchCoverageSourceIndex, `not an exact crossing batch: ${JSON.stringify(ordering)}`);
		const sourceIndexes = branch.map((entry, index) => entry.type === "message" ? index : -1).filter((index) => index >= 0);
		const lastSourceIndex = Math.max(...sourceIndexes);
		const validObservationCoverage = branch.filter((entry) => entry.customType === "om.observations.recorded" && indexes.has(entry.coversUpToId)).map((entry) => indexes.get(entry.coversUpToId));
		const maxValidObservationCoverageIndex = Math.max(...validObservationCoverage);
		assert(maxValidObservationCoverageIndex === lastSourceIndex, `observation coverage incomplete at actual preparation: ${maxValidObservationCoverageIndex} != ${lastSourceIndex}`);
		if (simpleOm) {
			assert(compaction.summary.includes(sentinel), "OM summary did not preserve the covered observation");
			assert(compaction.details?.type === "om.folded", "simple case did not persist OM details");
			assert(compaction.fromHook === true, "simple case must persist fromHook true");
		} else {
			assert(compaction.summary.includes(nativeSummaryMarker), "working source did not use native fallback summary");
			assert(!compaction.summary.includes(sentinel), "crossing fallback unexpectedly changed functional projection behavior");
			assert(compaction.details?.type !== "om.folded", "crossing guard unexpectedly accepted OM projection");
			assert(Object.hasOwn(compaction, "fromHook") && compaction.fromHook === false, "persisted fromHook must be present and false");
			assert((compaction.usage?.totalTokens ?? 0) > 0, "controlled provider usage was not persisted as nonzero");
		}
		const trace = await readTrace(env.trace), providerCalls = trace.filter((row) => row.event === "provider.call");
		const foregroundTurnCalls = providerCalls.filter((row) => row.purpose === "foreground-turn");
		const nativeSummaryCalls = providerCalls.filter((row) => row.purpose === "native-summary");
		const bracketBegin = trace.findIndex((row) => row.event === "compaction.bracket.begin");
		const bracketEnd = trace.findIndex((row, index) => index > bracketBegin && row.event === "compaction.bracket.end");
		const nativeCallsBetweenBrackets = trace.slice(bracketBegin + 1, bracketEnd).filter((row) => row.event === "provider.call" && row.purpose === "native-summary");
		assert(bracketBegin >= 0 && bracketEnd > bracketBegin && nativeCallsBetweenBrackets.length === (simpleOm ? 0 : 1), `native provider call count inside actual compaction differs: ${JSON.stringify(trace)}`);
		assert(foregroundTurnCalls.length === 1 && nativeSummaryCalls.length === (simpleOm ? 0 : 1), `provider attribution ambiguous: ${JSON.stringify(providerCalls)}`);
		const statusCursor = rpc.events.length; await rpc.request({ type: "prompt", message: "/om:status" });
		const completionFamilyNotifications = rpc.events.slice(cursor).filter((event) =>
			event.type === "extension_ui_request"
			&& typeof event.message === "string"
			&& /^Observational memory: .*compaction complete(?::|$)/.test(event.message));
		const completionNotifications = completionFamilyNotifications.filter((event) => event.message === expectedMessage);
		assert(completionFamilyNotifications.length === 1, `expected exactly one OM completion-family notification: ${JSON.stringify(completionFamilyNotifications)}`);
		assert(completionNotifications.length === 1, "working source must emit one exact mechanism-specific completion notification");
		const notificationAcceptance = completionNotifications.length === 1 && completionFamilyNotifications.length === 1;
		const statusEvents = rpc.events.slice(statusCursor).filter((event) => event.type === "extension_ui_request");
		const detailedStatusEvents = statusEvents.filter((event) => event.method === "notify" && event.message?.startsWith("── Memory ──"));
		assert(detailedStatusEvents.length === 1, `expected exactly one detailed status notification: ${JSON.stringify(statusEvents)}`);
		const afterStatusCompactions = (await readJsonl(env.session)).filter((row) => row.type === "compaction" && !["prior-om-snapshot", "old-repeated-summary"].includes(row.id));
		assert(afterStatusCompactions.length === 1 && afterStatusCompactions[0].id === compaction.id, "status capture was mixed with another new compaction");
		const widgetEvents = rpc.events.filter((event) => event.type === "extension_ui_request" && event.method === "setWidget" && event.widgetKey === "om");
		const widgetLastOmDate = widgetEvents.at(-1)?.widgetLines ?? null;
		if (withPriorSnapshot) assert(JSON.stringify(widgetLastOmDate).includes("2026-09-17T12:01:00.000Z"), "prior OM snapshot date was not retained in publication status");
		const statusText = detailedStatusEvents[0].message;
		const widgetText = Array.isArray(widgetLastOmDate) ? widgetLastOmDate.join("\n") : "";
		const expectedStatusKind = simpleOm ? "Published: OM compaction" : "Published: native compaction";
		const expectedPublishedDate = compaction.timestamp;
		const expectedOmSnapshot = simpleOm
			? `last OM snapshot ${expectedPublishedDate}`
			: withPriorSnapshot
				? "last OM snapshot 2026-09-17T12:01:00.000Z"
				: "no OM snapshot";
		const statusAcceptance = statusText.includes(`${expectedStatusKind} at ${expectedPublishedDate}`)
			&& widgetText.includes(`${expectedStatusKind} at ${expectedPublishedDate}`)
			&& statusText.includes(expectedOmSnapshot)
			&& widgetText.includes(expectedOmSnapshot);
		assert(statusAcceptance, `status/widget did not preserve publication and OM dates: ${JSON.stringify({ statusText, widgetText, expectedStatusKind, expectedPublishedDate, expectedOmSnapshot })}`);
		const usageAbsentOrZero = !compaction.usage || (compaction.usage.totalTokens ?? 0) === 0;
		if (simpleOm) {
			assert(usageAbsentOrZero, `simple OM persisted unexpected compaction usage: ${JSON.stringify(compaction.usage)}`);
			assert(nativeSummaryCalls.length === 0, "simple OM unexpectedly called the native summarizer");
			assert(compaction.fromHook === true && compaction.details?.type === "om.folded" && compaction.summary.includes(sentinel), "simple OM ownership/details/sentinel acceptance failed");
		}
		const desiredFunctionalAcceptance = compaction.fromHook === true
			&& compaction.details?.type === "om.folded"
			&& compaction.summary.includes(sentinel)
			&& nativeSummaryCalls.length === 0
			&& usageAbsentOrZero;
		const desiredPresentationAcceptance = notificationAcceptance && statusAcceptance;
		return {
			name, withPriorOmSnapshot: withPriorSnapshot, sessionEntryCount: rows.length, ordering,
			actualPreparation: { reason: prepared.reason, firstKeptEntryId: cutId, tokensBefore: prepared.preparation.tokensBefore, branchEntryCount: branch.length },
			persistedCompaction: { id: compaction.id, fromHookPresent: Object.hasOwn(compaction, "fromHook"), fromHook: compaction.fromHook, fromExtensionPresent: compacted.fromExtensionPresent, fromExtension: compacted.fromExtension, detailsType: compaction.details?.type ?? null, detailsKeys: compaction.details && typeof compaction.details === "object" ? Object.keys(compaction.details) : [], firstKeptEntryId: compaction.firstKeptEntryId, tokensBefore: compaction.tokensBefore, summaryContainsSentinel: compaction.summary.includes(sentinel), summaryContainsNativeFallbackMarker: compaction.summary.includes(nativeSummaryMarker), usage: compaction.usage ?? null },
			coverageProof: { observationId: env.fixture.batch.data.observations[0].id, observationSourceEntryIds: env.fixture.batch.data.observations[0].sourceEntryIds, observationContent: env.fixture.batch.data.observations[0].content, sourceAlsoContainsSentinel: true, batchCoversUpToId: coverageId, lastSourceIndex, maxValidObservationCoverageIndex, completeThroughActualSourceFrontier: maxValidObservationCoverageIndex === lastSourceIndex },
			providerCalls: { total: providerCalls.length, foregroundTurn: foregroundTurnCalls.length, nativeSummary: nativeSummaryCalls.length, nativeSummaryBetweenCompactionBrackets: nativeCallsBetweenBrackets.length, observer: providerCalls.filter((row) => row.lane === "observer").length, reflector: providerCalls.filter((row) => row.lane === "reflector").length },
			completionNotifications: completionNotifications.map((event) => ({ message: event.message, notifyType: event.notifyType })),
			completionFamilyNotifications: completionFamilyNotifications.map((event) => ({ message: event.message, notifyType: event.notifyType })), expectedNativeMessage,
			notificationAcceptance, statusAcceptance, expectedPublishedDate, expectedOmSnapshot, statusPublication: statusEvents, widgetLastOmDate,
			desiredFunctionalAcceptance, desiredPresentationAcceptance,
		};
	} finally {
		if (rpc) await rpc.close();
		if (env) await rm(env.root, { recursive: true, force: true });
	}
}

for (const path of [candidateRoot, join(candidateRoot, "src/index.ts"), piExecutable, piPackageRoot, join(testRoot, "tests/native/fixtures/controlled-provider.ts"), join(testRoot, "tests/native/fixtures/crossing-diagnostic.ts")]) assert(existsSync(path), `required path missing: ${path}`);
const version = spawnSync(piExecutable, ["--version"], { encoding: "utf8" });
assert(version.status === 0 && version.stdout.trim() === "0.85.1", `expected Pi 0.85.1: ${version.stdout}${version.stderr}`);
assert(git(["rev-parse", "HEAD"], candidateRoot) === expectedCandidate, "candidate HEAD changed");
const beforeStatus = git(["status", "--porcelain"], candidateRoot);
const beforeTrackedStatus = git(["status", "--porcelain", "--untracked-files=no"], candidateRoot);
const beforeUnexpectedUntracked = beforeStatus.split("\n").filter(Boolean).filter((line) => line !== "?? node_modules");
assert(beforeTrackedStatus === "", `candidate tracked source is dirty: ${beforeTrackedStatus}`);
assert(beforeUnexpectedUntracked.length === 0, `unexpected untracked candidate files: ${beforeUnexpectedUntracked.join("\n")}`);
const beforeTree = git(["rev-parse", "HEAD^{tree}"], candidateRoot);
const beforeIndexHash = sha256(await readFile(join(candidateRoot, "src/index.ts")));

const cases = [];
for (const [name, prior, simple] of [["no-prior-om", false, false], ["prior-om-snapshot", true, false], ["simple-om", false, true]]) cases.push(await runCase(name, prior, simple));

const afterTree = git(["rev-parse", "HEAD^{tree}"], candidateRoot);
const afterIndexHash = sha256(await readFile(join(candidateRoot, "src/index.ts")));
const afterStatus = git(["status", "--porcelain"], candidateRoot);
const afterTrackedStatus = git(["status", "--porcelain", "--untracked-files=no"], candidateRoot);
assert(beforeTree === afterTree && beforeIndexHash === afterIndexHash && afterTrackedStatus === "" && afterStatus === beforeStatus, "working source changed or became dirty during qualification");

const desiredFunctionalAcceptance = cases.every((item) => item.desiredFunctionalAcceptance);
const desiredPresentationAcceptance = cases.every((item) => item.desiredPresentationAcceptance);
const actualCommand = {
	argv: ["node", "tests/native/crossing-compaction.mjs"],
	env: { PI_EXECUTABLE: piExecutable, PI_PACKAGE_ROOT: piPackageRoot, OM_CANDIDATE_ROOT: candidateRoot, OM_EXPECTED_CANDIDATE_SHA: expectedCandidate, OM_CROSSING_OUTPUT_DIR: outputDir },
};
const evidence = {
	generatedAt: new Date().toISOString(), actualCommand,
	roots: { testRoot, candidateRoot, piPackageRoot, outputDir }, piVersion: version.stdout.trim(), candidateHead: expectedCandidate,
	selectedSourceRevisionProof: { trackedCleanBefore: beforeTrackedStatus === "", trackedCleanAfter: afterTrackedStatus === "", allowedUntrackedDependencyLink: beforeStatus === "?? node_modules" && afterStatus === beforeStatus, statusBefore: beforeStatus, statusAfter: afterStatus, treeHashBefore: beforeTree, treeHashAfter: afterTree, indexSha256Before: beforeIndexHash, indexSha256After: afterIndexHash },
	controlledProviderUsageMeaning: "Nonzero persisted usage is controlled-provider token accounting only; it is observable evidence, not real price or invoiced cost.",
	cases,
	classification: { currentCandidatePersistedTruth: "Both exact crossing cases fall back to Pi native compaction.", desiredFunctionalAcceptance, desiredPresentationAcceptance, contractGap: "The batch-marker-only projection omits a crossing observation whose cited source is discarded, so the safety guard correctly declines OM ownership; the sentinel is absent from the persisted native summary." },
};
await mkdir(outputDir, { recursive: true });
await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
const caseLines = cases.map((item) => {
	const shape = item.name === "simple-om"
		? `ordinary eligible covered batch; saved ${item.persistedCompaction.id}`
		: `crossing proof ${item.ordering.sourceId}@${item.ordering.citedSourceIndex} < cut ${item.ordering.cutId}@${item.ordering.actualCutIndex} < coverage source ${item.ordering.coversUpToId}@${item.ordering.batchCoverageSourceIndex}; stale event ID old-repeated-summary differs from new saved ${item.persistedCompaction.id}`;
	return `- **${item.name}:** ${shape}. Persisted fromHook present/value: ${item.persistedCompaction.fromHookPresent}/${item.persistedCompaction.fromHook}; details type: \`${item.persistedCompaction.detailsType}\`; native marker: ${item.persistedCompaction.summaryContainsNativeFallbackMarker}; sentinel: ${item.persistedCompaction.summaryContainsSentinel}; usage: \`${JSON.stringify(item.persistedCompaction.usage)}\`; calls foreground/native/bracketed-native/observer/reflector: ${item.providerCalls.foregroundTurn}/${item.providerCalls.nativeSummary}/${item.providerCalls.nativeSummaryBetweenCompactionBrackets}/${item.providerCalls.observer}/${item.providerCalls.reflector}; notification/status/functional/presentation: ${item.notificationAcceptance}/${item.statusAcceptance}/${item.desiredFunctionalAcceptance}/${item.desiredPresentationAcceptance}; published ${item.expectedPublishedDate}; ${item.expectedOmSnapshot}.`;
}).join("\n");
await writeFile(reportPath, `# Exact crossing-batch native reproduction\n\n## Result\n\nThe selected source revision \`${expectedCandidate}\` uses Pi native fallback in both synthetic exact-crossing cases and OM ownership in the simple covered case. Aggregate A functional acceptance is intentionally **${desiredFunctionalAcceptance}** because crossing projection policy remains unchanged. B presentation acceptance is **${desiredPresentationAcceptance}**: each case emitted exactly one mechanism-specific completion-family notice and showed the actual new saved timestamp plus the exact prior-OM date or no-snapshot state in both widget and detailed status.\n\n${caseLines}\n\n## Evidence and method\n\n- Actual command: \`${JSON.stringify(actualCommand)}\`\n- Pi: \`${evidence.piVersion}\`\n- Selected source revision root: \`${candidateRoot}\`\n- Test source: \`${testRoot}\`\n- Tracked selected source revision was clean before and after; the only allowed untracked entry was the existing \`node_modules\` dependency link. Its tree remained \`${beforeTree}\`; \`src/index.ts\` remained SHA-256 \`${beforeIndexHash}\`.\n- Each fixture is synthetic and isolated. No private session data was read.\n- A read-only diagnostic extension captures real preparation and completion events without replacing \`ctx.compact\`.\n- Crossing cases prove \`citedSourceIndex < actualCutIndex < batchCoverageSourceIndex\`; the simple case is an ordinary eligible covered batch.\n- The repeated-summary crossing event reports stale ID \`old-repeated-summary\`; the actual new saved IDs are reported per case and intentionally differ. Completion requires the persisted result and exactly one notification across the OM completion-message family.\n- Provider tracing separates the foreground turn, native summary, observer, and reflector calls. Controlled-provider usage is observable accounting, not real price.\n- Both widget and detailed status must name the actual new saved timestamp and exact prior-OM date or no-snapshot state.\n\n## Remaining gap\n\nProjection policy is unchanged. In each exact crossing case the guard intentionally delegates to native compaction, so aggregate A functional acceptance remains false and the controlled native summary does not contain the crossing fact. B presentation acceptance is true.\n\nFull machine evidence: [crossing-native-evidence.json](./crossing-native-evidence.json).\n`);
console.log(JSON.stringify({ evidencePath, reportPath, cases: cases.map(({ name, ordering, persistedCompaction, providerCalls, desiredFunctionalAcceptance, desiredPresentationAcceptance }) => ({ name, ordering, persistedCompaction, providerCalls, desiredFunctionalAcceptance, desiredPresentationAcceptance })) }, null, 2));
