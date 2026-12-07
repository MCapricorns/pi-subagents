/** Shared contracts and coordination primitives for logical sub-agent threads. */

import { utimesSync } from "node:fs";
import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BUILTIN_AGENT_NAMES, type AgentName, type SubagentsConfig, type ThinkingLevel } from "../configuration/config.ts";
import { availableModelsInScope, findModelByRef, resolveRoleModel, unavailableModelHint } from "../configuration/models.ts";
import type { AgentConfig } from "../delegation/agents.ts";
import { MAX_CONCURRENT_SUBAGENTS } from "../execution/background.ts";
import { ensureSafeSubagentsRoot, getProjectRoot, resolveSessionArtifactPath, type SingleResult } from "../execution/spawn.ts";
import type { IsolationMode, WorktreeIsolation } from "../isolation/worktree.ts";
import { formatCompletionBlock } from "../presentation/format.ts";
import { monitor } from "../presentation/monitor.ts";
import type { SubagentRuntime, SubagentThread, ThreadState } from "./runtime.ts";

const CONTROL_QUIESCE_TIMEOUT_MS = 20_000;
export const isLiveState = (s: ThreadState): boolean => s === "queued" || s === "running" || s === "interrupting";

export const isActiveThread = (thread: Pick<SubagentThread, "state" | "lifecycleOperation">): boolean =>
	thread.lifecycleOperation !== undefined || isLiveState(thread.state);
/** Active and not yet retired by a stop: the thread still owns its leases and child work. */
export const isLiveThread = (thread: Pick<SubagentThread, "state" | "lifecycleOperation" | "retired">): boolean => !thread.retired && isActiveThread(thread);

export function statusDisplayState(thread: Pick<SubagentThread, "state" | "lifecycleOperation" | "retired">): string {
	if (thread.lifecycleOperation === "stop" || thread.state === "interrupting") return "stopping";
	if (thread.retired) return "stopped";
	return thread.lifecycleOperation === "settle" ? "settling" : thread.state;
}

export function safeNotify(ui: { notify(message: string, kind: "info" | "warning" | "error"): void } | undefined, message: string, kind: "info" | "warning" | "error"): void {
	try { ui?.notify(message, kind); } catch { /* UI failures must not disrupt lifecycle transitions */ }
}

/** Live concurrency slot accounting (settling and stopped threads hold no child slot). */
export function dispatchCapacity(threads: Iterable<Pick<SubagentThread, "id" | "state" | "retired" | "lifecycleOperation">>) {
	const activeIds = new Set<number>();
	for (const t of threads) if (!t.retired && !t.lifecycleOperation && isLiveState(t.state)) activeIds.add(t.id);
	return { activeIds, available: Math.max(0, MAX_CONCURRENT_SUBAGENTS - activeIds.size) };
}

/** Resolve true when the promise settles, or false after CONTROL_QUIESCE_TIMEOUT_MS. */
export function quiesced(promise: Promise<unknown>): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise.then(() => true, () => true),
		new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), CONTROL_QUIESCE_TIMEOUT_MS); timer.unref(); }),
	]).finally(() => clearTimeout(timer));
}

/** Refresh session artifact mtime at settlement so its follow-up retention window starts now. */
export function markSessionSettled(thread: SubagentThread): void {
	if (!thread.sessionDir) return;
	try { const now = new Date(); utimesSync(resolveSessionArtifactPath(thread.sessionDir, thread.sessionId) ?? thread.sessionDir, now, now); } catch { /* ignore */ }
}

export function withWorktreeSystemPrompt(agent: AgentConfig, worktree: Pick<WorktreeIsolation, "originalRoot" | "worktreePath">): AgentConfig {
	const instructions = `You are running in a temporary detached Git worktree at ${worktree.worktreePath}, a snapshot of the original checkout ${worktree.originalRoot}. Work only inside this worktree: map every brief path under the original checkout to the same relative path here. Do not commit, push, switch branches, write to the original checkout, create another worktree, or copy/apply changes back manually. The runtime merges your tracked, deleted, and untracked changes after you finish.`;
	return { ...agent, systemPrompt: `${agent.systemPrompt.trimEnd()}\n\n${instructions}` };
}

export interface DispatchEnvironment { ctx: ExtensionContext; config: SubagentsConfig; agents: AgentConfig[]; }

export interface StartBackgroundOptions {
	resumeSession?: { sessionId: string; sessionDir: string };
	stdinText?: string;
	automaticIsolation?: boolean;
	baselineCache?: Map<string, string>;
	deliveryRoute?: "background" | "await";
	systemPromptSuffix?: string;
	extraExtensions?: readonly string[];
	extraToolNames?: readonly string[];
	env?: NodeJS.ProcessEnv;
	modelOverride?: string; thinkingOverride?: ThinkingLevel;
	skipDuplicateCheck?: boolean; suppressParentDelivery?: boolean;
	label?: string; onSettled?: (result: SingleResult) => void;
}

export type StartBackgroundInternal = (agentName: string, task: string, cwd: string | undefined, isolation?: IsolationMode, options?: StartBackgroundOptions) => Promise<SingleResult>;

export function resolveDispatchModelRoute(
	agent: AgentConfig, config: SubagentsConfig, ctx: ExtensionContext, override?: { model?: string; thinking?: ThinkingLevel },
): { agent: AgentConfig; error?: string; thinkingLevel: ThinkingLevel } {
	if (!(BUILTIN_AGENT_NAMES as readonly string[]).includes(agent.name)) throw new Error(`Unknown subagent role: ${agent.name}`);
	const role = agent.name as AgentName;
	const unavailable = (ref: string) =>
		`${agent.name} model ${ref} is unavailable in this session. Dispatch paused; ${unavailableModelHint(ref, ctx)} No main-model ${agent.name} was started.`;
	const modelOverride = override?.model?.trim();
	if (modelOverride) {
		const found = findModelByRef(availableModelsInScope(ctx), modelOverride);
		const preferred = override?.thinking ?? config[role].thinking;
		if (!found) return { agent: { ...agent, model: modelOverride }, thinkingLevel: preferred, error: unavailable(modelOverride) };
		return { agent: { ...agent, model: `${found.provider}/${found.id}` }, thinkingLevel: clampThinkingLevel(found, preferred) as ThinkingLevel };
	}
	const resolved = resolveRoleModel(config, role, ctx);
	const thinkingLevel = !resolved.unavailableSelectedRef && override?.thinking
		? (resolved.model ? (clampThinkingLevel(resolved.model, override.thinking) as ThinkingLevel) : override.thinking)
		: resolved.thinkingLevel;
	return { agent: { ...agent, model: resolved.ref }, thinkingLevel, ...(resolved.unavailableSelectedRef ? { error: unavailable(resolved.unavailableSelectedRef) } : {}) };
}

/** Format a completion block using the project's results root and retain any artifact on the runtime. */
export function formatRuntimeCompletionBlock(runtime: Pick<SubagentRuntime, "configPath" | "retainResultFile" | "resultFiles">, result: SingleResult, fallbackCwd: string): string {
	const resultCwd = result.projectCwd ?? fallbackCwd;
	let resultRoot: string | undefined;
	try { ensureSafeSubagentsRoot(runtime.configPath); resultRoot = join(getProjectRoot(runtime.configPath, resultCwd), "results"); } catch { /* fall back to inline truncation */ }
	return formatCompletionBlock(result, {
		resultRoot, onArtifact: runtime.retainResultFile, keepResultFile: (path) => runtime.resultFiles.has(path),
		label: result.runId !== undefined ? monitor.findRun(result.runId)?.label : undefined, cwd: resultCwd,
	});
}
