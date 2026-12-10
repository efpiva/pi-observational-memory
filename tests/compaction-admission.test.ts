import { describe, expect, it, vi } from "vitest";

import { registerControlCommands } from "../src/commands/control.js";
import { captureCompactionTarget } from "../src/compaction-proof.js";
import { registerCompactionAdmission } from "../src/hooks/compaction-admission.js";
import { Runtime } from "../src/runtime.js";
import { buildCompactionProjection, renderSummary } from "../src/session-ledger/index.js";
import { compactionEntry, observation, observationsRecordedEntry, textCustomMessage } from "./fixtures/session.js";

function setup(initialIdle: boolean) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const commands = new Map<string, (args: unknown, ctx: any) => Promise<void>>();
	const pi = {
		on: vi.fn((name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler])),
		registerCommand: vi.fn((name: string, command: { handler: (args: unknown, ctx: any) => Promise<void> }) => commands.set(name, command.handler)),
	};
	const runtime = new Runtime();
	const entries = [textCustomMessage("raw", "raw"), textCustomMessage("kept", "kept")];
	runtime.compactionPolicy.start({ generation: 0, sessionId: "s", sessionFile: "/tmp/s" });
	const activeIdentity = { generation: runtime.compactionPolicy.generation, sessionId: "s", sessionFile: "/tmp/s" };
	runtime.compactionPolicy.captureRequired(activeIdentity, entries, "kept", 10);
	let idle = initialIdle;
	const active = new AbortController();
	const ctx = {
		hasUI: false,
		ui: { notify: vi.fn() },
		isIdle: () => idle,
		hasPendingMessages: () => false,
		get signal() { return idle ? undefined : active.signal; },
		compact: vi.fn(),
		sessionManager: { getSessionId: () => "s", getSessionFile: () => "/tmp/s", getBranch: () => entries },
	};
	registerCompactionAdmission(pi as any, runtime);
	registerControlCommands(pi as any, runtime);
	return { handlers, commands, runtime, ctx, entries, active, setIdle: (value: boolean) => { idle = value; } };
}

async function expectPending(promise: Promise<unknown>): Promise<void> {
	let settled = false;
	void promise.finally(() => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 0));
	await Promise.resolve();
	expect(settled).toBe(false);
}

function publish(runtime: Runtime, entries: any[], handlers: Map<string, Array<(event: any, ctx: any) => any>>, ctx: any): void {
	const recorded = observationsRecordedEntry("obs", {
		observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw"] })],
		coversUpToId: "raw",
	});
	entries.push(recorded);
	const activeIdentity = { generation: runtime.compactionPolicy.generation, sessionId: "s", sessionFile: "/tmp/s" };
	const target = captureCompactionTarget(activeIdentity, entries, "kept", 10)!;
	const projection = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
	const result = {
		summary: renderSummary(projection.reflections, projection.observations),
		firstKeptEntryId: "kept", tokensBefore: 10, details: projection.details,
	};
	runtime.compactionPolicy.recordOffer({ target, result, failed: false });
	entries.push(compactionEntry("saved", { firstKeptEntryId: "kept", details: projection.details, summary: result.summary }, { tokensBefore: 10, fromHook: true }));
	handlers.get("session_compact")![0]({}, ctx);
}

describe("retained native admission", () => {
	it("holds the original while a notification is active and ignores its abort", async () => {
		const { handlers, commands, runtime, ctx, active, setIdle } = setup(false);
		const event = { prompt: "original", images: [{ data: "original" }], systemPrompt: "unchanged" };
		const pending = handlers.get("before_agent_start")![0](event, ctx);
		await expectPending(pending);
		expect(ctx.compact).not.toHaveBeenCalled();
		active.abort();
		handlers.get("agent_settled")![0]({}, ctx);
		await expectPending(pending);
		setIdle(true);
		await commands.get("om:disable")!(undefined, ctx);
		handlers.get("agent_settled")![0]({}, ctx);
		await expect(pending).resolves.toBeUndefined();
		expect(event).toEqual({ prompt: "original", images: [{ data: "original" }], systemPrompt: "unchanged" });
	});

	it("retains the original when saved publication precedes its busy admission", async () => {
		const { handlers, runtime, ctx, entries, active, setIdle } = setup(false);
		publish(runtime, entries, handlers, ctx);
		const images = [{ data: "same-reference" }];
		const event = { prompt: "original", images };
		const pending = handlers.get("before_agent_start")![0](event, ctx);
		await expectPending(pending);
		expect(ctx.compact).not.toHaveBeenCalled();
		active.abort();
		await expectPending(pending);
		setIdle(true);
		handlers.get("agent_settled")![0]({}, ctx);
		let completions = 0;
		await pending.then(() => { completions++; });
		handlers.get("agent_settled")![0]({}, ctx);
		await Promise.resolve();
		expect(completions).toBe(1);
		expect(event.images).toBe(images);
	});

	it("retains saved-before-admission ordering through explicit disable", async () => {
		const { handlers, commands, runtime, ctx, entries, setIdle } = setup(false);
		publish(runtime, entries, handlers, ctx);
		const images = [{ data: "disabled" }];
		const event = { prompt: "original", images };
		const pending = handlers.get("before_agent_start")![0](event, ctx);
		await commands.get("om:disable")!(undefined, ctx);
		await expectPending(pending);
		setIdle(true);
		handlers.get("agent_settled")![0]({}, ctx);
		await expect(pending).resolves.toBeUndefined();
		expect(event.images).toBe(images);
		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("admits an idle original from sufficient saved A while unknown B remains", async () => {
		const { handlers, runtime, ctx, entries } = setup(true);
		publish(runtime, entries, handlers, ctx);
		const activeIdentity = { generation: runtime.compactionPolicy.generation, sessionId: "s", sessionFile: "/tmp/s" };
		const targetB = captureCompactionTarget(activeIdentity, entries, "kept", 20)!;
		const projection = buildCompactionProjection(entries, "kept", { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
		runtime.compactionPolicy.recordOffer({
			target: targetB,
			result: { summary: renderSummary(projection.reflections, projection.observations), firstKeptEntryId: "kept", tokensBefore: 20, details: projection.details },
			failed: false,
		});
		const event = { prompt: "original", images: [{ data: "preserved" }] };
		await expect(handlers.get("before_agent_start")![0](event, ctx)).resolves.toBeUndefined();
		expect(runtime.compactionPolicy.hasUnpublishedOffers()).toBe(true);
		expect(runtime.compactionPolicy.publication?.entryId).toBe("saved");
		expect(ctx.compact).not.toHaveBeenCalled();
		expect(event).toEqual({ prompt: "original", images: [{ data: "preserved" }] });
	});

	it("passes an ordinary idle no-obligation prompt unchanged and releases its hold at native start", async () => {
		const { handlers, runtime, ctx, entries } = setup(true);
		publish(runtime, entries, handlers, ctx);
		const images = [{ data: "ordinary" }];
		const event = { prompt: "ordinary", images };
		await expect(handlers.get("before_agent_start")![0](event, ctx)).resolves.toBeUndefined();
		expect(runtime.compactionPolicy.snapshot().heldWork).toBe(1);
		handlers.get("agent_start")![0]({}, ctx);
		expect(runtime.compactionPolicy.snapshot().heldWork).toBe(0);
		expect(event.images).toBe(images);
		expect(ctx.compact).not.toHaveBeenCalled();
	});

	it("serializes two retained originals through native start and settlement", async () => {
		const { handlers, commands, ctx, setIdle } = setup(false);
		const firstImages = [{ data: "first" }];
		const secondImages = [{ data: "second" }];
		const firstEvent = { prompt: "first", images: firstImages };
		const secondEvent = { prompt: "second", images: secondImages };
		const first = handlers.get("before_agent_start")![0](firstEvent, ctx);
		const second = handlers.get("before_agent_start")![0](secondEvent, ctx);
		await commands.get("om:disable")!(undefined, ctx);
		setIdle(true);
		handlers.get("agent_settled")![0]({}, ctx);
		await expect(first).resolves.toBeUndefined();
		await expectPending(second);
		handlers.get("agent_start")![0]({}, ctx);
		setIdle(false);
		handlers.get("agent_settled")![0]({}, ctx);
		setIdle(true);
		handlers.get("agent_settled")![0]({}, ctx);
		await expect(second).resolves.toBeUndefined();
		expect(firstEvent.images).toBe(firstImages);
		expect(secondEvent.images).toBe(secondImages);
		expect(firstEvent.prompt).toBe("first");
		expect(secondEvent.prompt).toBe("second");
	});

	it("holds paused context and returns the exact transformed messages on disable", async () => {
		const { handlers, runtime, ctx } = setup(false);
		runtime.compactionPolicy.pause("required cut failed");
		const messages = [{ role: "user", content: "transformed" }, { role: "toolResult", content: "kept" }];
		const pending = handlers.get("context")![0]({ messages }, ctx);
		await Promise.resolve();
		expect(runtime.compactionPolicy.snapshot().heldWork).toBeGreaterThan(1);
		runtime.compactionPolicy.disable();
		await expect(pending).resolves.toEqual({ messages });
	});

	it("passes ordinary catch-up immediately and captured abort releases a paused context", async () => {
		const { handlers, runtime, ctx } = setup(false); const messages: unknown[] = [];
		runtime.compactionPolicy.markCatchingUp();
		await expect(handlers.get("context")![0]({ messages }, ctx)).resolves.toBeUndefined();
		runtime.compactionPolicy.pause("required cut failed");
		const controller = new AbortController(); const abortCtx = { ...ctx, signal: controller.signal, abort: vi.fn() };
		const pending = handlers.get("context")![0]({ messages }, abortCtx); await Promise.resolve(); controller.abort();
		await expect(pending).resolves.toEqual({ messages }); expect(abortCtx.abort).not.toHaveBeenCalled();
	});

	it("does not release an un-aborted old context after generation retirement", async () => {
		const { handlers, runtime, ctx } = setup(false); runtime.compactionPolicy.pause("required cut failed");
		const controller = new AbortController(); const oldCtx = { ...ctx, signal: controller.signal }; const messages: unknown[] = [];
		const pending = handlers.get("context")![0]({ messages }, oldCtx); await Promise.resolve(); runtime.compactionPolicy.stop();
		const state = await Promise.race([pending.then(() => "released"), Promise.resolve("pending")]); expect(state).toBe("pending");
		controller.abort(); await expect(pending).resolves.toEqual({ messages });
	});

	it("allows lifecycle replacement after disabled idle obligations drain", async () => {
		const { handlers, commands, ctx } = setup(true);
		for (const name of ["session_before_switch", "session_before_fork", "session_before_tree"]) {
			expect(handlers.get(name)![0]({}, ctx)).toEqual({ cancel: true });
		}
		await commands.get("om:disable")!(undefined, ctx);
		expect(handlers.get("session_before_switch")![0]({}, ctx)).toBeUndefined();
		await commands.get("om:enable")!(undefined, ctx);
		expect(handlers.get("session_before_switch")![0]({}, ctx)).toBeUndefined();
	});

	it("keeps safety debt paused across retry and clears it only after explicit disabled drain", async () => {
		const { handlers, commands, runtime, ctx } = setup(true);
		runtime.compactionPolicy.acquireSafetyDebt("unknown debt");
		await commands.get("om:retry")!(undefined, ctx);
		expect(runtime.compactionPolicy.snapshot()).toMatchObject({ mode: "paused", reason: "unknown debt" });
		await commands.get("om:disable")!(undefined, ctx);
		expect(runtime.compactionPolicy.snapshot()).toMatchObject({ mode: "disabled", heldWork: 0 });
		await commands.get("om:enable")!(undefined, ctx);
		expect(runtime.compactionPolicy.snapshot().mode).toBe("enabled");
		expect(handlers.get("session_before_tree")![0]({}, ctx)).toBeUndefined();
	});

	it("wakes a retained original only after its native recovery host settles", async () => {
		const { handlers, runtime, ctx, entries, setIdle } = setup(true);
		const images = [{ data: "native-order" }];
		const event = { prompt: "original", images };
		const pending = handlers.get("before_agent_start")![0](event, ctx);
		await expectPending(pending);
		expect(ctx.compact).toHaveBeenCalledTimes(1);

		const recoveryCallbacks = ctx.compact.mock.calls[0][0];
		setIdle(false);
		publish(runtime, entries, handlers, ctx);
		await expectPending(pending);
		expect(ctx.compact).toHaveBeenCalledTimes(1);

		setIdle(true);
		recoveryCallbacks.onComplete();
		await expect(pending).resolves.toBeUndefined();
		expect(event).toEqual({ prompt: "original", images });
		expect(ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("does not let a stale settlement completion clear or wake a replacement generation", async () => {
		const { handlers, runtime, ctx, entries, setIdle } = setup(true);
		const oldPending = handlers.get("before_agent_start")![0]({ prompt: "old" }, ctx);
		await expectPending(oldPending);
		const oldCallbacks = ctx.compact.mock.calls[0][0];
		setIdle(false);
		publish(runtime, entries, handlers, ctx);

		runtime.compactionPolicy.start({ generation: 0, sessionId: "s", sessionFile: "/tmp/s" });
		const replacementIdentity = { generation: runtime.compactionPolicy.generation, sessionId: "s", sessionFile: "/tmp/s" };
		const replacement = runtime.compactionPolicy.reserveRecovery(replacementIdentity)!;
		const heldBefore = runtime.compactionPolicy.snapshot().heldWork;
		oldCallbacks.onComplete();
		expect(runtime.compactionPolicy.snapshot().heldWork).toBe(heldBefore);
		expect(runtime.compactionPolicy.ownsRecovery(replacement, replacementIdentity)).toBe(true);
	});

	it("retains the disabled settlement wake until native host completion", async () => {
		const { handlers, commands, runtime, ctx, entries, setIdle } = setup(true);
		const images = [{ data: "disable-settlement" }];
		const event = { prompt: "original", images };
		let completions = 0;
		const pending = handlers.get("before_agent_start")![0](event, ctx).then((result) => {
			completions++;
			return result;
		});
		await expectPending(pending);
		const recoveryCallbacks = ctx.compact.mock.calls[0][0];
		setIdle(false);
		publish(runtime, entries, handlers, ctx);

		await commands.get("om:disable")!(undefined, ctx);
		expect(runtime.compactionPolicy.snapshot()).toMatchObject({ mode: "disabled" });
		await expectPending(pending);
		expect(handlers.get("session_before_switch")![0]({}, ctx)).toEqual({ cancel: true });
		expect(ctx.compact).toHaveBeenCalledTimes(1);

		setIdle(true);
		recoveryCallbacks.onComplete();
		await expect(pending).resolves.toBeUndefined();
		expect(completions).toBe(1);
		expect(event).toEqual({ prompt: "original", images });
		expect(ctx.compact).toHaveBeenCalledTimes(1);
		expect(handlers.get("session_before_switch")![0]({}, ctx)).toEqual({ cancel: true });
		handlers.get("agent_start")![0]({}, ctx);
		expect(runtime.compactionPolicy.snapshot().heldWork).toBe(0);
		expect(handlers.get("session_before_switch")![0]({}, ctx)).toBeUndefined();
	});

	it("releases a disabled post-publication settlement on native error", async () => {
		const failed = setup(true);
		const failedPending = failed.handlers.get("before_agent_start")![0]({ prompt: "failed" }, failed.ctx);
		await expectPending(failedPending);
		const failedCallbacks = failed.ctx.compact.mock.calls[0][0];
		failed.setIdle(false);
		publish(failed.runtime, failed.entries, failed.handlers, failed.ctx);
		failed.runtime.compactionPolicy.disable();
		await expectPending(failedPending);
		failed.setIdle(true);
		failedCallbacks.onError(new Error("host settlement failed"));
		await expect(failedPending).resolves.toBeUndefined();
		expect(failed.runtime.compactionPolicy.snapshot().reason).toBeUndefined();
		expect(failed.ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("single-flights recovery compaction for two idle retained originals", async () => {
		const { handlers, runtime, ctx, entries } = setup(true);
		const first = handlers.get("before_agent_start")![0]({ prompt: "first" }, ctx);
		const second = handlers.get("before_agent_start")![0]({ prompt: "second" }, ctx);
		await expectPending(first);
		await expectPending(second);
		expect(ctx.compact).toHaveBeenCalledTimes(1);
		publish(runtime, entries, handlers, ctx);
		await expect(first).resolves.toBeUndefined();
		handlers.get("agent_start")![0]({}, ctx);
		await expect(second).resolves.toBeUndefined();
	});
});
