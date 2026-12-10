import { spawn, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = resolve(process.env.OM_SOURCE_ROOT ?? join(here, "../.."));
const piExecutable = process.env.PI_EXECUTABLE;
const piPackageRoot = process.env.PI_PACKAGE_ROOT;
if (!piExecutable || !piPackageRoot) throw new Error("PI_EXECUTABLE and PI_PACKAGE_ROOT are required");
for (const path of [piExecutable, piPackageRoot, join(sourceRoot, "src/index.ts"), join(sourceRoot, "tests/native/fixtures/controlled-provider.ts")]) {
	if (!existsSync(path)) throw new Error(`required path missing: ${path}`);
}
const version = spawnSync(piExecutable, ["--version"], { encoding: "utf8" });
if (version.status !== 0 || version.stdout.trim() !== "0.85.1") throw new Error(`expected Pi 0.85.1: ${version.stdout}${version.stderr}`);

function assert(value, message) { if (!value) throw new Error(message); }
async function sleep(ms) { await new Promise((resolveSleep) => setTimeout(resolveSleep, ms)); }
async function readTrace(path) {
	if (!existsSync(path)) return [];
	return (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
}
function custom(entries, type) { return entries.filter((entry) => entry.type === "custom" && entry.customType === type); }
function memoryEntries(entries) { return entries.filter((entry) => entry.type === "custom" && String(entry.customType).startsWith("om.")); }
function widgetEvents(rpc, from = 0) { return rpc.events.slice(from).filter((event) => event.type === "extension_ui_request" && event.method === "setWidget" && event.widgetKey === "om"); }
function widgetText(rpc, from = 0) { return widgetEvents(rpc, from).flatMap((event) => event.widgetLines ?? []).join("\n"); }

class Rpc {
	constructor(child) {
		this.child = child; this.events = []; this.pending = new Map(); this.seq = 0; this.stderr = "";
		child.stderr.on("data", (data) => { this.stderr += data.toString(); });
		const decoder = new StringDecoder("utf8"); let buffer = "";
		child.stdout.on("data", (chunk) => {
			buffer += decoder.write(chunk);
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				let line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1); if (!line) continue;
				const event = JSON.parse(line); this.events.push(event);
				if (event.type === "response" && event.id && this.pending.has(event.id)) { this.pending.get(event.id)(event); this.pending.delete(event.id); }
			}
		});
		this.exit = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
	}
	request(command, timeout = 12000) {
		const id = `req-${++this.seq}`;
		return new Promise((resolveRequest, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout ${command.type}: ${this.stderr}`)); }, timeout);
			this.pending.set(id, (response) => { clearTimeout(timer); response.success ? resolveRequest(response.data ?? response) : reject(new Error(JSON.stringify(response))); });
			this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		});
	}
	async entries() { return (await this.request({ type: "get_entries" })).entries; }
	async close() {
		if (this.child.exitCode !== null) return this.exit;
		this.child.kill("SIGTERM");
		const graceful = await Promise.race([this.exit, sleep(2_000).then(() => undefined)]);
		if (graceful) return graceful;
		this.child.kill("SIGKILL");
		return Promise.race([this.exit, sleep(2_000).then(() => ({ code: null, signal: "SIGKILL-timeout" }))]);
	}
}

let allocated = {};
async function cleanupAllocated(resources) {
	if (resources.rpc) await resources.rpc.close();
	if (resources.env) await rm(resources.env.root, { recursive: true, force: true });
}

async function prepare(name, scenario, { passive = false, showStatusBar = false } = {}) {
	const root = await mkdtemp(join(tmpdir(), `continuous-om-${name}-`));
	allocated.env = { root };
	const packageRoot = join(root, "package"), agentDir = join(root, "agent"), sessions = join(root, "sessions"), fixtures = join(packageRoot, "fixtures");
	await Promise.all([mkdir(packageRoot), mkdir(agentDir), mkdir(sessions)]);
	await mkdir(fixtures);
	await cp(join(sourceRoot, "src"), join(packageRoot, "src"), { recursive: true });
	await cp(join(sourceRoot, "package.json"), join(packageRoot, "package.json"));
	await cp(join(sourceRoot, "tests/native/fixtures/controlled-provider.ts"), join(fixtures, "controlled-provider.ts"));
	await symlink(piPackageRoot, join(packageRoot, "node_modules"));
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ "observational-memory": {
		passive, showStatusBar, observeAfterTokens: 1, reflectAfterTokens: 1, observerChunkMaxTokens: 500,
		compactAfterTokens: 1, observationsPoolMaxTokens: 10000, observationsPoolTargetTokens: 9000,
		agentMaxTurns: 12, agentMaxTokens: 2048, showWorkerNotifications: false, debugLog: true,
		model: { provider: "om-controlled", id: "memory", thinking: "off" },
	} }));
	const trace = join(root, "trace.jsonl"), control = join(root, "control.txt");
	await writeFile(trace, ""); await writeFile(control, "");
	const env = { root, packageRoot, agentDir, sessions, trace, control, scenario, passive };
	allocated.env = env;
	return env;
}
function launch(env, session) {
	const args = ["--mode", "rpc", "--offline", "--no-extensions", "--approve", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-builtin-tools",
		"--session-dir", env.sessions, "--provider", "om-controlled", "--model", "memory",
		"-e", join(env.packageRoot, "fixtures/controlled-provider.ts"), "-e", join(env.packageRoot, "src/index.ts")];
	if (session) args.push("--session", session);
	const child = spawn(piExecutable, args, { cwd: env.root, env: { ...process.env, PI_CODING_AGENT_DIR: env.agentDir, PI_OFFLINE: "1", PI_OBSERVATIONAL_MEMORY_PASSIVE: env.passive ? "true" : "false", OM_NATIVE_TRACE: env.trace, OM_NATIVE_CONTROL: env.control, OM_NATIVE_SCENARIO: env.scenario }, stdio: ["pipe", "pipe", "pipe"] });
	const rpc = new Rpc(child);
	allocated.rpc = rpc;
	return rpc;
}
async function seed(env, { count = 1, covered = false } = {}) {
	const session = join(env.sessions, covered ? "covered.jsonl" : "source.jsonl");
	const now = new Date().toISOString();
	const rows = [{ type: "session", version: 3, id: "00000000-0000-4000-8000-000000000001", timestamp: now, cwd: env.root }];
	let parentId = null;
	for (let index = 0; index < count; index++) {
		const userId = (index * 2 + 1).toString(16).padStart(8, "0");
		rows.push({ type: "message", id: userId, parentId, timestamp: now, message: { role: "user", content: `Synthetic source ${index} `.padEnd(index === count - 1 ? 120 : 1400, "x"), timestamp: Date.now() } }); parentId = userId;
		const assistantId = (index * 2 + 2).toString(16).padStart(8, "0");
		rows.push({ type: "message", id: assistantId, parentId, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: `Synthetic reply ${index}` }], api: "om-controlled-api", provider: "om-controlled", model: "memory", usage: { input: 400, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 404, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() } }); parentId = assistantId;
	}
	if (covered) {
		const observationEntryId = "000000ff";
		rows.push({ type: "custom", id: observationEntryId, parentId, timestamp: now, customType: "om.observations.recorded", data: { observations: [{ id: "aaaaaaaaaaaa", content: "Controlled safe OM observation", timestamp: now, relevance: "high", sourceEntryIds: ["00000001"], tokenCount: 8 }], coversUpToId: count > 1 ? "00000004" : parentId } });
		rows.push({ type: "custom", id: "000000fe", parentId: observationEntryId, timestamp: now, customType: "om.observation.coverage", data: { version: 1, coversUpToId: parentId } });
	}
	await writeFile(session, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`); return session;
}
async function waitFor(rpc, predicate, label, timeout = 12000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) { const entries = await rpc.entries(); if (await predicate(entries)) return entries; await sleep(25); }
	throw new Error(`${label}: timeout; stderr=${rpc.stderr}; events=${JSON.stringify(rpc.events.slice(-10))}`);
}
async function waitForTrace(rpc, env, predicate, label) { return waitFor(rpc, async () => predicate(await readTrace(env.trace)), label); }
async function waitForStatus(rpc, pattern, label, timeout = 12000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const cursor = rpc.events.length; await rpc.request({ type: "prompt", message: "/om:status" });
		const statusEvents = rpc.events.slice(cursor).filter((event) => event.type === "extension_ui_request" && event.method === "notify");
		if (pattern.test(JSON.stringify(statusEvents))) return statusEvents;
		await sleep(25);
	}
	throw new Error(`${label}: status timeout; events=${JSON.stringify(rpc.events.slice(-20))}`);
}

const results = [];
async function run(name, body) {
	const started = Date.now();
	allocated = {};
	try {
		const { env, rpc } = await body.setup();
		await body.check(env, rpc);
		results.push({ name, ms: Date.now() - started, status: "pass" }); console.log(`PASS ${name}`);
	} finally {
		await cleanupAllocated(allocated);
		allocated = {};
	}
}

async function verifySetupFailureCleanup(name, afterLaunch) {
	const started = Date.now();
	allocated = {};
	let root; let rpc;
	try {
		const env = await prepare(`cleanup-${name}`, "normal");
		root = env.root;
		if (afterLaunch) {
			rpc = launch(env);
			await rpc.request({ type: "get_state" });
			throw new Error("injected failure after launch/RPC");
		}
		throw new Error("injected failure after allocation");
	} catch (error) {
		assert(String(error).includes("injected failure"), `${name}: unexpected setup error ${error}`);
	} finally {
		await cleanupAllocated(allocated);
		allocated = {};
	}
	assert(root && !existsSync(root), `${name}: allocated root was not removed`);
	if (rpc) {
		const exited = await rpc.exit;
		assert(exited.code !== null || exited.signal !== null, `${name}: launched process did not exit`);
	}
	results.push({ name: `setup-cleanup-${name}`, ms: Date.now() - started, status: "pass" });
	console.log(`PASS setup-cleanup-${name}`);
}

await verifySetupFailureCleanup("after-allocation", false);
await verifySetupFailureCleanup("after-launch-rpc", true);

await run("startup-final-tail-real-lane-overlap-and-typo-correction", {
	setup: async () => { const env = await prepare("startup", "concurrent"); const session = await seed(env, { count: 3 }); return { env, rpc: launch(env, session) }; },
	check: async (env, rpc) => {
		await rpc.request({ type: "get_state" });
		const entries = await waitFor(rpc, (current) => custom(current, "om.observations.recorded").length === 1 && custom(current, "om.reflections.recorded").length === 1 && custom(current, "om.observation.coverage").some((entry) => entry.data.coversUpToId === "00000006"), "continuous drain");
		const trace = await readTrace(env.trace); const overlap = trace.find((row) => row.event === "reflector.call_while_observer_held");
		assert(!rpc.events.some((event) => event.type === "agent_start"), "startup worker caused foreground agent turn");
		assert(overlap?.observerHoldActive === true, "reflector call was not observed while the observer hold was active");
		const overlapIndex = trace.indexOf(overlap), releaseIndex = trace.findIndex((row) => row.event === "provider.released" && row.lane === "observer");
		assert(overlapIndex >= 0 && releaseIndex > overlapIndex, "observer released before proven reflector overlap");
		assert(trace.some((row) => row.event === "provider.call" && row.toolResults?.some((tool) => /invalid|not valid/i.test(tool.text))), "validator typo feedback not observed");
		assert(custom(entries, "om.observations.recorded").length === 1, "failed observer attempts appended content");
	},
});

await run("observer-and-reflector-schema-feedback-is-sanitized", {
	setup: async () => { const env = await prepare("schema", "schema"); const session = await seed(env, { count: 1 }); const rpc = launch(env); await rpc.request({ type: "get_state" }); await rpc.request({ type: "switch_session", sessionPath: session }); return { env, rpc }; },
	check: async (env, rpc) => {
		const entries = await waitFor(rpc, (current) => custom(current, "om.observations.recorded").length === 1 && custom(current, "om.reflections.recorded").length === 1, "schema correction");
		const trace = await readTrace(env.trace), feedback = trace.flatMap((row) => row.toolResults ?? []).filter((tool) => tool.tool?.startsWith("validate_") && tool.isError);
		assert(feedback.length >= 2, "both malformed validator calls were not observed");
		assert(feedback.every((tool) => tool.text.length <= 1000 && !tool.text.includes("NATIVE_SCHEMA_SENTINEL_")), "raw malformed schema payload leaked into model-facing feedback");
		assert(custom(entries, "om.observations.recorded").length === 1 && custom(entries, "om.reflections.recorded").length === 1, "schema failures appended content");
	},
});

for (const lane of ["observer", "reflector"]) {
	await run(`${lane}-length-then-normal-stop-remains-noncommittable`, {
		setup: async () => { const env = await prepare(`terminal-${lane}`, `terminal-${lane}`); const session = await seed(env, { count: 1, covered: lane === "reflector" }); env.prelaunchMemory = memoryEntries((await readFile(session, "utf8")).trim().split("\n").map(JSON.parse)); const rpc = launch(env); await rpc.request({ type: "get_state" }); await rpc.request({ type: "switch_session", sessionPath: session }); return { env, rpc }; },
		check: async (env, rpc) => {
			await waitForTrace(rpc, env, (trace) => trace.some((row) => row.event === "terminal.normal_stop" && row.lane === lane), `${lane} normal stop after length`);
			await waitForStatus(rpc, new RegExp(`${lane === "observer" ? "Observer error" : "Maintenance reflecting error"}:[\\s\\S]*(length|output allowance)`, "i"), `${lane} terminal-length blocked status`);
			const trace = await readTrace(env.trace);
			for (const event of ["terminal.first_record_accepted", "terminal.length_refused", "terminal.validation_consumed", "terminal.final_record_accepted", "terminal.normal_stop"]) {
				assert(trace.some((row) => row.event === event && row.lane === lane), `${lane}: missing ${event}`);
			}
			const laneCalls = trace.filter((row) => row.event === "provider.call" && row.lane === lane);
			assert(laneCalls.length === 6, `${lane}: expected one six-call worker run without outer retry, got ${laneCalls.length}`);
			const recorder = lane === "observer" ? "record_observations" : "record_reflections";
			const validator = lane === "observer" ? "validate_source_entry_ids" : "validate_supporting_observation_ids";
			const feedback = laneCalls.at(-1)?.toolResults ?? [];
			assert(feedback.filter((item) => item.tool === recorder).length === 2, `${lane}: expected two accepted recorder results`);
			assert(feedback.filter((item) => item.tool === recorder).every((item) => !item.isError), `${lane}: recorder feedback contained an error`);
			assert(feedback.at(-1)?.tool === recorder && !feedback.at(-1)?.isError, `${lane}: final recorder result was not accepted before stop`);
			const validators = feedback.filter((item) => item.tool === validator);
			assert(validators.some((item) => item.isError) && validators.at(-1)?.isError === false, `${lane}: validator length refusal did not recover to accepted validation`);
			const settled = memoryEntries(await rpc.entries()); await sleep(100); const later = memoryEntries(await rpc.entries());
			assert(JSON.stringify(settled) === JSON.stringify(env.prelaunchMemory) && JSON.stringify(later) === JSON.stringify(env.prelaunchMemory), `${lane} terminal sequence changed content or coverage from pre-launch seed`);
		},
	});
}

await run("status-bar-off-on-is-presentation-only-while-held", {
	setup: async () => { const env = await prepare("status", "hold", { showStatusBar: true }); const session = await seed(env, { count: 1 }); const rpc = launch(env); await rpc.request({ type: "get_state" }); await rpc.request({ type: "switch_session", sessionPath: session }); return { env, rpc }; },
	check: async (env, rpc) => {
		await waitForTrace(rpc, env, (trace) => trace.some((row) => row.event === "provider.held" && row.lane === "observer"), "held observer");
		const beforeEntries = await rpc.entries(), beforeTrace = await readTrace(env.trace);
		const offCursor = rpc.events.length; await rpc.request({ type: "prompt", message: "/om:status-bar" });
		const off = widgetEvents(rpc, offCursor); assert(off.some((event) => event.widgetLines === undefined), "first toggle did not emit an off clear in its own event window");
		const onCursor = rpc.events.length; await rpc.request({ type: "prompt", message: "/om:status-bar" });
		const on = widgetEvents(rpc, onCursor); assert(on.some((event) => Array.isArray(event.widgetLines) && event.widgetLines.length > 0), "second toggle did not emit an on widget in its own event window");
		const afterEntries = await rpc.entries(), afterTrace = await readTrace(env.trace), delta = afterTrace.slice(beforeTrace.length);
		assert(JSON.stringify(memoryEntries(afterEntries)) === JSON.stringify(memoryEntries(beforeEntries)), "toggle changed memory ledger while observer was held");
		assert(!delta.some((row) => ["provider.aborted", "provider.released", "provider.call"].includes(row.event)), "toggle changed provider work while observer was held");
		assert(afterTrace.filter((row) => row.event === "provider.held" && row.lane === "observer" && row.active === true).length === 1, "observer hold ownership was not singular and active");
	},
});

await run("native-fallback-held-worker-and-graceful-shutdown-abort", {
	setup: async () => { const env = await prepare("fallback", "hold"); const session = await seed(env, { count: 60 }); const rpc = launch(env); await rpc.request({ type: "get_state" }); await rpc.request({ type: "switch_session", sessionPath: session }); return { env, rpc }; },
	check: async (env, rpc) => {
		await waitForTrace(rpc, env, (trace) => trace.some((row) => row.event === "provider.held" && row.active === true), "held observer");
		const compact = await rpc.request({ type: "compact" }); assert(compact.summary.includes("NATIVE CONTROLLED SUMMARY") && compact.details?.type !== "om.folded", "incomplete coverage did not use native fallback");
		const sessionPath = join(env.sessions, "source.jsonl");
		const before = (await readFile(sessionPath, "utf8")).trim().split("\n").map(JSON.parse);
		await rpc.request({ type: "prompt", message: "/native:shutdown" });
		const exited = await rpc.exit; assert(exited.code === 0, `graceful shutdown failed: ${JSON.stringify(exited)} ${rpc.stderr}`);
		const trace = await readTrace(env.trace);
		assert(trace.some((row) => row.event === "host.session_shutdown"), "real host session_shutdown was not observed");
		assert(trace.some((row) => row.event === "provider.aborted" && row.lane === "observer" && row.wasActive === true), "session shutdown did not abort the active provider hold");
		const persisted = (await readFile(sessionPath, "utf8")).trim().split("\n").map(JSON.parse);
		assert(persisted.length === before.length && JSON.stringify(persisted) === JSON.stringify(before), "post-shutdown session ledger entries or count differ from the complete pre-shutdown ledger");
		assert(before.some((entry) => entry.type === "compaction"), "native compaction entry missing");
	},
});

await run("covered-source-uses-safe-custom-om-summary", {
	setup: async () => { const env = await prepare("custom", "normal", { passive: true }); const session = await seed(env, { count: 60, covered: true }); const rpc = launch(env); await rpc.request({ type: "get_state" }); await rpc.request({ type: "switch_session", sessionPath: session }); return { env, rpc }; },
	check: async (env, rpc) => {
		const compact = await rpc.request({ type: "compact" });
		assert(compact.details?.type === "om.folded" && compact.summary.includes("Controlled safe OM observation"), `covered source did not use safe OM summary: ${JSON.stringify(compact)}`);
		assert(!(await readTrace(env.trace)).some((row) => row.event === "provider.call" && row.lane === "foreground"), "custom summary unexpectedly called native provider");
	},
});

console.log(JSON.stringify({ piVersion: version.stdout.trim(), sourceRoot, offline: true, controlledProviderOnly: true, cases: results }, null, 2));
