import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/config.js")>();
	return { ...actual, loadConfig: vi.fn() };
});

import { DEFAULTS, loadConfig } from "../src/config.js";
import { registerStatusBarCommand } from "../src/commands/status-bar.js";
import { Runtime } from "../src/runtime.js";
import { observation, observationsRecordedEntry, textCustomMessage, type TestEntry } from "./fixtures/session.js";

function setup(entries: TestEntry[] = [], showStatusBar?: boolean) {
	vi.mocked(loadConfig).mockReset().mockReturnValue({
		...DEFAULTS, passive: true, ...(showStatusBar === undefined ? {} : { showStatusBar }),
	});
	let handler: ((args: unknown, ctx: any) => Promise<void>) | undefined;
	const events = new Map<string, Array<(event: unknown, ctx: any) => void>>();
	const pi = {
		registerCommand: vi.fn((name: string, command: { handler: typeof handler }) => {
			expect(name).toBe("om:status-bar");
			handler = command.handler;
		}),
		on: vi.fn((name: string, callback: (event: unknown, ctx: any) => void) => {
			events.set(name, [...(events.get(name) ?? []), callback]);
		}),
	};
	const runtime = new Runtime();
	const setWidget = vi.fn();
	const notify = vi.fn();
	const ctx = {
		cwd: "/tmp/project",
		hasUI: true,
		ui: { setWidget, notify },
		sessionManager: { getBranch: vi.fn(() => entries), getSessionId: () => "s", getSessionFile: () => "f" },
	};
	registerStatusBarCommand(pi as any, runtime);
	if (!handler) throw new Error("status-bar handler not registered");
	return { runtime, ctx, setWidget, notify, handler, emit: (name: string) => events.get(name)?.forEach((fn) => fn({}, ctx)) };
}

describe("/om:status-bar", () => {
	it.each([undefined, false, true])("starts with showStatusBar=%s before reading the branch", (showStatusBar) => {
		const { runtime, ctx, setWidget, emit } = setup([], showStatusBar);
		emit("session_start");
		expect(runtime.statusBarVisible).toBe(showStatusBar === true);
		expect(loadConfig).toHaveBeenCalledWith(ctx.cwd);
		if (showStatusBar === true) {
			expect(setWidget).toHaveBeenLastCalledWith("om", expect.any(Array), { placement: "belowEditor" });
			expect(ctx.sessionManager.getBranch).toHaveBeenCalledTimes(1);
		} else {
			expect(setWidget).toHaveBeenLastCalledWith("om", undefined);
			runtime.onMemoryStateChange?.();
			emit("turn_end");
			expect(ctx.sessionManager.getBranch).not.toHaveBeenCalled();
		}
	});

	it.each([false, true])("toggles from showStatusBar=%s without changing settings or memory work", async (showStatusBar) => {
		const entries = [textCustomMessage("raw-1", "pending")];
		const { runtime, ctx, setWidget, handler, emit } = setup(entries, showStatusBar);
		emit("session_start");
		const owner = Symbol("observer");
		const controller = new AbortController();
		runtime.memory.observer.owner = owner;
		runtime.memory.observer.controller = controller;
		const configBefore = JSON.stringify(runtime.config);

		await handler([], ctx);
		expect(runtime.statusBarVisible).toBe(!showStatusBar);
		if (showStatusBar) expect(setWidget).toHaveBeenLastCalledWith("om", undefined);
		else expect(setWidget).toHaveBeenLastCalledWith("om", expect.any(Array), { placement: "belowEditor" });
		expect(runtime.memory.observer.owner).toBe(owner);
		expect(controller.signal.aborted).toBe(false);
		expect(JSON.stringify(runtime.config)).toBe(configBefore);
		expect(entries).toHaveLength(1);

		await handler([], ctx);
		expect(runtime.statusBarVisible).toBe(showStatusBar);
		if (showStatusBar) expect(setWidget).toHaveBeenLastCalledWith("om", expect.arrayContaining([expect.stringContaining("Observer: 1 source")]), { placement: "belowEditor" });
		else expect(setWidget).toHaveBeenLastCalledWith("om", undefined);
		emit("session_tree");
		expect(runtime.statusBarVisible).toBe(showStatusBar);
		expect(loadConfig).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(runtime.config)).toBe(configBefore);
	});

	it.each([false, true])("loads showStatusBar=%s before a toggle without a lifecycle event", async (showStatusBar) => {
		const { runtime, ctx, handler, emit } = setup([], showStatusBar);
		await handler("", ctx);
		expect(runtime.statusBarVisible).toBe(!showStatusBar);
		emit("session_start");
		expect(runtime.statusBarVisible).toBe(!showStatusBar);
		expect(runtime.config.showStatusBar).toBe(showStatusBar);
		expect(loadConfig).toHaveBeenCalledTimes(1);
	});

	it("refreshes from lifecycle and state callbacks without replacing functional progress", () => {
		const entries = [
			textCustomMessage("raw-1", "covered"),
			observationsRecordedEntry("obs-entry", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-1" }),
		];
		const { runtime, setWidget, emit } = setup(entries, true);
		const progress = vi.fn();
		runtime.onMemoryProgress = progress;

		emit("session_start");
		runtime.onMemoryStateChange?.();

		expect(setWidget).toHaveBeenCalledTimes(2);
		expect(runtime.onMemoryProgress).toBe(progress);
		expect(progress).not.toHaveBeenCalled();
	});

	it("captures completed tree replacement and clears stale UI context on shutdown", () => {
		const { runtime, setWidget, emit } = setup([], true);
		emit("session_tree");
		expect(setWidget).toHaveBeenCalledTimes(1);
		emit("session_shutdown");
		expect(setWidget).toHaveBeenLastCalledWith("om", undefined);
		const calls = setWidget.mock.calls.length;
		runtime.onMemoryStateChange?.();
		emit("turn_end");
		emit("session_compact");
		expect(setWidget).toHaveBeenCalledTimes(calls);
		expect(runtime.statusBarVisible).toBe(true);
		emit("session_start");
		expect(setWidget).toHaveBeenCalledTimes(calls + 1);
	});

	it("reports no-UI toggles to stderr without touching visibility or work", async () => {
		const { runtime, ctx, handler } = setup();
		ctx.hasUI = false;
		ctx.ui = undefined as any;
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const before = runtime.statusBarVisible;
		await handler([], ctx);
		expect(runtime.statusBarVisible).toBe(before);
		expect(error).toHaveBeenCalledWith(expect.stringContaining("requires an interactive UI"));
		error.mockRestore();
	});

	it("bounds renderer failures away from worker state", async () => {
		const { runtime, ctx, handler } = setup([], true);
		ctx.ui.setWidget = vi.fn(() => { throw new Error("renderer failed"); });
		await expect(handler([], ctx)).resolves.toBeUndefined();
		expect(runtime.statusBarVisible).toBe(false);
	});

	it("rejects arguments without toggling", async () => {
		const { runtime, ctx, notify, handler } = setup();
		await handler(["off"], ctx);
		expect(runtime.statusBarVisible).toBe(false);
		expect(loadConfig).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith("Usage: /om:status-bar", "info");
	});
});
