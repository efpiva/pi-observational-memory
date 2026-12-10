import { describe, expect, it, vi } from "vitest";

import { registerConsolidationTrigger } from "../src/hooks/consolidation-trigger.js";
import { Runtime } from "../src/runtime.js";
import { textCustomMessage } from "./fixtures/session.js";

function setup() {
	const handlers = new Map<string, (event: any, ctx: any) => void>();
	const entries = [textCustomMessage("source-1", "new source")];
	const pi = {
		on: vi.fn((name: string, handler: (event: any, ctx: any) => void) => handlers.set(name, handler)),
		appendEntry: vi.fn(),
	};
	const runtime = new Runtime();
	runtime.configLoaded = true;
	runtime.config = { ...runtime.config, passive: false, observeAfterTokens: 999_999, reflectAfterTokens: 999_999 };
	const ctx = {
		cwd: "/tmp/project", hasUI: false, ui: { notify: vi.fn() }, model: {}, modelRegistry: {}, isIdle: () => true,
		compact: vi.fn(),
		sessionManager: {
			getBranch: () => entries,
			getSessionId: () => "session-1",
			getSessionFile: () => "/tmp/session-1.jsonl",
		},
	};
	registerConsolidationTrigger(pi as any, runtime);
	return { handlers, pi, runtime, ctx };
}

describe("continuous-memory lifecycle trigger", () => {
	it("registers only documented lifecycle events and maps them to one coordinator owner", async () => {
		const { handlers, runtime, ctx } = setup();
		expect([...handlers.keys()].sort()).toEqual([
			"agent_settled", "agent_start", "session_before_fork", "session_before_switch", "session_before_tree", "session_shutdown", "session_start", "session_tree", "turn_end",
		]);
		handlers.get("session_start")!({ reason: "startup" }, ctx);
		await Promise.resolve();
		expect(runtime.memory.stopped).toBe(false);
		expect(runtime.memory.sessionId).toBe("session-1");
		expect(runtime.memory.flushRequested).toBe(true);
	});

	it("ignores a late agent_settled callback with Pi's stale context", () => {
		const { handlers, pi, runtime } = setup();
		const compact = vi.fn();
		const notify = vi.fn();
		const staleCtx = {
			get cwd(): never {
				throw new Error("This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().");
			},
			compact,
			ui: { notify },
		};

		expect(() => handlers.get("agent_settled")!({ type: "agent_settled" }, staleCtx)).not.toThrow();
		expect(runtime.memory.flushRequested).toBe(false);
		expect(compact).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it("uses activity wakes for foreground events and settled flushes", async () => {
		const { handlers, runtime, ctx } = setup();
		handlers.get("agent_start")!({}, ctx);
		await Promise.resolve();
		expect(runtime.memory.flushRequested).toBe(false);
		handlers.get("agent_settled")!({}, ctx);
		await Promise.resolve();
		expect(runtime.memory.flushRequested).toBe(true);
	});

	it("stops both lanes before switch, fork, shutdown, and tree replacement", () => {
		for (const name of ["session_before_switch", "session_before_fork", "session_before_tree", "session_shutdown"]) {
			const { handlers, runtime, ctx } = setup();
			handlers.get("session_start")!({}, ctx);
			handlers.get(name)!({}, ctx);
			expect(runtime.memory.stopped, name).toBe(true);
			expect(runtime.memory.ctx, name).toBeUndefined();
		}
	});

	it("session_tree replaces old work and immediately starts and flushes the current branch", async () => {
		const { handlers, runtime, ctx } = setup();
		handlers.get("session_start")!({}, ctx);
		const generation = runtime.memory.generation;
		handlers.get("session_tree")!({}, ctx);
		await Promise.resolve();
		expect(runtime.memory.generation).toBeGreaterThan(generation);
		expect(runtime.memory.stopped).toBe(false);
		expect(runtime.memory.flushRequested).toBe(true);
	});
});
