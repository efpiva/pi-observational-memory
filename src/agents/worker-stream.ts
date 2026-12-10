import type { AssistantMessage, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as compatStreamSimple } from "@earendil-works/pi-ai/compat";
import type { UsageAttempt } from "../usage-log.js";

export type WorkerStreamSimple = (
	model: Model<any>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/**
 * Records a selected worker stream's final response before exposing it to the
 * caller. The proxy remains the sole consumer of the underlying stream.
 */
export function withWorkerUsage(selected: WorkerStreamSimple, usage?: UsageAttempt): WorkerStreamSimple {
	if (!usage) return selected;
	return (model, context, options) => {
		let complete: (message: AssistantMessage) => void = () => {};
		try {
			complete = usage.beginRequest(model, options);
		} catch {
			// Custom recorders must not prevent the provider request.
		}

		const inner = selected(model, context, options);
		let recordedResult: Promise<AssistantMessage> | undefined;
		const observedResult = () => recordedResult ??= Promise.resolve()
			.then(() => inner.result())
			.then((message) => {
				try {
					complete(message);
				} catch {
					// Recorder failures cannot alter the provider result.
				}
				return message;
			});
		const iterator = async function* () {
			for await (const event of inner) {
				if (event.type === "done" || event.type === "error") await observedResult();
				yield event;
			}
		};

		return new Proxy(inner, {
			get(target, property) {
				if (property === "result") return observedResult;
				if (property === Symbol.asyncIterator) return iterator;
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as AssistantMessageEventStream;
	};
}

/**
 * Duck-typed subset of Pi's extension ModelRegistry.
 *
 * `streamSimple` is the host-composed path (Pi #8964). Until that lands on the
 * facade, `getRegisteredProviderConfig` exposes each `registerProvider`
 * `streamSimple` handler by provider id. Use only the model's exact provider
 * and require matching API metadata as a consistency check.
 */
export type StreamableModelRegistry = {
	streamSimple?: WorkerStreamSimple;
	getRegisteredProviderConfig?: (providerId: string) => {
		api?: string;
		streamSimple?: WorkerStreamSimple;
	} | undefined;
};

/**
 * Resolve the stream function background workers must pass to `agentLoop`.
 *
 * Direct `@earendil-works/pi-ai/compat` `streamSimple` only knows built-in API
 * ids. Custom providers (`cursor-sdk`, `cliproxyapi-*`, commandcode, …) live on
 * Pi's composed runtime. Using compat after a successful foreground turn is
 * what crashes Pi with `No API provider registered for api: …` (#30).
 */
export function resolveWorkerStreamSimple(
	model: Model<any>,
	modelRegistry?: StreamableModelRegistry | null,
	override?: WorkerStreamSimple,
): WorkerStreamSimple {
	if (override) return override;

	const registryStream = modelRegistry?.streamSimple;
	if (typeof registryStream === "function") {
		return (nextModel, context, options) => registryStream(nextModel, context, options);
	}

	try {
		const config = modelRegistry?.getRegisteredProviderConfig?.(model.provider);
		const composed = config?.streamSimple;
		if (config?.api === model.api && typeof composed === "function") {
			return composed;
		}
	} catch {
		// Incomplete host/test doubles still use the built-in compat dispatcher.
	}

	return compatStreamSimple;
}
