/** Session-start recovery, worker availability, and progress-surface installation. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BUILTIN_AGENT_NAMES, errorMessage, loadConfig } from "../configuration/config.ts";
import { availableModelsInScope, findModelByRef, unavailableModelHint } from "../configuration/models.ts";
import { ensureDefaultConfig } from "../configuration/setup.ts";
import { announceRecoveryRecords } from "../isolation/recovery.ts";
import type { SubagentRuntime } from "../lifecycle/runtime.ts";
import { announceVersionOnce } from "./update-notice.ts";
import { installActiveRunsWidget } from "./widget.ts";

/** Preserve the worker choice during outages instead of spending main-model quota. */
async function checkWorkerModel(
	ctx: Pick<ExtensionContext, "ui" | "modelRegistry"> & Partial<Pick<ExtensionContext, "model" | "scopedModels">>,
	runtime: SubagentRuntime,
): Promise<void> {
	let config;
	try {
		config = await loadConfig(runtime.configPath);
	} catch (error) {
		ctx.ui.notify(
			`pi-subagents: ${errorMessage(error)} Dispatch is paused until fixed.`,
			"warning",
		);
		return;
	}
	try {
		const modelContext = {
			model: ctx.model,
			modelRegistry: ctx.modelRegistry,
			scopedModels: ctx.scopedModels ?? [],
		};
		const models = availableModelsInScope(modelContext);
		for (const role of BUILTIN_AGENT_NAMES) {
			const ref = config[role].model;
			if (!ref || findModelByRef(models, ref)) continue;
			ctx.ui.notify(
				`pi-subagents: ${role} model ${ref} is unavailable. Its setting is preserved and dispatch is paused for this role — ${unavailableModelHint(ref, modelContext)}`,
				"warning",
			);
		}
	} catch {
		/* availability notices are non-fatal */
	}
}

export function registerAnnouncements(
	pi: ExtensionAPI,
	runtime: SubagentRuntime,
	options: { waitForStartup?: () => Promise<void> } = {},
): void {
	pi.on("session_start", async (_event, ctx) => {
		const checkModels = ensureDefaultConfig(ctx, runtime.configPath).then(() => checkWorkerModel(ctx, runtime));
		// The startup sweep prunes expired recovery records first; wait for it so a
		// notice never points at artifacts this session is about to reclaim, while
		// running model checks in parallel.
		const notifyRecovery = (options.waitForStartup?.() ?? Promise.resolve()).then(() =>
			announceRecoveryRecords(runtime.configPath, ctx).catch((error) => {
				// Recovery readers must fail closed for cleanup, but a failed notice
				// must not prevent the rest of the session UI from being installed.
				ctx.ui.notify(`pi-subagents: recovery inspection failed; continuing startup: ${errorMessage(error)}`, "warning");
			}),
		);
		await Promise.all([checkModels, notifyRecovery, announceVersionOnce(ctx, runtime.configPath)]);
		installActiveRunsWidget(ctx);
	});

	// Compaction failures are otherwise silent in long orchestration sessions
	// where subagent results accumulate; aborted (user-cancelled) compactions
	// are deliberate and not worth a notice.
	pi.on("session_compact_failed", async (event, ctx) => {
		if (event.aborted && !event.errorMessage) return;
		const detail = event.errorMessage ? `: ${event.errorMessage}` : "";
		if (event.willRetry) {
			ctx.ui.notify(`pi-subagents: session compaction failed${detail} — retrying automatically.`, "warning");
			return;
		}
		ctx.ui.notify(
			`pi-subagents: session compaction failed${detail}. Long threads may hit context limits soon; run /compact to retry or trim old results.`,
			"error",
		);
	});
}
