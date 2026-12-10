import http from "node:http";
import { createHook } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const required = ["OM_SOURCE_ROOT", "PI_EXECUTABLE", "PI_PACKAGE_ROOT", "PI_SUBAGENTS_ROOT", "OM_EXPECTED_SOURCE_REVISION", "OM_NATIVE_OUTPUT_DIR"];
for (const key of required) if (!process.env[key]) throw new Error(`${key} is required`);
const sourceRoot = process.env.OM_SOURCE_ROOT;
const extensionRoot = process.env.OM_EXTENSION_ROOT ?? sourceRoot;
const piExecutable = process.env.PI_EXECUTABLE;
const packageRoot = process.env.PI_PACKAGE_ROOT;
const expectedHead = process.env.OM_EXPECTED_SOURCE_REVISION;
const outputDir = process.env.OM_NATIVE_OUTPUT_DIR;
const subagentsRoot = process.env.PI_SUBAGENTS_ROOT;
const existingCases = ["ordinary-pressure", "normal-overlap", "cancelled-overlap", "held-http-tool", "terminal-failure-disable", "actual-subagents"];
const lifecycleCases = ["lifecycle-new", "lifecycle-fork", "lifecycle-tree"];
const qualificationCases = [...lifecycleCases, "tree-om-cancel-idle", "overflow-retry", "passive-hidden-controls", "passive-covered-fold", "active-abort-manual", "quiet-recovery-settlement", "disable-after-publication-settlement", "shutdown", "later-veto"];
const cases = [...existingCases, ...qualificationCases];
const selected = process.argv.includes("--case") ? process.argv[process.argv.indexOf("--case") + 1] : null;
const leakControl = process.argv.includes("--leak-control");
const leakVariant = process.env.OM_LEAK_CONTROL_VARIANT ?? null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function bounded(promise, ms) { let timer; const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve({ status: "timeout" }), ms); }); try { return await Promise.race([Promise.resolve(promise).then((value) => ({ status: "fulfilled", value }), (error) => ({ status: "rejected", error: String(error) })), deadline]); } finally { clearTimeout(timer); } }
const git = (...args) => { const r = spawnSync("git", args, { cwd: sourceRoot, encoding: "utf8" }); if (r.status) throw new Error(r.stderr); return r.stdout.trim(); };
const sha = (value) => createHash("sha256").update(value).digest("hex");
const requireText = (path) => readFileSync(path);
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
const originalText = "An arbitrary retained request with a small image.";
const notificationText = "A controlled completed-worker notification.";
const transformMarker = "SYNTHETIC_PRECEDING_CONTEXT_TRANSFORM";
const timeoutOrigins = new Map();
createHook({ init(id, type) { if (type === "Timeout") timeoutOrigins.set(id, new Error().stack); }, destroy(id) { timeoutOrigins.delete(id); } }).enable();

function cleanEnv(extra = {}) {
  const keep = ["PATH", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL"];
  return Object.assign(Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), extra);
}
function validateInputs() {
  for (const path of [sourceRoot, extensionRoot, piExecutable, packageRoot, subagentsRoot, join(sourceRoot, "src/index.ts"), join(extensionRoot, "src/index.ts"), join(extensionRoot, "package.json"), join(here, "fixtures/om-only-provider.ts"), join(here, "fixtures/om-only-diagnostic.ts"), join(here, "fixtures/om-only-transform.ts"), join(here, "fixtures/om-only-actual-subagents.ts"), join(here, "fixtures/om-only-lifecycle-veto.ts"), join(subagentsRoot, "src/index.ts")]) if (!existsSync(path)) throw new Error(`missing required path: ${path}`);
  const pv = spawnSync(piExecutable, ["--version"], { encoding: "utf8", env: cleanEnv() });
  if (pv.status || pv.stdout.trim() !== "0.85.1") throw new Error(`expected Pi CLI 0.85.1: ${pv.stdout}${pv.stderr}`);
  const pkg = spawnSync(process.execPath, ["-e", `console.log(require(${JSON.stringify(join(packageRoot, "package.json"))}).version)`], { encoding: "utf8", env: cleanEnv() }).stdout.trim();
  if (pkg !== "0.85.1") throw new Error(`expected Pi package 0.85.1, got ${pkg}`);
  if (git("rev-parse", "HEAD") !== expectedHead) throw new Error(`source HEAD differs from ${expectedHead}`);
  const subagentsPkg = JSON.parse(readFileSync(join(subagentsRoot, "package.json"), "utf8"));
  if (subagentsPkg.version !== "0.19.0") throw new Error(`expected pi-subagents 0.19.0, got ${subagentsPkg.version}`);
  if (sha(requireText(join(subagentsRoot, "src/index.ts"))) !== "622d44b11e615ec0509f13e858dcad4a40789e4613c03583930327f15d9ec6a9") throw new Error("unexpected pi-subagents src/index.ts hash");
}
await mkdir(outputDir, { recursive: true });
validateInputs();

if (leakControl && !selected) {
  await runLeakControlParent();
} else if (!selected) {
  const beforeHead = git("rev-parse", "HEAD"), beforeTree = git("rev-parse", "HEAD^{tree}"), beforeTracked = git("status", "--porcelain", "--untracked-files=no"), beforeSubagents = await packageSnapshot(subagentsRoot);
  const outcomes = [];
  for (const name of cases) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--case", name], { encoding: "utf8", timeout: 45_000, env: cleanEnv({ ...Object.fromEntries(required.map((k) => [k, process.env[k]])), ...(process.env.OM_EXTENSION_ROOT ? { OM_EXTENSION_ROOT: process.env.OM_EXTENSION_ROOT } : {}) }) });
    outcomes.push({ name, status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, timedOut: r.error?.code === "ETIMEDOUT" });
    process.stdout.write(r.stdout); process.stderr.write(r.stderr);
  }
  const remnants = (await readdir(tmpdir())).filter((name) => name.startsWith("om-only-native-"));
  const afterSubagents = await packageSnapshot(subagentsRoot);
  const result = { cases: outcomes, head: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), tracked: git("status", "--porcelain", "--untracked-files=no"), remnants, protectedPackage: { before: beforeSubagents, after: afterSubagents, unchanged: JSON.stringify(beforeSubagents) === JSON.stringify(afterSubagents) } };
  result.pass = outcomes.length === cases.length && outcomes.every((o) => o.status === 0) && result.head === beforeHead && result.tree === beforeTree && result.tracked === beforeTracked && remnants.length === 0 && result.protectedPackage.unchanged;
  await writeFile(join(outputDir, "results.json"), JSON.stringify(result, null, 2));
  process.exitCode = result.pass ? 0 : 1;
} else {
  if (!cases.includes(selected)) throw new Error(`unknown case ${selected}`);
  await runSelected(selected);
}

async function runLeakControlParent() {
  const deadlineMs = 15_000;
  const beforeHead = git("rev-parse", "HEAD");
  const beforeTree = git("rev-parse", "HEAD^{tree}");
  const beforeTracked = git("status", "--porcelain", "--untracked-files=no");
  const beforeSubagents = await packageSnapshot(subagentsRoot);
  const outcomes = [];
  for (const variant of ["without-om", "with-om"]) {
    const startedAt = Date.now();
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--case", "actual-subagents"], {
      encoding: "utf8",
      timeout: deadlineMs,
      killSignal: "SIGTERM",
      env: cleanEnv({ ...Object.fromEntries(required.map((key) => [key, process.env[key]])), ...(process.env.OM_EXTENSION_ROOT ? { OM_EXTENSION_ROOT: process.env.OM_EXTENSION_ROOT } : {}), OM_LEAK_CONTROL_VARIANT: variant }),
    });
    outcomes.push({ variant, deadlineMs, startedAt, finishedAt: Date.now(), status: result.status, signal: result.signal, timedOut: result.error?.code === "ETIMEDOUT", stdout: result.stdout, stderr: result.stderr });
  }
  const evidenceByVariant = Object.fromEntries(await Promise.all(outcomes.map(async ({ variant }) => [variant, JSON.parse(await readFile(join(outputDir, `actual-subagents-${variant}.evidence.json`), "utf8"))])));
  const cleanupByVariant = Object.fromEntries(await Promise.all(outcomes.map(async ({ variant }) => [variant, JSON.parse(await readFile(join(outputDir, `actual-subagents-${variant}.cleanup.json`), "utf8"))])));
  const afterSubagents = await packageSnapshot(subagentsRoot);
  const origin = (cleanup) => cleanup.timeoutOriginsAfterTeardown.filter((stack) => stack.includes("AgentWidget.ensureTimer") && stack.includes("agent-widget.ts:343"));
  const widgetOrigins = Object.fromEntries(Object.entries(cleanupByVariant).map(([variant, cleanup]) => [variant, origin(cleanup)]));
  const assertions = {
    exactVariants: outcomes.length === 2 && outcomes[0].variant === "without-om" && outcomes[1].variant === "with-om",
    bothFunctionallyPassed: Object.values(evidenceByVariant).every((evidence) => evidence.pass),
    bothTimedOutNaturallyUnsettled: outcomes.every((outcome) => outcome.timedOut && outcome.status === null && outcome.signal === "SIGTERM"),
    sameWidgetTimerOrigin: widgetOrigins["without-om"].length === 1 && widgetOrigins["with-om"].length === 1,
    samePostTeardownTimeoutCount: cleanupByVariant["without-om"].activeResourcesAfterTeardown.filter((type) => type === "Timeout").length === cleanupByVariant["with-om"].activeResourcesAfterTeardown.filter((type) => type === "Timeout").length,
    sameSubagentsSource: JSON.stringify(evidenceByVariant["without-om"].provenance.subagents) === JSON.stringify(evidenceByVariant["with-om"].provenance.subagents),
    omExcludedFromComparator: !evidenceByVariant["without-om"].extensionPaths.includes(join(sourceRoot, "src/index.ts")) && evidenceByVariant["with-om"].extensionPaths.includes(join(sourceRoot, "src/index.ts")),
    protectedInputsUnchanged: beforeHead === git("rev-parse", "HEAD") && beforeTree === git("rev-parse", "HEAD^{tree}") && beforeTracked === git("status", "--porcelain", "--untracked-files=no") && JSON.stringify(beforeSubagents) === JSON.stringify(afterSubagents),
  };
  const result = { name: "H3C2A", conclusion: Object.values(assertions).every(Boolean) ? "PRE_EXISTING_NOT_WORSENED" : "BLOCKED", assertions, outcomes, evidenceByVariant, cleanupByVariant, widgetOrigins, protectedPackage: { before: beforeSubagents, after: afterSubagents } };
  result.pass = result.conclusion === "PRE_EXISTING_NOT_WORSENED";
  await writeFile(join(outputDir, "h3c2a-results.json"), JSON.stringify(result, null, 2));
  console.log(`${result.pass ? "PASS" : "BLOCKED"} H3C2A`);
  process.exitCode = result.pass ? 0 : 1;
}

async function leakControlScenario(c) {
  const withOm = c.variant === "with-om";
  const prompt = c.session.prompt(originalText, { images: [{ type: "image", data: png, mimeType: "image/png" }] });
  prompt.catch(() => {});
  if (withOm) {
    await wait(async () => (await rows(c.trace)).some((row) => row.event === "probe.compaction.prepared") && c.server.requests.some((request) => request.body.lane === "observer"), "OM preparation and held observer");
    await c.server.releaseObserver();
    await wait(async () => (await rows(c.sessionFile)).some((row) => row.type === "compaction" && row.fromHook === true && row.details?.type === "om.folded"), "OM fold");
  }
  const promptOutcome = await outcome(prompt, 12_000);
  await c.invoke("/om-spawn-controlled-subagent");
  await wait(async () => (await rows(c.trace)).some((row) => row.event === "subagents:completed"), "actual child completion", 12_000);
  await wait(async () => (await rows(c.sessionFile)).some((row) => (row.type === "custom" || row.type === "custom_message") && row.customType === "subagent-notification"), "actual package notification persisted", 12_000);
  await wait(() => Promise.resolve(c.server.requests.some((request) => request.body.purpose === "foreground-turn" && JSON.stringify(request.body.messages).includes("task-notification"))), "actual notification turn", 12_000);
  await globalThis[Symbol.for("pi-subagents:manager")]?.waitForAll();
  const branch = await rows(c.sessionFile);
  const trace = await rows(c.trace);
  const events = trace.filter((row) => String(row.event).startsWith("subagents:"));
  const notifications = branch.filter((row) => (row.type === "custom" || row.type === "custom_message") && row.customType === "subagent-notification");
  const childRequests = c.server.requests.filter((request) => request.body.model?.id === "child");
  const extensionPaths = [...c.extensions];
  const assertions = {
    promptCompleted: promptOutcome.status === "fulfilled",
    readyAndRpc: events.some((row) => row.event === "subagents:ready") && events.some((row) => row.event === "subagents:ping:reply" && row.data?.success) && events.some((row) => row.event === "subagents:spawn:reply" && row.data?.success),
    actualLifecycle: events.some((row) => row.event === "subagents:started") && events.some((row) => row.event === "subagents:completed"),
    childExecutedOnce: childRequests.length === 1,
    notificationPersistedOnce: notifications.length === 1,
    expectedOmLoading: extensionPaths.includes(join(sourceRoot, "src/index.ts")) === withOm,
  };
  return { name: `actual-subagents-${c.variant}`, variant: c.variant, pass: Object.values(assertions).every(Boolean), assertions, extensionPaths, provenance: { pi: { executable: piExecutable, packageRoot, version: "0.85.1" }, subagents: await packageSnapshot(subagentsRoot), om: withOm ? { sourceRoot, head: git("rev-parse", "HEAD"), indexSha256: sha(await readFile(join(sourceRoot, "src/index.ts"))) } : null }, promptOutcome, branch, trace, requests: c.server.requests, uiEvents: c.uiEvents };
}

async function packageSnapshot(root) {
  const files = ["package.json"];
  async function walk(relative) { for (const entry of await readdir(join(root, relative), { withFileTypes: true })) { const next = join(relative, entry.name); if (entry.isDirectory()) await walk(next); else if (entry.isFile()) files.push(next); } }
  await walk("src"); files.sort();
  const hashes = Object.fromEntries(await Promise.all(files.map(async (relative) => [relative, sha(await readFile(join(root, relative)))])));
  return { version: JSON.parse(await readFile(join(root, "package.json"), "utf8")).version, fileCount: files.length, aggregate: sha(JSON.stringify(hashes)), hashes };
}
async function seed(path) {
  const rows = [{ type: "session", version: 3, id: "40000000-0000-4000-8000-000000000001", timestamp: new Date().toISOString(), cwd: sourceRoot }];
  let parentId = null;
  for (let i = 0; i < 40; i++) {
    const uid = (i * 2 + 1).toString(16).padStart(8, "0"), aid = (i * 2 + 2).toString(16).padStart(8, "0");
    rows.push({ type: "message", id: uid, parentId, timestamp: new Date().toISOString(), message: { role: "user", content: `seed-${i}-`.padEnd(1400, String(i % 10)), timestamp: Date.now() } });
    rows.push({ type: "message", id: aid, parentId: uid, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: `reply-${i}` }], api: "om-probe-api", provider: "om-probe", model: "foreground", usage: { input: 10000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 10001, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() } });
    parentId = aid;
  }
  await writeFile(path, rows.map(JSON.stringify).join("\n") + "\n");
  return rows;
}
async function rows(path) { const text = await readFile(path, "utf8").catch(() => ""); return text.trim() ? text.trim().split("\n").map(JSON.parse) : []; }

async function collectUsageEvidence(agentDir, tracePath, sessionId) {
  const failed = { usageResponsesMatch: false, usageCountersMatch: false, usageAttributionMatches: false, usageNoForeground: false, usagePrivacyAndUnknown: false, usageDebugIndependent: false };
  try {
    const expected = (await rows(tracePath)).filter((row) => row.event === "provider.usage_terminal" && ["observer", "reflector", "dropper"].includes(row.lane));
    const usageDir = join(agentDir, "observational-memory", "usage");
    const files = await readdir(usageDir).catch(() => []);
    const parsed = [];
    for (const file of files) {
      const raw = await readFile(join(usageDir, file), "utf8");
      if (!raw.endsWith("\n")) throw new Error("unterminated usage row");
      parsed.push(...raw.trimEnd().split("\n").map(JSON.parse));
    }
    const ids = parsed.map((row) => row.recordId);
    const byResponseId = new Map(parsed.map((row) => [row.response?.responseId, row]));
    const expectedIds = expected.map((row) => row.responseId);
    const matching = expected.length > 0 && parsed.length === expected.length && new Set(ids).size === ids.length && new Set(expectedIds).size === expectedIds.length && expectedIds.every((id) => byResponseId.has(id));
    const sameUsage = (actual, expectedUsage) => ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every((key) => actual?.[key] === expectedUsage?.[key]) && ["input", "output", "cacheRead", "cacheWrite", "total"].every((key) => actual?.cost?.[key] === expectedUsage?.cost?.[key]);
    const assertions = {
      usageResponsesMatch: matching,
      usageCountersMatch: matching && expected.every((entry) => sameUsage(byResponseId.get(entry.responseId)?.usage, entry.usage)),
      usageAttributionMatches: matching && expected.every((entry) => {
        const row = byResponseId.get(entry.responseId);
        return row?.sessionId === sessionId && row?.workerRole === entry.lane && row?.requestedModel?.provider === "om-probe" && row?.requestedModel?.id === "worker" && row?.resolvedModel?.provider === "om-probe" && row?.resolvedModel?.id === "worker" && row?.resolvedModel?.api === "om-probe-api" && row?.response?.provider === "om-probe" && row?.response?.model === "worker" && row?.response?.api === "om-probe-api" && row?.stopReason === entry.finalStopReason;
      }),
      usageNoForeground: matching && parsed.every((row) => row.workerRole !== "foreground" && row.requestedModel?.id === "worker" && row.resolvedModel?.id === "worker" && expectedIds.includes(row.response?.responseId)),
      usagePrivacyAndUnknown: parsed.every((row) => row.usageCompleteness === "unknown") && !JSON.stringify(parsed).includes(originalText) && !JSON.stringify(parsed).includes("controlled observer terminal failure") && !JSON.stringify(parsed).includes("OM_PROBE_URL"),
      usageDebugIndependent: !existsSync(join(agentDir, "observational-memory", "debug.ndjson")) && !existsSync(join(agentDir, "observational-memory", "debug")),
    };
    return { assertions, summary: { expectedResponseIds: expectedIds, observedResponseIds: parsed.map((row) => row.response?.responseId), files, rowCount: parsed.length } };
  } catch {
    return { assertions: failed, summary: { status: "unreadable" } };
  }
}

async function wait(check, label, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await check(); if (v) return v; await sleep(15); } throw new Error(`timeout: ${label}`); }
async function outcome(promise, ms = 8000) { const result = await bounded(promise, ms); return result.status === "timeout" ? { status: "pending" } : result; }
function text(message) { return typeof message?.content === "string" ? message.content : (message?.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join(""); }
function count(branch, predicate) { return branch.filter(predicate).length; }

async function makeServer(tracePath, mode) {
  const requests = []; let observer = 0, foreground = 0, holdObserver = true, holdForeground = false, closedAt = null; const observerWaiters = [], foregroundWaiters = [];
  const log = async (event, data = {}) => appendFile(tracePath, JSON.stringify({ source: "server", at: Date.now(), tNs: process.hrtime.bigint().toString(), event, ...data }) + "\n");
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); const bodyText = JSON.stringify(body); const toolNames = (body.tools ?? []).map((t) => t.name);
    const requestId = requests.length + 1; const completeInputChars = JSON.stringify({ systemPrompt: body.systemPrompt, messages: body.messages, tools: body.tools }).length;
    const record = { requestId, body, bodyHash: sha(raw), completeInputChars, characterTokenEstimate: Math.ceil(completeInputChars / 4), budgetChars: Math.max(0, (body.model?.contextWindow - body.outputAllowance) * 4), arrivedAt: Date.now(), aborted: false, respondedAt: null };
    req.on("aborted", () => { record.aborted = true; void log("http.aborted", { requestId }); });
    requests.push(record); await writeFile(join(dirname(tracePath), `request-${requestId}.json`), raw); await log("http.arrival", { requestId, lane: body.lane, purpose: body.purpose, completeInputChars, characterTokenEstimate: record.characterTokenEstimate });
    const answer = async () => {
      if (mode === "terminal-failure-disable" && body.lane === "observer") { const action = { terminalError: "controlled observer terminal failure", measuredInput: record.characterTokenEstimate, responseId: `usage-http-${requestId}` }; await log("http.terminal", { requestId, action }); record.respondedAt = Date.now(); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(action)); return; }
      let action;
      if (body.lane === "observer") {
        observer++; const ids = [...bodyText.matchAll(/\[Source entry id: ([0-9a-f]{8})\]/gi)].map((m) => m[1]);
        action = observer === 1 ? { tool: "validate_source_entry_ids", args: { sourceEntryIds: [ids[0]] } } : observer === 2 ? { tool: "record_observations", args: { observations: [{ timestamp: "2026-09-17 12:00", content: "All controlled seeded source entries remain represented.", relevance: "high", sourceEntryIds: ids }] } } : { text: "observer complete" };
      } else if (body.lane === "reflector" || body.lane === "dropper") action = { text: `${body.lane} complete` };
      else {
        const messageText = (message) => typeof message?.content === "string" ? message.content : (message?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
        const visible = (body.messages ?? []).map(messageText);
        const latest = messageText([...(body.messages ?? [])].reverse().find((message) => message.role === "user"));
        const effectAlreadyCompleted = (body.messages ?? []).some((message) => message.role === "toolResult" && messageText(message).includes("PROBE_NO_EFFECT_COMPLETE"));
        if (body.model?.id === "child") action = { text: latest.includes("CONTROLLED_ACTUAL_CHILD_MARKER") ? "CONTROLLED_ACTUAL_CHILD_RESULT" : "UNEXPECTED_CHILD_INPUT" };
        else if (mode === "overflow-retry" && body.purpose === "foreground-turn" && ++foreground === 1) action = { terminalError: "Requested token count exceeds the model's maximum context length of 40000 tokens", measuredInput: record.characterTokenEstimate };
        else if (body.purpose === "foreground-turn" && latest.includes(notificationText) && !effectAlreadyCompleted) action = { tool: "probe_no_effect", args: {} };
        else action = { text: body.purpose === "native-summary" ? "CONTROLLED NATIVE SUMMARY" : latest.includes(originalText) ? "CONTROLLED ORIGINAL COMPLETE" : latest.includes("task-notification") ? "CONTROLLED ACTUAL NOTIFICATION COMPLETE" : "CONTROLLED FOREGROUND" };
      }
      action.measuredInput = record.characterTokenEstimate; action.responseId = `usage-http-${requestId}`; record.respondedAt = Date.now(); await log("http.response", { requestId, lane: body.lane, purpose: body.purpose, action }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(action));
    };
    if (body.lane === "observer" && holdObserver) observerWaiters.push(answer);
    else if (body.purpose === "foreground-turn" && holdForeground) { holdForeground = false; foregroundWaiters.push(answer); await log("foreground.held", { requestId }); }
    else await answer();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, holdForeground: () => { holdForeground = true; }, releaseObserver: async () => { holdObserver = false; for (const f of observerWaiters.splice(0)) await f(); }, releaseForeground: async () => { for (const f of foregroundWaiters.splice(0)) await f(); }, close: async () => { closedAt = Date.now(); server.closeAllConnections?.(); const result = await bounded(new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())), 2000); if (result.status !== "fulfilled") throw new Error(`server close ${result.status}${result.error ? `: ${result.error}` : ""}`); }, get closedAt() { return closedAt; } };
}

async function runSelected(name) {
  let root, agentDir, trace, initialSessionId, server, session, runtime, evidence; let cleanup = {}; const extensionErrors = [];
  try {
    root = await mkdtemp(join(tmpdir(), `om-only-native-${name}-`));
    agentDir = join(root, "agent"); const sessionsDir = join(root, "sessions"), sessionFile = join(sessionsDir, "session.jsonl"); trace = join(root, "trace.jsonl");
    await mkdir(agentDir); await mkdir(sessionsDir); await writeFile(trace, ""); const seeded = await seed(sessionFile);
    const passive = name === "passive-hidden-controls" || name === "passive-covered-fold";
    if (name === "passive-covered-fold") {
      const firstKeptEntryId = "0000004b";
      const sourceEntryIds = seeded.filter((entry) => entry.type === "message" && Number.parseInt(entry.id, 16) <= Number.parseInt(firstKeptEntryId, 16)).map((entry) => entry.id);
      const parentId = seeded.at(-1).id;
      const receipt = { type: "custom", id: "passive-covered-receipt", parentId, timestamp: new Date().toISOString(), customType: "om.observations.recorded", data: { observations: [{ id: "facefeedcafe", content: "The canonical seeded transcript remains represented through the prepared passive cut.", timestamp: "2026-09-17 12:00", relevance: "high", sourceEntryIds, tokenCount: 12 }], coversUpToId: firstKeptEntryId } };
      await appendFile(sessionFile, `${JSON.stringify(receipt)}\n`);
    }
    const reserveTokens = name === "overflow-retry" ? 4000 : 31000;
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "om-probe", defaultModel: "foreground", compaction: { reserveTokens, keepRecentTokens: 1000 }, "observational-memory": { passive, observeAfterTokens: 1, reflectAfterTokens: 999999, observerChunkMaxTokens: 500, compactAfterTokens: 999999, observationsPoolMaxTokens: 10000, observationsPoolTargetTokens: 9000, agentMaxTurns: 8, agentMaxTokens: 1024, showWorkerNotifications: false, model: { provider: "om-probe", id: "worker", thinking: "off" } } }));
    server = await makeServer(trace, name);
    Object.assign(process.env, cleanEnv({ HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", OM_PROBE_URL: server.url, OM_EXTENSION_TRACE: trace }));
    const sdk = await import(pathToFileURL(join(packageRoot, "dist/index.js")).href);
    const extensions = [join(here, "fixtures/om-only-provider.ts"), join(here, "fixtures/om-only-diagnostic.ts")];
    if (name === "held-http-tool") extensions.push(join(here, "fixtures/om-only-transform.ts"));
    if (name === "actual-subagents") extensions.push(join(here, "fixtures/om-only-actual-subagents.ts"), join(subagentsRoot, "src/index.ts"));
    if (!(name === "actual-subagents" && leakVariant === "without-om")) extensions.push(join(extensionRoot, "src/index.ts"));
    if (name === "disable-after-publication-settlement") extensions.push(join(here, "fixtures/om-only-settlement-hold.ts"));
    if (name === "later-veto") extensions.push(join(here, "fixtures/om-only-lifecycle-veto.ts"));
    for (const p of extensions) if (!existsSync(p)) throw new Error(`missing extension ${p}`);
    const model = { id: "foreground", name: "foreground", api: "om-probe-api", provider: "om-probe", baseUrl: server.url, reasoning: false, input: ["text", "image"], contextWindow: 40000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    process.env.OM_ACTUAL_SUBAGENT_CWD = root;
    const createRuntime = async ({ cwd, agentDir: nextAgentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = sdk.SettingsManager.create(cwd, nextAgentDir);
      const services = await sdk.createAgentSessionServices({ cwd, agentDir: nextAgentDir, settingsManager, resourceLoaderOptions: { additionalExtensionPaths: extensions, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true } });
      const loaded = services.resourceLoader.getExtensions();
      if (loaded.errors.length) throw new Error(`extension errors: ${JSON.stringify(loaded.errors)}`);
      const made = await sdk.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, noTools: "builtin" });
      return { ...made, services, diagnostics: services.diagnostics };
    };
    const uiEvents = [];
    const bind = async (nextSession) => {
      session = nextSession;
      await session.bindExtensions({ mode: "rpc", onError: (error) => { const item = { method: "extensionError", error: error && typeof error === "object" ? { extensionPath: error.extensionPath, event: error.event, error: error.error, stack: error.stack } : String(error), at: Date.now() }; extensionErrors.push(item); uiEvents.push(item); } });
      const ui = session.extensionRunner.createContext().ui;
      session.extensionRunner.setUIContext({ ...ui, notify: (message, type) => uiEvents.push({ method: "notify", message, type, at: Date.now() }), setWidget: (key, lines, options) => uiEvents.push({ method: "setWidget", key, lines, options, at: Date.now() }) }, "rpc");
    };
    if (qualificationCases.includes(name)) {
      runtime = await sdk.createAgentSessionRuntime(createRuntime, { cwd: root, agentDir, sessionManager: sdk.SessionManager.open(sessionFile, sessionsDir, root) });
      runtime.setRebindSession(bind); await bind(runtime.session);
    } else {
      const settingsManager = sdk.SettingsManager.create(root, agentDir);
      const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager, additionalExtensionPaths: extensions, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
      await loader.reload();
      const loaded = loader.getExtensions();
      if (loaded.errors.length) throw new Error(`extension errors: ${JSON.stringify(loaded.errors)}`);
      const made = await sdk.createAgentSession({ cwd: root, agentDir, resourceLoader: loader, settingsManager, sessionManager: sdk.SessionManager.open(sessionFile, sessionsDir, root), model, noTools: "builtin" });
      await bind(made.session);
    }
    initialSessionId = session.sessionId;
    const invoke = async (command) => { uiEvents.push({ method: "driver.command", command, at: Date.now() }); const target = runtime?.session ?? session; const result = await outcome(target.prompt(command), 4000); uiEvents.push({ method: "driver.result", command, result, at: Date.now() }); return result; };
    evidence = name === "actual-subagents" && leakVariant
      ? await leakControlScenario({ variant: leakVariant, session, server, trace, sessionFile, seeded, uiEvents, invoke, sdk, extensions })
      : qualificationCases.includes(name)
        ? await qualificationScenario(name, { get session() { return runtime.session; }, runtime, server, trace, sessionFile, sessionsDir, seeded, uiEvents, invoke, sdk, root })
        : await scenario(name, { session, server, trace, sessionFile, seeded, uiEvents, invoke, sdk });
    await writeFile(join(outputDir, `${evidence.name}.evidence.json`), JSON.stringify(evidence, null, 2));
    if (!evidence.pass) { console.error(`CONTRACT_FAIL ${name}: ${JSON.stringify(evidence.assertions)}`); process.exitCode = 1; } else console.log(`PASS ${name}`);
  } catch (error) { console.error(`HARNESS_ERROR ${name}: ${error?.stack ?? error}`); process.exitCode = 2; }
  finally {
    cleanup.startedAt = Date.now();
    if (runtime) {
      cleanup.runtimeDispose = await bounded(runtime.dispose(), 3000);
      cleanup.shutdown = { status: "fulfilled", value: "owned-by-runtime-dispose" };
      cleanup.abort = { status: "fulfilled", value: "owned-by-runtime-dispose" };
    } else if (session) {
      cleanup.shutdown = await bounded(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), 3000);
      cleanup.abort = await bounded(Promise.resolve(session.abort()), 2000);
      try { session.abortCompaction(); cleanup.sessionDispose = await bounded(session.dispose(), 3000); } catch (e) { cleanup.disposeError = String(e); }
      cleanup.runtimeDispose = { status: "fulfilled", value: "no-runtime" };
    } else {
      cleanup.shutdown = cleanup.abort = cleanup.runtimeDispose = { status: "fulfilled", value: "no-session" };
    }
    cleanup.server = await bounded((async () => { await server?.releaseObserver(); await server?.releaseForeground(); await server?.close(); })(), 3000);
    if (evidence && (name === "ordinary-pressure" || name === "terminal-failure-disable")) {
      const usage = await collectUsageEvidence(agentDir, trace, initialSessionId);
      Object.assign(evidence.assertions, usage.assertions);
      evidence.usage = usage.summary;
      evidence.provenance = {
        ...(evidence.provenance ?? {}),
        om: {
          sourceRoot,
          extensionRoot,
          loadedEntryPath: join(extensionRoot, "src/index.ts"),
          extensionPackageSha256: sha(await readFile(join(extensionRoot, "package.json"))),
          sourceEntrySha256: sha(await readFile(join(sourceRoot, "src/index.ts"))),
          sourceHead: git("rev-parse", "HEAD"),
        },
      };
    }
    cleanup.naturalResourceDrain = await bounded((async () => {
      while ((process.getActiveResourcesInfo?.() ?? []).some((type) => ["ChildProcess", "ProcessWrap"].includes(type))) await sleep(20);
    })(), 5000);
    cleanup.extensionErrors = [...extensionErrors];
    cleanup.activeResourcesAfterTeardown = process.getActiveResourcesInfo?.() ?? [];
    cleanup.activeHandlesAfterTeardown = (process._getActiveHandles?.() ?? []).map((handle) => ({ type: handle?.constructor?.name, pid: handle?.pid, killed: handle?.killed, exitCode: handle?.exitCode, signalCode: handle?.signalCode, hasRef: typeof handle?.hasRef === "function" ? handle.hasRef() : undefined }));
    cleanup.timeoutOriginsAfterTeardown = [...timeoutOrigins.values()];
    if (root) await rm(root, { recursive: true, force: true });
    cleanup.removed = root ? !existsSync(root) : true;
    cleanup.finishedAt = Date.now();
    if (evidence) {
      evidence.cleanup = cleanup;
      evidence.extensionErrorsThroughTeardown = [...extensionErrors];
      evidence.assertions.noUnexpectedExtensionErrors = extensionErrors.length === 0;
      evidence.pass = Object.values(evidence.assertions).every(Boolean);
      await writeFile(join(outputDir, `${evidence.name}.evidence.json`), JSON.stringify(evidence, null, 2));
      if (!evidence.pass) process.exitCode = 1;
    }
    await writeFile(join(outputDir, `${evidence?.name ?? name}.cleanup.json`), JSON.stringify(cleanup, null, 2));
    if (!cleanup.removed || cleanup.shutdown?.status !== "fulfilled" || cleanup.abort?.status !== "fulfilled" || cleanup.sessionDispose?.status === "timeout" || cleanup.sessionDispose?.status === "rejected" || cleanup.server?.status !== "fulfilled" || cleanup.runtimeDispose?.status !== "fulfilled" || cleanup.naturalResourceDrain?.status !== "fulfilled" || cleanup.disposeError || extensionErrors.length) process.exitCode = 2;
  }
}

async function scenario(name, c) {
  const baselineIds = c.seeded.filter((e) => e.type === "message").map((e) => e.id); let original, custom, heldPhase, abortedAttempt;
  original = c.session.prompt(originalText, { images: [{ type: "image", data: png, mimeType: "image/png" }] }); original.catch(() => {});
  await wait(async () => (await rows(c.trace)).some((r) => r.event === "probe.compaction.prepared") && c.server.requests.some((r) => r.body.lane === "observer"), "actual preparation and held observer");
  if (name === "normal-overlap" || name === "cancelled-overlap" || name === "held-http-tool") {
    if (name === "cancelled-overlap") { c.session.abortCompaction(); await wait(async () => (await rows(c.trace)).some((r) => r.event === "probe.compaction.abort"), "abort capture"); }
    if (name === "held-http-tool") c.server.holdForeground();
    custom = c.session.sendCustomMessage({ customType: "subagent-notification", content: notificationText, display: true, details: { id: name, status: "completed" } }, { deliverAs: "followUp", triggerTurn: true }); custom.catch(() => {});
  }
  if (name === "actual-subagents") {
    await c.invoke("/om-spawn-controlled-subagent");
    await wait(async () => (await rows(c.trace)).some((r) => r.event === "subagents:completed"), "actual child completion", 12000);
    await wait(async () => (await rows(c.sessionFile)).some((r) => (r.type === "custom" || r.type === "custom_message") && r.customType === "subagent-notification"), "actual package notification persisted", 12000);
    await wait(() => Promise.resolve(c.server.requests.some((r) => r.body.purpose === "foreground-turn" && JSON.stringify(r.body.messages).includes("task-notification"))), "actual notification foreground HTTP", 12000);
  }
  if (name === "terminal-failure-disable") {
    await c.server.releaseObserver(); await wait(async () => (await rows(c.trace)).some((r) => r.event === "http.terminal"), "terminal observer error");
    await c.invoke("/om:status");
    await wait(() => Promise.resolve(c.uiEvents.some((e) => e.method === "notify" && String(e.message).includes("paused"))), "actual paused status");
    custom = c.session.sendCustomMessage({ customType: "subagent-notification", content: notificationText, display: true, details: { id: name, status: "completed" } }, { deliverAs: "followUp", triggerTurn: true }); custom.catch(() => {});
    await sleep(150); heldPhase = { controlAt: Date.now(), originalState: await outcome(original, 0), customState: await outcome(custom, 0), requests: c.server.requests.length, foregroundRequests: c.server.requests.filter((r) => r.body.purpose === "foreground-turn").length, nativeRequests: c.server.requests.filter((r) => r.body.purpose === "native-summary").length, ui: [...c.uiEvents], branch: await rows(c.sessionFile) }; await c.invoke("/om:disable");
  } else {
    if (name === "held-http-tool") await wait(async () => (await rows(c.trace)).some((r) => r.event === "foreground.held"), "held foreground HTTP");
    await c.server.releaseObserver();
    await wait(async () => (await rows(c.sessionFile)).some((r) => r.type === "compaction" && r.fromHook === true && r.details?.type === "om.folded"), "persisted OM fold");
    if (name === "held-http-tool") { heldPhase = { at: Date.now(), originalState: await outcome(original, 0), customState: await outcome(custom, 0), requests: c.server.requests.length, branch: await rows(c.sessionFile) }; await c.server.releaseForeground(); }
  }
  const natural = await Promise.all([outcome(original, 9000), ...(custom ? [outcome(custom, 9000)] : [])]);
  if (name === "actual-subagents") await globalThis[Symbol.for("pi-subagents:manager")]?.waitForAll();
  const branch = await rows(c.sessionFile), trace = await rows(c.trace); const assembled = c.sdk.buildSessionContext(branch).messages;
  const http = c.server.requests.map((r) => ({ ...r, body: r.body })); const foreground = http.filter((r) => r.body.purpose === "foreground-turn"), native = http.filter((r) => r.body.purpose === "native-summary");
  const folds = branch.filter((e) => e.type === "compaction" && e.fromHook === true && e.details?.type === "om.folded"); const persisted = trace.filter((r) => r.event === "probe.compaction.persisted");
  const toolCalls = branch.flatMap((e) => e.type === "message" && Array.isArray(e.message?.content) ? e.message.content.filter((p) => p.type === "toolCall" && p.name === "probe_no_effect") : []); const toolResults = branch.filter((e) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "probe_no_effect").map((e) => e.message);
  const seededActual = c.seeded.map((expected) => branch.find((entry) => entry.id === expected.id));
  const allRaw = seededActual.every((actual, index) => actual !== undefined && JSON.stringify(actual) === JSON.stringify(c.seeded[index]));
  const latestFold = folds.at(-1);
  const normalized = (message) => JSON.parse(JSON.stringify(message));
  const assembledCounts = new Map(); for (const message of assembled) { const key = JSON.stringify(normalized(message)); assembledCounts.set(key, (assembledCounts.get(key) ?? 0) + 1); }
  const rawAfterCutRepresented = !latestFold || (() => { const cut = branch.findIndex((e) => e.id === latestFold.firstKeptEntryId); const needed = new Map(); for (const entry of branch.slice(cut).filter((e) => e.type === "message")) { const key = JSON.stringify(normalized(entry.message)); needed.set(key, (needed.get(key) ?? 0) + 1); } return [...needed].every(([key, n]) => (assembledCounts.get(key) ?? 0) >= n); })();
  const nativeStreams = trace.filter((r) => r.event === "provider.stream_entry" && r.purpose === "native-summary");
  const exactImageBlocks = branch.flatMap((e) => e.type === "message" && Array.isArray(e.message?.content) ? e.message.content.filter((p) => p.type === "image" && p.data === png && p.mimeType === "image/png") : []);
  const sentImageBlocks = foreground.flatMap((r) => (r.body.messages ?? []).flatMap((m) => Array.isArray(m.content) ? m.content.filter((p) => p.type === "image" && p.data === png && p.mimeType === "image/png") : []));
  const assistantTexts = branch.filter((e) => e.type === "message" && e.message?.role === "assistant").map((e) => text(e.message));
  const common = {
    natural: natural.every((o) => o.status === "fulfilled"), all80RawRetained: allRaw, originalOnce: count(branch, (e) => e.type === "message" && e.message?.role === "user" && text(e.message) === originalText) === 1,
    originalAssistantCompletedOnce: assistantTexts.filter((value) => value === "CONTROLLED ORIGINAL COMPLETE").length === 1,
    imagePersistedOnce: exactImageBlocks.length === 1, imageSentOnce: sentImageBlocks.length === 1,
    notificationOnce: custom ? count(branch, (e) => (e.type === "custom" || e.type === "custom_message") && e.customType === "subagent-notification" && e.content === notificationText) === 1 : true,
    completeRequestCharacterBudgets: http.length > 0 && http.every((r) => r.completeInputChars <= r.budgetChars && r.characterTokenEstimate === Math.ceil(r.completeInputChars / 4)),
    probeToolRegisteredAndActive: foreground.filter((r) => r.body.model?.id !== "child").length > 0 && foreground.filter((r) => r.body.model?.id !== "child").every((r) => r.body.tools.some((tool) => tool.name === "probe_no_effect")),
    noExplicitDisable: name === "terminal-failure-disable" ? c.uiEvents.filter((e) => e.method === "driver.command" && e.command === "/om:disable").length === 1 : c.uiEvents.every((e) => !(e.method === "driver.command" && e.command === "/om:disable")),
    persistedOracle: name === "terminal-failure-disable" ? folds.length === 0 : folds.length >= 1 && persisted.some((entry) => entry.data?.newPersistedEntries?.some((actual) => actual.id === entry.data?.eventEntryId)),
    noNativeSummary: name === "terminal-failure-disable" ? native.length >= 1 && nativeStreams.length >= 1 : native.length === 0 && nativeStreams.length === 0,
    rawAfterCutRepresented,
  };
  const streamAt = trace.find((r) => r.event === "provider.stream_entry" && r.purpose === "foreground-turn")?.tNs;
  const arrivalAt = trace.find((r) => r.event === "http.arrival" && r.purpose === "foreground-turn")?.tNs;
  const persistedAt = persisted.find((r) => r.data?.newPersistedEntries?.length)?.tNs;
  const specific = name === "ordinary-pressure" ? { oneForeground: foreground.length === 1, foldBeforeForeground: [persistedAt, streamAt, arrivalAt].every((x) => typeof x === "string" && BigInt(x) > 0n) && BigInt(persistedAt) < BigInt(streamAt) && BigInt(streamAt) < BigInt(arrivalAt) }
    : name === "normal-overlap" ? { twoNatural: natural.length === 2, notificationAssistantCompletedOnce: assistantTexts.filter((value) => value === "PROBE_NO_EFFECT_COMPLETE").length === 0 && toolResults.length === 1, actualFold: folds.length >= 1 }
    : name === "cancelled-overlap" ? { originalAborted: trace.some((r) => r.event === "probe.compaction.abort") && trace.some((r) => r.event === "probe.compaction.failed" && r.data?.aborted === true && r.data?.reason === "threshold"), distinctSuccessfulCandidate: trace.some((r) => r.event === "probe.compaction.persisted" && r.data?.reason === "manual" && r.data?.attemptAttribution?.kind === "unique" && r.data.attemptAttribution.attemptId !== trace.find((x) => x.event === "probe.compaction.abort")?.data?.attemptId), noDuplicateEffects: trace.filter((r) => r.event === "probe_tool.execute").length === 1 }
    : name === "held-http-tool" ? { heldBeforeRelease: heldPhase?.originalState?.status === "pending" && heldPhase?.customState?.status === "pending" && trace.some((r) => r.event === "foreground.held" && r.at <= heldPhase.at) && persisted.some((r) => r.at <= heldPhase.at), oneToolExecution: trace.filter((r) => r.event === "probe_tool.execute").length === 1, matchingToolIds: toolCalls.length === 1 && toolResults.length === 1 && toolCalls[0].id === toolResults[0].toolCallId, transformEveryRequest: foreground.every((r) => JSON.stringify(r.body.messages).includes(transformMarker)), transformNotPersisted: !JSON.stringify(branch).includes(transformMarker) }
    : name === "actual-subagents" ? (() => { const events = trace.filter((r) => String(r.event).startsWith("subagents:")); const records = branch.filter((e) => e.type === "custom" && e.customType === "subagents:record"); const notifications = branch.filter((e) => (e.type === "custom" || e.type === "custom_message") && e.customType === "subagent-notification"); return { readyAndRpc: events.some((e) => e.event === "subagents:ready") && events.some((e) => e.event === "subagents:ping:reply" && e.data?.success && e.data?.data?.version === 2) && events.some((e) => e.event === "subagents:spawn:reply" && e.data?.success && typeof e.data?.data?.id === "string"), actualLifecycle: events.some((e) => e.event === "subagents:started") && events.some((e) => e.event === "subagents:completed") && !events.some((e) => e.event === "subagents:created"), oneActualRecordAndNotification: records.length === 1 && notifications.length === 1 && records[0].data?.id === notifications[0].details?.id, childExecutedOnce: http.filter((r) => r.body.model?.id === "child").length === 1, actualNotificationAssistantCompletedOnce: assistantTexts.filter((value) => value === "CONTROLLED ACTUAL NOTIFICATION COMPLETE").length === 1 }; })()
    : { pausedStatus: heldPhase?.ui.some((e) => e.method === "notify" && String(e.message).includes("paused")), pendingBeforeDisable: heldPhase?.originalState?.status === "pending" && heldPhase?.customState?.status === "pending" && !heldPhase.branch.some((e) => e.type === "compaction" && e.fromHook === true), noForegroundBeforeDisable: heldPhase?.foregroundRequests === 0 && heldPhase?.nativeRequests === 0, observerNeverSucceeded: !heldPhase.branch.some((entry) => entry.type === "custom" && ["om.observations", "om.observation-batch", "observational-memory"].includes(entry.customType)) && trace.filter((r) => r.event === "probe.compaction.persisted" && r.at < heldPhase.controlAt).length === 0, nativeAfterControl: native.length > 0 && trace.filter((r) => (r.event === "provider.stream_entry" || r.event === "http.arrival") && r.purpose === "native-summary").every((r) => r.at > heldPhase.controlAt) };
  const assertions = { ...common, ...specific }; return { name, pass: Object.values(assertions).every(Boolean), assertions, natural, heldPhase, branch, assembled, trace, requests: http, uiEvents: c.uiEvents, counts: { streamEntries: trace.filter((r) => r.event === "provider.stream_entry").length, http: http.length, foreground: foreground.length, native: native.length, toolExecutions: trace.filter((r) => r.event === "probe_tool.execute").length }, evidenceHashes: { branch: sha(JSON.stringify(branch)), assembled: sha(JSON.stringify(assembled)) } };
}

async function qualificationScenario(name, c) {
  const startedAt = Date.now();
  const initialSession = c.session;
  const initialSessionId = initialSession.sessionId;
  const initialSessionFile = initialSession.sessionFile;
  const initialLeaf = initialSession.sessionManager.getLeafId();
  const initialFileBytes = await readFile(initialSessionFile);
  const traceRows = () => rows(c.trace);
  const branchRows = () => rows(initialSessionFile);
  let operationAttempts = 0; let successfulTreeTarget;
  const operation = async () => {
    operationAttempts++;
    if (name === "lifecycle-new" || name === "later-veto") return c.runtime.newSession();
    if (name === "lifecycle-fork") {
      const target = operationAttempts === 1 ? c.seeded[21].id : initialSession.sessionManager.getLeafId();
      return c.runtime.fork(target, { position: "at" });
    }
    successfulTreeTarget = operationAttempts === 1 ? c.seeded[21].id : (await branchRows()).filter((e) => e.type === "compaction" && e.fromHook === true).at(-1)?.id;
    return c.runtime.session.navigateTree(successfulTreeTarget, { summarize: false });
  };

  if (lifecycleCases.includes(name)) {
    const original = initialSession.prompt(originalText, { images: [{ type: "image", data: png, mimeType: "image/png" }] }); original.catch(() => {});
    await wait(async () => (await traceRows()).some((r) => r.event === "probe.compaction.prepared") && c.server.requests.some((r) => r.body.lane === "observer"), "held lifecycle preparation");
    c.server.holdForeground();
    const notification1 = initialSession.sendCustomMessage({ customType: "subagent-notification", content: `${notificationText} one`, display: true, details: { id: `${name}-one`, status: "completed" } }, { deliverAs: "followUp", triggerTurn: true });
    await wait(async () => (await traceRows()).some((r) => r.event === "foreground.held"), "first notification held in HTTP");
    const notification2 = initialSession.sendCustomMessage({ customType: "subagent-notification", content: `${notificationText} two`, display: true, details: { id: `${name}-two`, status: "completed" } }, { deliverAs: "followUp", triggerTurn: true });
    notification1.catch(() => {}); notification2.catch(() => {});
    const invocationLeaf = initialSession.sessionManager.getLeafId();
    const refused = await outcome(operation(), 1500);
    const refusalBranch = await branchRows();
    const refusalSnapshot = { at: Date.now(), result: refused, sessionId: c.runtime.session.sessionId, sessionFile: c.runtime.session.sessionFile, leaf: c.runtime.session.sessionManager.getLeafId(), pendingMessageCount: initialSession.pendingMessageCount, notification2Persisted: refusalBranch.some((e) => (e.type === "custom" || e.type === "custom_message") && e.content === `${notificationText} two`), original: await outcome(original, 0), notification1: await outcome(notification1, 0), notification2: await outcome(notification2, 0), requests: c.server.requests.map((r) => ({ requestId: r.requestId, lane: r.body.lane, purpose: r.body.purpose, aborted: r.aborted })) };
    await c.server.releaseObserver(); await c.server.releaseForeground();
    const natural = await Promise.all([outcome(original, 12000), outcome(notification1, 12000), outcome(notification2, 12000)]);
    await initialSession.waitForIdle();
    const retried = await outcome(operation(), 5000);
    const active = c.runtime.session;
    const afterRetryIdentity = { sessionId: active.sessionId, sessionFile: active.sessionFile, leaf: active.sessionManager.getLeafId() };
    const post = active.prompt("POST_LIFECYCLE_USABLE"); post.catch(() => {});
    const usable = await outcome(post, 20000);
    const oldBranch = await rows(initialSessionFile);
    const notifications = oldBranch.filter((e) => (e.type === "custom" || e.type === "custom_message") && e.customType === "subagent-notification");
    const folds = oldBranch.filter((e) => e.type === "compaction" && e.fromHook === true && e.details?.type === "om.folded");
    const lifecycleKind = name.slice("lifecycle-".length);
    const identityCorrect = lifecycleKind === "tree"
      ? afterRetryIdentity.sessionId === initialSessionId && afterRetryIdentity.leaf === successfulTreeTarget
      : afterRetryIdentity.sessionId !== initialSessionId && afterRetryIdentity.sessionFile !== initialSessionFile;
    const hostTreePrehookRefusal = lifecycleKind === "tree" && refused.status === "rejected" && String(refused.error).includes("Wait for the current response to finish before navigating the session tree.");
    const assertions = {
      realInitialRefusal: lifecycleKind === "tree" ? hostTreePrehookRefusal : refused.status === "fulfilled" && refused.value?.cancelled === true,
      refusalClassifiedAtOwningLayer: lifecycleKind === "tree" ? hostTreePrehookRefusal : refused.status === "fulfilled" && refused.value?.cancelled === true,
      refusalPromptAndQueuePending: refusalSnapshot.original.status === "pending" && refusalSnapshot.notification1.status === "pending" && refusalSnapshot.notification2.status === "fulfilled" && refusalSnapshot.notification2Persisted === false,
      sameIdentityAndBranchOnRefusal: refusalSnapshot.sessionId === initialSessionId && refusalSnapshot.sessionFile === initialSessionFile && refusalSnapshot.leaf === invocationLeaf,
      workerNotAbortedBeforeRelease: refusalSnapshot.requests.some((r) => r.lane === "observer" && r.aborted === false),
      naturalDrain: natural.every((x) => x.status === "fulfilled"),
      twoNotificationsExactlyOnce: notifications.filter((e) => String(e.content).startsWith(notificationText)).length === 2,
      originalAndImageExactlyOnce: oldBranch.filter((e) => e.type === "message" && e.message?.role === "user" && text(e.message) === originalText).length === 1 && oldBranch.flatMap((e) => Array.isArray(e.message?.content) ? e.message.content : []).filter((p) => p.type === "image" && p.data === png).length === 1,
      omFoldNoNativeSummary: folds.length >= 1 && c.server.requests.every((r) => r.body.purpose !== "native-summary"),
      retryAccepted: retried.status === "fulfilled" && retried.value?.cancelled !== true,
      correctResultIdentity: identityCorrect,
      replacementUsable: usable.status === "fulfilled",
      oldDurableFilePreserved: existsSync(initialSessionFile) && (await readFile(initialSessionFile)).length >= initialFileBytes.length,
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, initial: { sessionId: initialSessionId, sessionFile: initialSessionFile, leaf: initialLeaf }, refusalSnapshot, natural, retried, usable, afterRetryIdentity, final: { sessionId: active.sessionId, sessionFile: active.sessionFile, leaf: active.sessionManager.getLeafId() }, fullSeededBaseline: c.seeded, branch: oldBranch, trace: await traceRows(), requests: c.server.requests };
  }

  if (name === "tree-om-cancel-idle") {
    const command = await c.invoke("/om:catch-up");
    await wait(async () => (await traceRows()).some((row) => row.event === "probe.compaction.prepared") || c.server.requests.some((request) => request.body.lane === "observer"), "idle OM work admission");
    const idleAdmission = await outcome(initialSession.waitForIdle(), 1000);
    const before = { sessionId: initialSession.sessionId, file: initialSession.sessionFile, leaf: initialSession.sessionManager.getLeafId(), bytes: await readFile(initialSession.sessionFile) };
    const target = c.seeded[21].id;
    const attempted = await outcome(initialSession.navigateTree(target, { summarize: false }), 3000);
    const during = { sessionId: initialSession.sessionId, file: initialSession.sessionFile, leaf: initialSession.sessionManager.getLeafId(), bytes: await readFile(initialSession.sessionFile) };
    await c.server.releaseObserver();
    await initialSession.waitForIdle();
    const retried = await outcome(initialSession.navigateTree(target, { summarize: false }), 5000);
    const assertions = {
      omWorkHeldWithoutHostPrehookRefusal: idleAdmission.status === "pending" && attempted.status === "fulfilled",
      actualIdleOmCancellation: attempted.status === "fulfilled" && attempted.value?.cancelled === true,
      noHostPrehookError: attempted.status !== "rejected" || !String(attempted.error).includes("Wait for the current response to finish"),
      identityAndInputPreserved: before.sessionId === during.sessionId && before.file === during.file && before.leaf === during.leaf && Buffer.compare(before.bytes, during.bytes) === 0,
      retryAfterDrainSucceeds: retried.status === "fulfilled" && retried.value?.cancelled !== true,
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, command, idleAdmission, attempted, retried, before: { ...before, bytes: sha(before.bytes) }, during: { ...during, bytes: sha(during.bytes) }, fullSeededBaseline: c.seeded, branch: await branchRows(), trace: await traceRows(), requests: c.server.requests };
  }

  if (name === "overflow-retry") {
    const events = []; const unsubscribe = initialSession.subscribe((event) => events.push({ ...event, at: Date.now() }));
    const original = initialSession.prompt(originalText, { images: [{ type: "image", data: png, mimeType: "image/png" }] }); original.catch(() => {});
    await wait(async () => (await traceRows()).some((r) => r.event === "probe.compaction.prepared" && r.data?.reason === "overflow"), "overflow preparation", 10000);
    await c.server.releaseObserver();
    const natural = await outcome(original, 15000); unsubscribe();
    const branch = await branchRows(); const trace = await traceRows();
    const foreground = c.server.requests.filter((r) => r.body.purpose === "foreground-turn");
    const folds = branch.filter((e) => e.type === "compaction" && e.fromHook === true && e.details?.type === "om.folded");
    const assertions = {
      recognizedOverflowPreparation: trace.some((r) => r.event === "probe.compaction.prepared" && r.data?.reason === "overflow"),
      nativeWillRetry: events.some((e) => e.type === "compaction_start" && e.reason === "overflow") && events.some((e) => e.type === "compaction_end" && e.reason === "overflow" && e.willRetry === true && e.aborted === false),
      actualOmFold: folds.length === 1,
      exactForegroundRetryCount: foreground.length === 2,
      originalCompletedOnce: natural.status === "fulfilled" && branch.filter((e) => e.type === "message" && e.message?.role === "assistant" && text(e.message) === "CONTROLLED ORIGINAL COMPLETE").length === 1,
      originalAndImageSavedOnce: branch.filter((e) => e.type === "message" && e.message?.role === "user" && text(e.message) === originalText).length === 1 && branch.flatMap((e) => Array.isArray(e.message?.content) ? e.message.content : []).filter((p) => p.type === "image" && p.data === png).length === 1,
      noToolReplay: trace.filter((r) => r.event === "probe_tool.execute").length === 0,
      noNativeSummary: c.server.requests.every((r) => r.body.purpose !== "native-summary"),
      budgetsRecorded: c.server.requests.every((r) => Number.isInteger(r.completeInputChars) && Number.isInteger(r.characterTokenEstimate) && Number.isInteger(r.budgetChars)),
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, natural, events, fullSeededBaseline: c.seeded, branch, trace, requests: c.server.requests };
  }

  if (name === "passive-covered-fold") {
    const original = initialSession.prompt(originalText); original.catch(() => {});
    const prepared = await wait(async () => (await traceRows()).find((r) => r.event === "probe.compaction.prepared"), "passive covered preparation");
    const natural = await outcome(original, 12000);
    const branch = await branchRows(); const trace = await traceRows();
    const receipt = branch.find((entry) => entry.type === "custom" && entry.customType === "om.observations.recorded" && entry.id === "passive-covered-receipt");
    const fold = branch.find((entry) => entry.type === "compaction" && entry.fromHook === true && entry.details?.type === "om.folded");
    const assembled = c.sdk.buildSessionContext(branch).messages;
    const sourceIndex = new Map(branch.map((entry, index) => [entry.id, index]));
    const cutIndex = sourceIndex.get(prepared.data?.firstKeptEntryId);
    const coveredSourceIds = receipt?.data?.observations?.flatMap((observation) => observation.sourceEntryIds) ?? [];
    const requiredSourceIds = branch.slice(0, cutIndex + 1).filter((entry) => entry.type === "message").map((entry) => entry.id);
    const assertions = {
      actualPreparedCutMatchesReceipt: prepared.data?.firstKeptEntryId === receipt?.data?.coversUpToId,
      canonicalSourceBackedCoverageThroughCut: requiredSourceIds.length > 0 && requiredSourceIds.every((id) => coveredSourceIds.includes(id)),
      actualFromHookFoldPersisted: fold?.firstKeptEntryId === prepared.data?.firstKeptEntryId,
      noWorkerOrNativeTraffic: c.server.requests.every((request) => request.body.lane !== "observer" && request.body.lane !== "reflector" && request.body.lane !== "dropper" && request.body.purpose !== "native-summary"),
      originalNaturallyCompleted: natural.status === "fulfilled",
      originalSavedOnce: branch.filter((entry) => entry.type === "message" && entry.message?.role === "user" && text(entry.message) === originalText).length === 1,
      assembledRetainsOriginal: assembled.some((message) => message.role === "user" && text(message) === originalText),
      passiveRemainedEnabled: JSON.parse(await readFile(join(c.root, "agent/settings.json"), "utf8"))["observational-memory"].passive === true,
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, prepared, receipt, fold, natural, requiredSourceIds, coveredSourceIds, fullSeededBaseline: c.seeded, branch, assembled, trace, requests: c.server.requests, evidenceHashes: { branch: sha(JSON.stringify(branch)), assembled: sha(JSON.stringify(assembled)) } };
  }

  if (name === "passive-hidden-controls") {
    const original = initialSession.prompt(originalText); original.catch(() => {});
    await sleep(200);
    await c.invoke("/om:status");
    await c.invoke("/om:retry");
    const beforeDisable = { at: Date.now(), original: await outcome(original, 0), requests: c.server.requests.length, observer: c.server.requests.filter((r) => r.body.lane === "observer").length, native: c.server.requests.filter((r) => r.body.purpose === "native-summary").length, ui: [...c.uiEvents], branch: await branchRows() };
    await c.invoke("/om:disable");
    const natural = await outcome(original, 10000);
    const notification = initialSession.sendCustomMessage({ customType: "subagent-notification", content: notificationText, display: true, details: { id: name, status: "completed" } }, { deliverAs: "followUp", triggerTurn: true }); notification.catch(() => {});
    const notificationOutcome = await outcome(notification, 8000);
    c.server.holdForeground();
    const enableDuring = initialSession.prompt("HOLD_FOR_ENABLE_CONTROL"); enableDuring.catch(() => {});
    await wait(async () => (await traceRows()).some((r) => r.event === "foreground.held"), "disabled foreground held for enable control");
    const enableHeld = await c.invoke("/om:enable");
    await c.server.releaseForeground(); await outcome(enableDuring, 8000);
    const enableAfter = await c.invoke("/om:enable");
    const branch = await branchRows(); const trace = await traceRows();
    const assertions = {
      passiveVisiblePaused: beforeDisable.ui.some((e) => (e.method === "notify" || e.method === "setWidget") && JSON.stringify(e).toLowerCase().includes("passive")),
      retryDidNotWaive: beforeDisable.original.status === "pending" && beforeDisable.observer === 0 && beforeDisable.native === 0,
      zeroObservationReceiptsBeforeDisable: !beforeDisable.branch.some((e) => e.type === "custom" && e.customType === "om.observations.recorded"),
      disableAllowsNativeAndCompletion: natural.status === "fulfilled" && c.server.requests.some((r) => r.body.purpose === "native-summary"),
      noQueuedCustomLoss: notificationOutcome.status === "fulfilled" && branch.filter((e) => (e.type === "custom" || e.type === "custom_message") && e.customType === "subagent-notification").length === 1,
      enableRefusedDuringWorkThenSucceeds: enableHeld.status === "fulfilled" && enableAfter.status === "fulfilled" && c.uiEvents.some((e) => e.method === "notify" && String(e.message).toLowerCase().includes("remains disabled")) && c.uiEvents.some((e) => e.method === "notify" && String(e.message).toLowerCase().includes("enabled for this runtime")),
      passiveConfigUnchanged: JSON.parse(await readFile(join(c.root, "agent/settings.json"), "utf8"))["observational-memory"].passive === true,
      noObserverCalls: c.server.requests.every((r) => r.body.lane !== "observer"),
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, beforeDisable, controls: { enableHeld, enableAfter }, natural, notificationOutcome, fullSeededBaseline: c.seeded, branch, trace, requests: c.server.requests, uiEvents: c.uiEvents };
  }

  if (name === "active-abort-manual") {
    const original = initialSession.prompt(originalText); original.catch(() => {});
    await wait(async () => (await traceRows()).some((r) => r.event === "probe.compaction.prepared") && c.server.requests.some((r) => r.body.lane === "observer"), "active abort preparation");
    const notification = initialSession.sendCustomMessage({ customType: "subagent-notification", content: notificationText, display: true, details: { id: name, status: "completed" } }, { deliverAs: "followUp", triggerTurn: true }); notification.catch(() => {});
    const abortResult = await outcome(initialSession.abort(), 3000);
    const afterAbort = { original: await outcome(original, 0), notification: await outcome(notification, 0), requests: c.server.requests.map((r) => ({ requestId: r.requestId, lane: r.body.lane, aborted: r.aborted, respondedAt: r.respondedAt })) };
    await c.server.releaseObserver();
    const settledAfterRelease = { abort: await outcome(abortResult.status === "pending" ? initialSession.waitForIdle() : Promise.resolve(), 10000), original: await outcome(original, 10000), notification: await outcome(notification, 10000) };
    for (let i = 0; i < 12; i++) {
      initialSession.sessionManager.appendMessage({ role: "user", content: `manual-seed-${i}-`.padEnd(1600, "m"), timestamp: Date.now() });
      initialSession.sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: `manual-reply-${i}` }], api: "om-probe-api", provider: "om-probe", model: "foreground", usage: { input: 10000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 10001, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
    }
    c.server.holdForeground();
    const activeBeforeManual = initialSession.prompt("ACTIVE_BEFORE_MANUAL_COMPACT"); activeBeforeManual.catch(() => {});
    await wait(async () => (await traceRows()).some((r) => r.event === "foreground.held"), "foreground active before manual compact");
    const manual = initialSession.compact(); manual.catch(() => {});
    await wait(async () => (await traceRows()).some((r) => r.event === "probe.compaction.prepared" && r.data?.reason === "manual"), "manual preparation after native abort", 5000).catch(() => {});
    initialSession.abortCompaction(); await c.server.releaseForeground();
    const manualOutcome = await outcome(manual, 5000); const activeBeforeManualOutcome = await outcome(activeBeforeManual, 5000);
    await initialSession.waitForIdle().catch(() => {});
    let stableCount = -1, stableSince = Date.now();
    await wait(() => { const countNow = c.server.requests.length; if (countNow !== stableCount) { stableCount = countNow; stableSince = Date.now(); } return Promise.resolve(Date.now() - stableSince >= 300); }, "fixture request activity drained", 8000);
    const cutoff = Date.now(), requestCountAtCutoff = c.server.requests.length; await sleep(150);
    const trace = await traceRows(); const branch = await branchRows();
    const assertions = {
      nativeAbortSettled: abortResult.status === "pending" && settledAfterRelease.abort.status === "fulfilled",
      capturedActiveAbortSignal: trace.some((r) => r.event === "probe.compaction.abort"),
      originalNotMisreportedFulfilled: afterAbort.original.status !== "fulfilled",
      manualAbortBeforeHookOrCaptured: activeBeforeManualOutcome.status !== "pending" && manualOutcome.status === "rejected" && (String(manualOutcome.error).toLowerCase().includes("cancel") || trace.some((r) => r.event === "probe.compaction.failed" && r.data?.reason === "manual" && r.data?.aborted === true)),
      noLateHttpAfterCutoff: c.server.requests.length === requestCountAtCutoff && c.server.requests.every((r) => r.arrivedAt <= cutoff),
      noAutomaticReplay: branch.filter((e) => e.type === "message" && e.message?.role === "user" && text(e.message) === originalText).length <= 1,
      queuedEvidencePreserved: afterAbort.notification.status === "pending" || branch.some((e) => (e.type === "custom" || e.type === "custom_message") && e.customType === "subagent-notification"),
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, abortResult, afterAbort, settledAfterRelease, manualOutcome, activeBeforeManualOutcome, cutoff, requestCountAtCutoff, fullSeededBaseline: c.seeded, branch, trace, requests: c.server.requests };
  }

  if (name === "quiet-recovery-settlement") {
    const hostEvents = [];
    const unsubscribe = initialSession.subscribe((event) => {
      if (event.type !== "compaction_end") return;
      const row = { source: "driver", at: Date.now(), tNs: process.hrtime.bigint().toString(), event: "host.compaction_end", data: { reason: event.reason, aborted: event.aborted, willRetry: event.willRetry, isCompacting: initialSession.isCompacting } };
      hostEvents.push(row);
      void appendFile(c.trace, `${JSON.stringify(row)}\n`);
    });
    const original = initialSession.prompt(originalText, { images: [{ type: "image", data: png, mimeType: "image/png" }] }); original.catch(() => {});
    const initialPrepared = await wait(async () => (await traceRows()).find((row) => row.event === "probe.compaction.prepared" && row.data?.reason === "threshold"), "initial threshold compaction", 10000);
    initialSession.abortCompaction();
    await wait(async () => (await traceRows()).some((row) => row.event === "probe.compaction.abort" && row.data?.attemptId === initialPrepared.data?.attemptId), "initial compaction cancellation");
    await c.server.releaseObserver();
    const natural = await outcome(original, 15000);
    await initialSession.waitForIdle();
    unsubscribe();
    const branch = await branchRows(); const trace = await traceRows();
    const prepared = trace.filter((row) => row.event === "probe.compaction.prepared");
    const persisted = trace.filter((row) => row.event === "probe.compaction.persisted");
    const recovery = prepared.find((row) => row.data?.reason === "manual" && row.data?.attemptId !== initialPrepared.data?.attemptId);
    const fold = branch.filter((entry) => entry.type === "compaction" && entry.fromHook === true && entry.details?.type === "om.folded");
    const sessionCompactAt = persisted.find((row) => row.data?.attemptAttribution?.attemptId === recovery?.data?.attemptId)?.tNs;
    const hostSettledAt = hostEvents.find((row) => row.data?.reason === "manual" && row.data?.aborted === false)?.tNs;
    const originalStreamAt = trace.find((row) => row.event === "provider.stream_entry" && row.purpose === "foreground-turn")?.tNs;
    const replacement = await outcome(c.runtime.newSession(), 5000);
    const order = [sessionCompactAt, hostSettledAt, originalStreamAt];
    const assertions = {
      initialCompactionCancelled: trace.some((row) => row.event === "probe.compaction.failed" && row.data?.reason === "threshold" && row.data?.aborted === true),
      exactlyOneRecoveryCompaction: prepared.filter((row) => row.data?.reason === "manual").length === 1 && fold.length === 1,
      publicationThenHostSettlementThenOriginal: order.every((value) => typeof value === "string") && BigInt(sessionCompactAt) < BigInt(hostSettledAt) && BigInt(hostSettledAt) < BigInt(originalStreamAt),
      hostWasIdleBeforeCompletionEvent: hostEvents.some((row) => row.data?.reason === "manual" && row.data?.aborted === false && row.data?.isCompacting === false),
      originalNaturallyCompletedOnce: natural.status === "fulfilled" && branch.filter((entry) => entry.type === "message" && entry.message?.role === "user" && text(entry.message) === originalText).length === 1 && branch.filter((entry) => entry.type === "message" && entry.message?.role === "assistant" && text(entry.message) === "CONTROLLED ORIGINAL COMPLETE").length === 1,
      originalImagePreservedOnce: branch.flatMap((entry) => Array.isArray(entry.message?.content) ? entry.message.content : []).filter((part) => part.type === "image" && part.data === png).length === 1,
      noNativeSummaryDisableOrUnrelatedDelivery: c.server.requests.every((request) => request.body.purpose !== "native-summary") && !c.uiEvents.some((event) => event.method === "driver.command" && event.command === "/om:disable") && !branch.some((entry) => (entry.type === "custom" || entry.type === "custom_message") && entry.customType === "subagent-notification"),
      noDanglingLifecycleHold: replacement.status === "fulfilled" && replacement.value?.cancelled !== true,
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, natural, replacement, order: { sessionCompactAt, hostSettledAt, originalStreamAt }, initialPrepared, recovery, hostEvents, fullSeededBaseline: c.seeded, branch, trace, requests: c.server.requests };
  }

  if (name === "disable-after-publication-settlement") {
    const hostEvents = [];
    const unsubscribe = initialSession.subscribe((event) => {
      if (event.type !== "compaction_end") return;
      const row = { source: "driver", at: Date.now(), tNs: process.hrtime.bigint().toString(), event: "host.compaction_end", data: { reason: event.reason, aborted: event.aborted, isCompacting: initialSession.isCompacting } };
      hostEvents.push(row);
      void appendFile(c.trace, `${JSON.stringify(row)}\n`);
    });
    const original = initialSession.prompt(originalText, { images: [{ type: "image", data: png, mimeType: "image/png" }] }); original.catch(() => {});
    const initialPrepared = await wait(async () => (await traceRows()).find((row) => row.event === "probe.compaction.prepared" && row.data?.reason === "threshold"), "initial threshold compaction", 10000);
    initialSession.abortCompaction();
    await wait(async () => (await traceRows()).some((row) => row.event === "probe.compaction.abort" && row.data?.attemptId === initialPrepared.data?.attemptId), "initial compaction cancellation");
    await c.server.releaseObserver();
    const heldAfterPublication = await wait(async () => (await traceRows()).find((row) => row.event === "probe.settlement_hold.enter"), "post-publication host hold", 10000);
    const beforeDisable = { original: await outcome(original, 0), isCompacting: initialSession.isCompacting, requests: c.server.requests.length };
    const disableStarted = { tNs: process.hrtime.bigint().toString() };
    const disable = await c.invoke("/om:disable");
    const disableCompleted = { tNs: process.hrtime.bigint().toString() };
    const whileHeld = { original: await outcome(original, 0), isCompacting: initialSession.isCompacting, requests: c.server.requests.length };
    globalThis[Symbol.for("om-only:settlement-hold-release")]?.();
    const natural = await outcome(original, 15000);
    await initialSession.waitForIdle();
    unsubscribe();
    const branch = await branchRows(); const trace = await traceRows();
    const prepared = trace.filter((row) => row.event === "probe.compaction.prepared");
    const persisted = trace.filter((row) => row.event === "probe.compaction.persisted");
    const recovery = prepared.find((row) => row.data?.reason === "manual" && row.data?.attemptId !== initialPrepared.data?.attemptId);
    const sessionCompactAt = persisted.find((row) => row.data?.attemptAttribution?.attemptId === recovery?.data?.attemptId)?.tNs;
    const hostSettledAt = hostEvents.find((row) => row.data?.reason === "manual" && row.data?.aborted === false)?.tNs;
    const originalStreamAt = trace.find((row) => row.event === "provider.stream_entry" && row.purpose === "foreground-turn")?.tNs;
    const replacement = await outcome(c.runtime.newSession(), 5000);
    const native = c.server.requests.filter((request) => request.body.purpose === "native-summary");
    const fold = branch.filter((entry) => entry.type === "compaction" && entry.fromHook === true && entry.details?.type === "om.folded");
    const assertions = {
      exactDisableWindow: beforeDisable.original.status === "pending" && beforeDisable.isCompacting === true && disable.status === "fulfilled" && whileHeld.original.status === "pending" && whileHeld.isCompacting === true,
      publicationThenDisableThenHostSettlementThenOriginal: [sessionCompactAt, heldAfterPublication.tNs, disableStarted.tNs, disableCompleted.tNs, hostSettledAt, originalStreamAt].every((value) => typeof value === "string") && BigInt(sessionCompactAt) < BigInt(heldAfterPublication.tNs) && BigInt(heldAfterPublication.tNs) < BigInt(disableStarted.tNs) && BigInt(disableCompleted.tNs) < BigInt(hostSettledAt) && BigInt(hostSettledAt) < BigInt(originalStreamAt),
      savedFoldServedOriginalWithoutNativeSummary: fold.length === 1 && native.length === 0,
      originalCompletedOnceUnchanged: natural.status === "fulfilled" && branch.filter((entry) => entry.type === "message" && entry.message?.role === "user" && text(entry.message) === originalText).length === 1 && branch.filter((entry) => entry.type === "message" && entry.message?.role === "assistant" && text(entry.message) === "CONTROLLED ORIGINAL COMPLETE").length === 1 && branch.flatMap((entry) => Array.isArray(entry.message?.content) ? entry.message.content : []).filter((part) => part.type === "image" && part.data === png).length === 1,
      noImplicitReenableWorkOrNotification: prepared.filter((row) => row.data?.reason === "manual").length === 1 && c.server.requests.length === whileHeld.requests + 1 && !branch.some((entry) => (entry.type === "custom" || entry.type === "custom_message") && entry.customType === "subagent-notification") && !c.uiEvents.some((event) => event.method === "notify" && String(event.message).includes("enabled for this runtime")),
      noDanglingLifecycleHold: replacement.status === "fulfilled" && replacement.value?.cancelled !== true,
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, disable, beforeDisable, whileHeld, natural, replacement, order: { sessionCompactAt, heldAfterPublicationAt: heldAfterPublication.tNs, disableStartedAt: disableStarted.tNs, disableCompletedAt: disableCompleted.tNs, hostSettledAt, originalStreamAt }, initialPrepared, recovery, hostEvents, fullSeededBaseline: c.seeded, branch, trace, requests: c.server.requests, uiEvents: c.uiEvents };
  }

  if (name === "shutdown") {
    const original = initialSession.prompt(originalText); original.catch(() => {});
    await wait(async () => (await traceRows()).some((r) => r.event === "probe.compaction.prepared") && c.server.requests.some((r) => r.body.lane === "observer"), "shutdown held preparation");
    const notification = initialSession.sendCustomMessage({ customType: "subagent-notification", content: notificationText, display: true, details: { id: name, status: "completed" } }, { deliverAs: "followUp", triggerTurn: true }); notification.catch(() => {});
    const disposeStartedAt = Date.now(); const dispose = c.runtime.dispose(); dispose.catch(() => {});
    const disposeOutcome = await outcome(dispose, 4000); const originalOutcome = await outcome(original, 0); const notificationOutcome = await outcome(notification, 0);
    const cutoff = Date.now(); await c.server.releaseObserver(); await sleep(250);
    const trace = await traceRows(); const branch = await branchRows();
    const assertions = {
      runtimeDisposeSettled: disposeOutcome.status === "fulfilled",
      workerSignalAborted: trace.some((r) => r.event === "probe.compaction.abort") || trace.some((r) => r.event === "provider.transport_error" && r.aborted === true),
      noLateProviderArrival: c.server.requests.every((r) => r.arrivedAt <= cutoff),
      noLateLedgerWrite: !trace.some((r) => r.event === "probe.compaction.persisted" && r.at > cutoff),
      outcomesRecordedNotProcessExit: [originalOutcome.status, notificationOutcome.status].every((x) => ["fulfilled", "rejected", "pending"].includes(x)),
    };
    return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, disposeStartedAt, disposeOutcome, originalOutcome, notificationOutcome, cutoff, fullSeededBaseline: c.seeded, branch, trace, requests: c.server.requests };
  }

  // later-veto: OM is eligible to stop background-only work, then the later handler vetoes replacement.
  const original = initialSession.prompt(originalText); original.catch(() => {});
  await wait(async () => (await traceRows()).some((r) => r.event === "probe.compaction.prepared"), "later veto initial preparation");
  await c.server.releaseObserver(); await outcome(original, 10000); await initialSession.waitForIdle();
  const before = { sessionId: c.runtime.session.sessionId, file: c.runtime.session.sessionFile, leaf: c.runtime.session.sessionManager.getLeafId() };
  const veto = await outcome(operation(), 4000);
  const afterVeto = { sessionId: c.runtime.session.sessionId, file: c.runtime.session.sessionFile, leaf: c.runtime.session.sessionManager.getLeafId() };
  const current = c.runtime.session.prompt("POST_VETO_CURRENT_SCOPE"); current.catch(() => {}); const progressed = await outcome(current, 8000);
  const trace = await traceRows(); const branch = await branchRows();
  const assertions = {
    actualLaterVeto: veto.status === "fulfilled" && veto.value?.cancelled === true && trace.some((r) => r.event === "later-veto.switch"),
    sameIdentityRemains: JSON.stringify(before) === JSON.stringify(afterVeto),
    oldWorkersCannotLatePersist: !trace.some((r) => r.event === "probe.compaction.persisted" && r.at > (trace.find((r) => r.event === "later-veto.switch")?.at ?? Infinity)),
    currentScopeProgresses: progressed.status === "fulfilled",
  };
  return { name, startedAt, completedAt: Date.now(), pass: Object.values(assertions).every(Boolean), assertions, veto, before, afterVeto, progressed, fullSeededBaseline: c.seeded, branch, trace, requests: c.server.requests };
}
