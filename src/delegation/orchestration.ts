/** Keep changing model assignments outside the stable orchestration contract. */

import { BUILTIN_AGENT_NAMES, type SubagentsConfig } from "../configuration/config.ts";
import { availableModelsInScope, currentModelRef, resolveRoleModel, resolveVerifierModel, type ModelContext } from "../configuration/models.ts";

export const ORCHESTRATION_SECTION = "subagent_orchestration";

export function buildOrchestrationSection(config: SubagentsConfig, ctx: ModelContext): string {
	const models = availableModelsInScope(ctx);
	const v = resolveVerifierModel(config, ctx, models);
	const vLine = v.unavailableSelectedRef
		? `verifier: dispatch blocked while ${v.unavailableSelectedRef} is unavailable${v.unavailableReason === "worker" ? " (follows worker)" : ""}.`
		: `verifier: ${v.ref ?? "Pi default"}${v.modelSource === "worker" ? " (follows worker)" : v.modelSource === "main" ? " (follows main)" : ""} · thinking ${v.thinkingLevel}${v.thinkingSource === "strongest" ? " (strongest)" : ""}`;
	return [
		`Main model: ${currentModelRef(ctx) ?? "Pi default"}`,
		...BUILTIN_AGENT_NAMES.map((role) => {
			const r = resolveRoleModel(config, role, ctx, models);
			return r.unavailableSelectedRef
				? `${role}: dispatch blocked while ${r.unavailableSelectedRef} is unavailable.`
				: `${role}: ${r.ref ?? "Pi default"}${config[role].model ? "" : " (follows main)"} · thinking ${r.thinkingLevel}`;
		}),
		vLine,
	].join("\n");
}
