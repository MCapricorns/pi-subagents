/** `/subagents-doctor` read-only environment, config, model-scope, Git worktree, and storage diagnostics. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { detectCodemodeState, type CodemodeDetectionSource } from "../agents/guard.ts";
import { dispatchCapacity, MAX_CONCURRENT_SUBAGENTS } from "../agents/roles.ts";
import type { SubagentRuntime } from "../agents/runtime.ts";
import {
	availableModelsInScope, BUILTIN_AGENT_NAMES, currentModelRef, loadConfig, resolveRoleModel,
	resolveVerifierModel, unavailableModelHint, type SubagentsConfig,
} from "../core/config.ts";
import { monitor, plural, summarizeRoleSpend } from "../core/monitor.ts";
import { formatBytes, getRecoveryManifestPath, measureStorageUsage, readRecoveryRecords } from "../storage/cleanup.ts";
import { errorMessage, getSubagentsRoot, probeTrustedStorageRoot } from "../storage/fs.ts";
import { isWorktreeAvailable, runCommand } from "../storage/git.ts";
import type { SwarmController } from "../swarm/controller.ts";

interface DoctorReport { text: string; level: "info" | "warning" | "error" }

export async function runDoctor(
	pi: CodemodeDetectionSource,
	ctx: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry" | "scopedModels">,
	runtime: Pick<SubagentRuntime, "configPath" | "threads">,
	swarm?: Pick<SwarmController, "isActive">,
): Promise<DoctorReport> {
	const lines: string[] = ["pi-subagents doctor"];
	let hasError = false, hasWarning = false;

	// 1. Settings & role model routing
	let config: SubagentsConfig | undefined;
	try {
		config = await loadConfig(runtime.configPath);
		lines.push(`✓ Config: ${runtime.configPath} (v2)`);
	} catch (error) {
		hasError = true;
		lines.push(`✗ Config: ${errorMessage(error)}`);
	}
	if (config) {
		const models = availableModelsInScope(ctx), mainRef = currentModelRef(ctx) ?? "Pi default";
		lines.push(`  Main model: ${mainRef}${ctx.scopedModels.length ? ` (${plural(models.length, "model")} in /scoped-models)` : ` (${plural(models.length, "available model")})`}`);
		for (const role of BUILTIN_AGENT_NAMES) {
			const r = resolveRoleModel(config, role, ctx, models);
			if (r.unavailableSelectedRef) {
				hasWarning = true;
				lines.push(`⚠ ${role}: ${r.unavailableSelectedRef} [unavailable] — ${unavailableModelHint(r.unavailableSelectedRef, ctx)}`);
			} else lines.push(`✓ ${role}: ${r.ref ?? "Pi default"}${config[role].model ? "" : " (follows main)"} · thinking ${r.thinkingLevel}`);
		}
		const v = resolveVerifierModel(config, ctx, models);
		if (v.unavailableSelectedRef) {
			hasWarning = true;
			lines.push(`⚠ verifier (Swarm): ${v.unavailableSelectedRef} [unavailable${v.unavailableReason === "worker" ? ", follows worker" : ""}] — ${unavailableModelHint(v.unavailableSelectedRef, ctx)}`);
		} else {
			const src = v.modelSource === "worker" ? " (follows worker)" : v.modelSource === "main" ? " (follows main)" : "";
			lines.push(`✓ verifier (Swarm): ${v.ref ?? "Pi default"}${src} · thinking ${v.thinkingLevel}${v.thinkingSource === "strongest" ? " (strongest)" : ""}`);
		}
	}

	// 2. Git & worktree isolation readiness
	const gitVer = await runCommand("git", ["--version"], { cwd: ctx.cwd, timeoutMs: 5_000 })
		.then((r) => (r.code === 0 ? r.stdout.toString("utf8").trim() : undefined), () => undefined);
	if (!gitVer) {
		hasWarning = true;
		lines.push("⚠ Git: not found in PATH — workers will fall back to shared checkout edits");
	} else {
		const wtOk = await isWorktreeAvailable(ctx.cwd);
		if (wtOk) lines.push(`✓ Git worktree: ready (${gitVer})`);
		else {
			hasWarning = true;
			lines.push(`⚠ Git worktree: unavailable for ${ctx.cwd} (not a Git repo or no committed HEAD; workers auto-fallback to shared)`);
		}
	}

	// 3. Storage trust, disk usage, and recovery manifest
	const root = getSubagentsRoot(runtime.configPath);
	try {
		const exists = probeTrustedStorageRoot(root);
		const usage = measureStorageUsage(runtime.configPath);
		lines.push(`✓ Storage: ${root} (${exists || usage.totalBytes > 0 ? `${formatBytes(usage.totalBytes)} in ${plural(usage.projects.length, "project")}` : "clean, not created yet"})`);
		try {
			const recs = await readRecoveryRecords(runtime.configPath);
			if (recs.length) {
				hasWarning = true;
				lines.push(`⚠ Recovery: ${plural(recs.length, "retained worktree artifact")} in ${getRecoveryManifestPath(runtime.configPath)}`);
			} else lines.push("✓ Recovery: clean (no retained worktree failures)");
		} catch (error) {
			hasError = true;
			lines.push(`✗ Recovery: ${errorMessage(error)}`);
		}
	} catch (error) {
		hasError = true;
		lines.push(`✗ Storage: ${errorMessage(error)}`);
	}

	// 4. Runtime mode, slots & session spend
	const cm = detectCodemodeState(pi), { available } = dispatchCapacity(runtime.threads.values());
	lines.push(`✓ Runtime: codemode=${cm.mode}${cm.scriptToolName ? ` (${cm.scriptToolName})` : ""} · slots ${available}/${MAX_CONCURRENT_SUBAGENTS} free${swarm?.isActive() ? " · Swarm active" : ""}`);
	const spend = summarizeRoleSpend([...runtime.threads.values()].map((t) => {
		const live = monitor.findRun(t.id);
		return { role: t.agentName, model: live?.model ?? t.lastResult?.model, usage: live?.usage ?? t.lastResult?.usage };
	}));
	if (spend.compact) lines.push(`  Session spend: ${spend.compact}`);

	return { text: lines.join("\n"), level: hasError ? "error" : hasWarning ? "warning" : "info" };
}
