import { vi } from "vitest";

import { Runtime } from "../../src/runtime.js";
import { stopMemoryCoordinator, wakeMemoryCoordinator } from "../../src/coordinator.js";
import type { Entry } from "../../src/session-ledger/index.js";

export type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };
export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
	return { promise, resolve, reject };
}

export function source(id: string, text = "x".repeat(80)): Entry {
	return { id, type: "message", message: { role: "user", content: [{ type: "text", text }] } };
}

export function createCoordinatorHarness(initial: Entry[] = []) {
	let entries = [...initial];
	let sessionId = "session-a";
	let sessionFile = "/tmp/session-a.jsonl";
	const runtime = new Runtime();
	runtime.config = { ...runtime.config, observeAfterTokens: 1, reflectAfterTokens: 1, observationsPoolTargetTokens: 1 };
	runtime.configLoaded = true;
	const stateChanges = vi.fn();
	const progress = vi.fn();
	runtime.onMemoryStateChange = stateChanges;
	runtime.onMemoryProgress = progress;
	const appendEntry = vi.fn((customType: string, data: unknown) => {
		const id = `appended-${entries.length + 1}`;
		entries = [...entries, { type: "custom", id, customType, data }];
		return id;
	});
	const pi = { appendEntry } as any;
	const ctx: any = {
		cwd: "/tmp/coordinator",
		hasUI: false,
		ui: { notify: vi.fn() },
		model: { provider: "test", id: "test" },
		modelRegistry: {},
		isIdle: () => true,
		compact: vi.fn(),
		sessionManager: {
			getBranch: () => entries,
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
		},
	};
	const flushMicrotasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
	return {
		pi, runtime, ctx, appendEntry, stateChanges, progress,
		start: () => wakeMemoryCoordinator(pi, runtime, ctx, "startup"),
		activity: () => wakeMemoryCoordinator(pi, runtime, ctx, "activity"),
		settled: () => wakeMemoryCoordinator(pi, runtime, ctx, "settled"),
		stop: () => stopMemoryCoordinator(runtime, "test stop"),
		appendSource: (entry: Entry) => { entries = [...entries, entry]; },
		switchSession: (id: string) => { sessionId = id; sessionFile = `/tmp/${id}.jsonl`; entries = []; },
		entries: () => entries,
		flushMicrotasks,
	};
}
