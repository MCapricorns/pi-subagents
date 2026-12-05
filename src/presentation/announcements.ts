/** Session-start recovery, worker availability, and progress-surface installation. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BUILTIN_AGENT_NAMES, VERIFIER_FOLLOW_MAIN, errorMessage, loadConfig } from "../configuration/config.ts";
import { availableModelsInScope, findModelByRef, unavailableModelHint } from "../configuration/models.ts";
import { ensureDefaultConfig } from "../configuration/setup.ts";
import { announceRecoveryRecords } from "../isolation/recovery.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { announceVersionOnce } from "./update-notice.ts";
import { installActiveRunsWidget } from "./widget.ts";

async function checkWorkerModel(ctx: ExtensionContext, configPath: string): Promise<void> {
	let config;
	try { config = await loadConfig(configPath); } catch (error) {
		ctx.ui.notify(`pi-subagents: ${errorMessage(error)} Dispatch is paused until fixed.`, "warning");
		return;
	}
	try {
		const modelCtx = { model: ctx.model, modelRegistry: ctx.modelRegistry, scopedModels: ctx.scopedModels ?? [] };
		const models = availableModelsInScope(modelCtx), verifier = config.verifier?.model;
		for (const [role, ref, scope] of [
			...BUILTIN_AGENT_NAMES.map((r) => [r, config[r].model, "this role"] as const),
			["verifier", verifier === VERIFIER_FOLLOW_MAIN ? undefined : verifier, "Swarm verifier"] as const,
		]) {
			if (ref && !findModelByRef(models, ref)) {
				ctx.ui.notify(`pi-subagents: ${role} model ${ref} is unavailable. Its setting is preserved and dispatch is paused for ${scope} — ${unavailableModelHint(ref, modelCtx)}`, "warning");
			}
		}
	} catch { /* availability notices are non-fatal */ }
}

export function registerAnnouncements(pi: ExtensionAPI, runtime: SubagentRuntime, options: { waitForStartup?: () => Promise<void> } = {}): void {
	pi.on("session_start", async (_event, ctx) => {
		const checkModels = ensureDefaultConfig(ctx, runtime.configPath).then(() => checkWorkerModel(ctx, runtime.configPath));
		const notifyRecovery = (options.waitForStartup?.() ?? Promise.resolve()).then(() =>
			announceRecoveryRecords(runtime.configPath, ctx).catch((e) =>
				ctx.ui.notify(`pi-subagents: recovery inspection failed; continuing startup: ${errorMessage(e)}`, "warning")));
		await Promise.all([checkModels, notifyRecovery, announceVersionOnce(ctx, runtime.configPath)]);
		installActiveRunsWidget(ctx);
	});
	pi.on("session_compact_failed", async (event, ctx) => {
		if (event.aborted && !event.errorMessage) return;
		const detail = event.errorMessage ? `: ${event.errorMessage}` : "";
		const msg = event.willRetry ? `pi-subagents: session compaction failed${detail} — retrying automatically.`
			: `pi-subagents: session compaction failed${detail}. Long threads may hit context limits soon; run /compact to retry or trim old results.`;
		ctx.ui.notify(msg, event.willRetry ? "warning" : "error");
	});
}
