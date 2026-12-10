import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerStatusBarCommand } from "./commands/status-bar.js";
import { registerControlCommands } from "./commands/control.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerViewCommand } from "./commands/view.js";
import { registerCompactionHook } from "./hooks/compaction-hook.js";
import { registerCompactionAdmission } from "./hooks/compaction-admission.js";
import { registerCompactionTrigger } from "./hooks/compaction-trigger.js";
import { registerConsolidationTrigger } from "./hooks/consolidation-trigger.js";
import { Runtime } from "./runtime.js";
import { registerRecallTool } from "./tools/recall-observation.js";

export default function observationalMemory(pi: ExtensionAPI) {
	const runtime = new Runtime();

	registerCompactionAdmission(pi, runtime);
	registerConsolidationTrigger(pi, runtime);
	registerCompactionTrigger(pi, runtime);
	registerCompactionHook(pi, runtime);

	registerControlCommands(pi, runtime);
	registerStatusCommand(pi, runtime);
	registerStatusBarCommand(pi, runtime);
	registerViewCommand(pi, runtime);
	registerRecallTool(pi);
}
