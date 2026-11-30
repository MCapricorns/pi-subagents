/** Keep changing model assignments outside the stable orchestration contract. */

import { BUILTIN_AGENT_NAMES, type SubagentsConfig } from "../configuration/config.ts";
import {
	availableModelsInScope, currentModelRef, resolveRoleModel, type ModelContext,
} from "../configuration/models.ts";

export const ORCHESTRATION_SECTION = "subagent_orchestration";

export function buildOrchestrationSection(config: SubagentsConfig, ctx: ModelContext): string {
	const mainRef = currentModelRef(ctx);
	const models = availableModelsInScope(ctx);
	return [
		`Main model: ${mainRef ?? "Pi default"}`,
		...BUILTIN_AGENT_NAMES.map((role) => {
			const settings = config[role];
			const resolved = resolveRoleModel(config, role, ctx, models);
			if (resolved.unavailableSelectedRef) return `${role}: dispatch blocked while ${resolved.unavailableSelectedRef} is unavailable.`;
			return `${role}: ${resolved.ref ?? "Pi default"}${settings.model ? "" : " (follows main)"} · thinking ${resolved.thinkingLevel}`;
		}),
	].join("\n");
}
