/** Background sub-agent dispatch core, thread lifecycle, settlement, and worktree finalization. */
import { randomUUID } from "node:crypto";
import { utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acquireDirectoryOccupancyLock, comparablePath, ensureSafeSubagentsRoot, errorMessage, getProjectRoot, resolveSessionArtifactPath } from "../storage/fs.ts";
import { createWorktreeIsolation, WorktreeUnavailableError, type IsolationMode, type WorktreeFinalization, type WorktreeIsolation } from "../storage/git.ts";
import { persistRecoveryRecords, recoveryRecordFromFinalization, runAutomaticCleanup } from "../storage/cleanup.ts";
import { DEFAULT_IDLE_TIMEOUT_SEC, loadConfig, resolveDispatchModelRoute, type SubagentsConfig, type ThinkingLevel } from "../core/config.ts";
import { dispatchFailedResult, failedStartResult, formatTaskSummary, formatToolActivity, getResultError, isFailedResult, isModelLevelFailure, monitor, queuedResult, type SingleResult, type SubagentDetails } from "../core/monitor.ts";
import { duplicatePhaseConflict, resolveAgentTools, type AgentConfig, type ThreadState } from "./roles.ts";
import { CHILD_MESSAGING_TOOL_NAME } from "./child-messaging.ts";
import { RunControl, runWorker, type ChildBridgeReply, type ChildBridgeRequest, type SubagentLiveEvent } from "./runner.ts";
import { clearThreadLease, findUnresolvedWriteOwner, findWriteScopeOwners, recordChildToolStart, waitForWriteOwners, writeOwnersToWait, type WriteOwner } from "./guard.ts";
import { formatRuntimeCompletionBlock, parseExactRunId, safeNotify, type SubagentRuntime, type SubagentThread } from "./runtime.ts";

interface DispatchEnvironment { ctx: ExtensionContext; config: SubagentsConfig; agents: AgentConfig[] }
export interface StartBackgroundOptions {
	resumeSession?: { sessionId: string; sessionDir: string }; stdinText?: string; automaticIsolation?: boolean;
	baselineCache?: Map<string, string>; deliveryRoute?: "background" | "await"; systemPromptSuffix?: string;
	extraExtensions?: readonly string[]; extraToolNames?: readonly string[]; env?: NodeJS.ProcessEnv;
	modelOverride?: string; thinkingOverride?: ThinkingLevel; allowMainModelOverride?: boolean; skipDuplicateCheck?: boolean; suppressParentDelivery?: boolean;
	/** Start immediately outside the plain-run dispatch slots (Swarm members have no member or concurrency cap). */
	unslotted?: boolean; label?: string; onSettled?: (result: SingleResult) => void;
}
export type StartBackgroundInternal = (agentName: string, task: string, cwd: string | undefined, isolation?: IsolationMode, options?: StartBackgroundOptions) => Promise<SingleResult>;
export interface DispatchCore {
	setEnvironment(environment: DispatchEnvironment): void; startBackground: StartBackgroundInternal;
	finishRun: (runId: number, status: "done" | "failed", opts?: { silent?: boolean }) => void;
	scheduleCleanup: () => void; trackCleanup: (task: Promise<void>) => void;
	makeDetails: (mode: "single" | "parallel") => (results: SingleResult[]) => SubagentDetails;
}

const CHILD_MESSAGING_EXTENSION_PATH = fileURLToPath(new URL("./child-messaging.ts", import.meta.url));
const notifyDetail = (msg: string | undefined, fallback: string) => formatTaskSummary(msg?.trim() || fallback, 300, false);
const formatWriteWait = (owners: readonly WriteOwner[]) => owners.map((o) => `#${o.id} (${o.path})`).join(", ");

/** Refresh session artifact mtime at settlement so its follow-up retention window starts now. */
export function markSessionSettled(thread: SubagentThread): void {
	if (thread.sessionDir) try { const now = new Date(); utimesSync(resolveSessionArtifactPath(thread.sessionDir, thread.sessionId) ?? thread.sessionDir, now, now); } catch {}
}
const withWorktreeSystemPrompt = (agent: AgentConfig, wt: Pick<WorktreeIsolation, "originalRoot" | "worktreePath">): AgentConfig => ({
	...agent,
	systemPrompt: `${agent.systemPrompt.trimEnd()}\n\nYou are running in a temporary detached Git worktree at ${wt.worktreePath}, a snapshot of the original checkout ${wt.originalRoot}. Work only inside this worktree: map every brief path under the original checkout to the same relative path here. Do not commit, push, switch branches, write to the original checkout, create another worktree, or copy/apply changes back manually. The runtime merges your tracked, deleted, and untracked changes after you finish.`,
});

interface BackgroundDispatcherOptions {
	runtime: SubagentRuntime; getEnvironment: () => DispatchEnvironment;
	finishRun: (runId: number, status: "done" | "failed", opts?: { silent?: boolean }) => void;
	makeLiveHandler: (runId: number) => (event: SubagentLiveEvent) => void;
}

export function createBackgroundDispatcher({ runtime, getEnvironment, finishRun, makeLiveHandler }: BackgroundDispatcherOptions): StartBackgroundInternal {
	return async (agentName, task, cwd, isolation: IsolationMode = "shared", startOptions: StartBackgroundOptions = {}): Promise<SingleResult> => {
		if (!runtime.sessionActive) return failedStartResult(agentName, task, "Parent session shut down before this subagent run could start.");
		const { ctx: runCtx, config: runConfig, agents } = getEnvironment(), agent = agents.find((c) => c.name === agentName);
		if (!agent) return failedStartResult(agentName, task, `Unknown agent: "${agentName}".`);
		const originalCwd = resolve(cwd ?? runCtx.cwd);
		if (isolation === "worktree" && agent.name === "researcher") return { ...failedStartResult(agentName, task, `Agent "${agentName}" is read-only; worktree isolation is available only to write-capable agents such as worker.`), isolation };
		if (!startOptions.skipDuplicateCheck) { const dup = duplicatePhaseConflict(runtime.threads.values(), task, originalCwd); if (dup) return failedStartResult(agentName, task, dup); }
		const writeOwners = findWriteScopeOwners(runtime, agent.name, task, originalCwd);
		try { ensureSafeSubagentsRoot(runtime.configPath); } catch (error) { return failedStartResult(agentName, task, errorMessage(error)); }

		const projectRoot = getProjectRoot(runtime.configPath, originalCwd), sessionsRoot = join(projectRoot, "sessions");
		let worktree: WorktreeIsolation | undefined, executionCwd = originalCwd;
		const routeOverride = startOptions.modelOverride || startOptions.thinkingOverride ? { model: startOptions.modelOverride, thinking: startOptions.thinkingOverride, ...(startOptions.allowMainModelOverride ? { allowMainModel: true } : {}) } : undefined;
		const route = resolveDispatchModelRoute(agent, runConfig, runCtx, routeOverride);
		if (route.error) return failedStartResult(agentName, task, route.error);
		const thinkingLevel = route.thinkingLevel;
		const runId = monitor.addRun(agent.name, task, route.agent.model, thinkingLevel, isolation, { ...(startOptions.label ? { label: startOptions.label } : {}), cwd: originalCwd });
		runtime.claimRunDelivery(runId, startOptions.deliveryRoute ?? "background");
		const isCurrent = () => runtime.threads.get(runId) === thread;
		const pending: SingleResult = { ...queuedResult(route.agent, task, thinkingLevel), runId, projectCwd: originalCwd, isolation, ...(isolation === "worktree" ? { integrationStatus: "pending" as const } : {}) };

		let thread!: SubagentThread;
		const control = new RunControl(task, (phase) => {
			if (!isCurrent() || phase === "settled") return;
			const state: ThreadState = phase === "starting" ? "queued" : phase === "interrupting" || phase === "stopped" ? phase : "running";
			thread.state = state; if (state !== "stopped") monitor.setStatus(runId, state);
		});
		const plainMessaging = !startOptions.suppressParentDelivery;
		thread = {
			id: runId, durableId: randomUUID(), agentName: agent.name, task, cwd: originalCwd, executionCwd, thinkingLevel, isolation,
			// Remember whether the isolation mode was auto-assigned so a subagent_message follow-up can still fall back to shared.
			automaticIsolation: startOptions.automaticIsolation === true, ...(plainMessaging ? { messagingEnabled: true } : {}), ...(startOptions.unslotted ? { unslotted: true } : {}),
			state: "queued", control, generationCompletion: Promise.resolve(), lifecycleVersion: 0, elapsedMs: 0,
			...(startOptions.resumeSession ?? {}), finalizeIsolation: async () => undefined,
		};
		runtime.threads.set(runId, thread);
		const setWaiting = (owners: readonly WriteOwner[]) => { thread.waitingFor = formatWriteWait(owners); monitor.setActivity(runId, `waiting for ${thread.waitingFor}`); };
		const initialOwners = writeOwnersToWait(runtime, writeOwners, isolation === "worktree");
		if (initialOwners.length) setWaiting(initialOwners);
		runtime.registerRunLock(runId, acquireDirectoryOccupancyLock(sessionsRoot, `.active-${process.pid}-run-${runId}.lock`));
		if (thread.sessionDir) runtime.retainSession({ sessionDir: thread.sessionDir, sessionId: thread.sessionId });

		const installLifecycle = () => {
			const genWt = thread.worktree; let genFin: Promise<WorktreeFinalization> | undefined;
			thread.finalizeIsolation = async (result) => {
				if (thread.isolation !== "worktree" || !genWt || thread.worktree !== genWt) return undefined;
				if (!genFin) {
					monitor.setIsolation(runId, "worktree", "finalizing");
					genFin = genWt.finalize().then(async (fin) => {
						monitor.setIsolation(runId, "worktree", fin.status, fin.integrated);
						if (fin.status === "retained") {
							const paths = [fin.worktreePath, fin.patchPath].filter(Boolean).join(" · ");
							safeNotify(runCtx.ui, `✗ ${thread.agentName} worktree ${fin.integrated ? "cleanup" : "integration"} failed${paths ? ` · retained ${paths}` : ""}: ${notifyDetail(fin.error, "unknown Git integration error")}`, "error");
							await persistRecoveryRecords(runtime.configPath, [recoveryRecordFromFinalization(runId, fin, thread.durableId, Date.now(), genWt.originalRoot)])
								.catch((e) => safeNotify(runCtx.ui, `pi-subagents: could not record the retained worktree for startup recovery (${errorMessage(e)}); keep or apply it yourself${paths ? `: ${paths}` : ""}.`, "warning"));
						}
						return fin;
					});
				}
				const fin = await genFin;
				if (result) {
					Object.assign(result, { runId, isolation: "worktree" as const, integrationStatus: fin.status, integrationApplied: fin.integrated, integrationError: fin.error, integrationWorktreePath: fin.worktreePath, integrationPatchPath: fin.patchPath });
					if (fin.status === "retained") {
						const retained = [fin.worktreePath && `worktree ${fin.worktreePath}`, fin.patchPath && `patch ${fin.patchPath}`].filter(Boolean).join(", ");
						const msg = `${fin.integrated ? "Worktree changes were applied, but cleanup failed" : "Worktree integration failed"}${retained ? `; retained ${retained}` : ""}: ${fin.error ?? (fin.integrated ? "unknown Git cleanup error" : "unknown Git integration error")}`;
						Object.assign(result, { exitCode: 1, stopReason: "error", errorMessage: result.errorMessage ? `${result.errorMessage}\n${msg}` : msg, stderr: result.stderr ? `${result.stderr.trimEnd()}\n${msg}` : msg });
					}
				}
				return fin;
			};
		};
		if (isolation === "shared") installLifecycle();

		const onLive = makeLiveHandler(runId);
		const settleTerminalResult = async (result: SingleResult, crashed: boolean): Promise<void> => {
			const v = ++thread.lifecycleVersion; thread.lifecycleOperation = "settle";
			const owns = () => runtime.threads.get(runId) === thread && thread.lifecycleVersion === v && thread.lifecycleOperation === "settle" && !thread.retired;
			let settledForCallback: SingleResult | undefined;
			try {
				await thread.finalizeIsolation(result);
				if (!owns()) return;
				const failed = crashed || isFailedResult(result);
				thread.state = failed ? "failed" : "completed";
				if (failed) { if (isolation === "worktree" && !worktree) monitor.setIsolation(runId, "shared"); const cause = getResultError(result); if (cause) monitor.setActivity(runId, cause); }
				monitor.setStatus(runId, failed ? "failed" : "done");
				thread.elapsedMs = monitor.getElapsedMs(runId) ?? thread.elapsedMs;
				if (!runtime.sessionActive || !owns()) return;
				markSessionSettled(thread);
				const modelLevel = !crashed && failed && isModelLevelFailure(result), dispatchFailed = crashed || result.dispatchFailed === true;
				thread.queueController = undefined;
				finishRun(runId, failed ? "failed" : "done", modelLevel || dispatchFailed || startOptions.suppressParentDelivery ? { silent: true } : undefined);
				runtime.registerRunResult(runId, result);
				runtime.emitEvent("pi-subagents:run_settled", { runId, agent: result.agent, status: failed ? "failed" : "completed", model: result.model, thinking: result.thinking, isolation: result.isolation, integrationStatus: result.integrationStatus, elapsedMs: thread.elapsedMs, usage: { ...result.usage } });
				if (startOptions.suppressParentDelivery) runtime.releaseRunDelivery(runId);
				else {
					if (modelLevel) safeNotify(runCtx.ui, `✗ #${runId} ${result.agent} stopped: its model failed (${notifyDetail(result.errorMessage, "model unavailable or broken")})`, "error");
					else if (dispatchFailed) safeNotify(runCtx.ui, `✗ #${runId} ${result.agent} ${result.activityObserved ? "crashed" : "could not start"}: ${notifyDetail(result.errorMessage, "dispatch crashed")}`, "error");
					runtime.publishRunCompletion(runId, () => ({ runId, agent: result.agent, block: formatRuntimeCompletionBlock(runtime, result, originalCwd), resultFile: result.resultFile, usage: result.usage, model: result.model }), failed);
				}
				settledForCallback = result;
			} finally { if (owns()) { thread.lifecycleOperation = undefined; clearThreadLease(runtime, runId); runtime.releaseRunLock(runId); } }
			if (settledForCallback && startOptions.onSettled) try { startOptions.onSettled(settledForCallback); } catch {}
		};

		let enqueueReturned = false, waitedForOwners = initialOwners.length > 0;
		const awaitWriteOwners = async (sig: AbortSignal, ownWt: boolean, explicit?: readonly WriteOwner[]): Promise<boolean> => {
			let owners = explicit;
			if (!owners) {
				const merged = new Map(writeOwners.map((o) => [o.id, o]));
				for (const o of findWriteScopeOwners(runtime, agent.name, task, originalCwd, runId)) if (!merged.has(o.id)) merged.set(o.id, o);
				owners = writeOwnersToWait(runtime, [...merged.values()], ownWt);
				if (!owners.length) { thread.waitingFor = undefined; return isCurrent() && !sig.aborted; }
				waitedForOwners = true; setWaiting(owners);
			}
			try {
				await waitForWriteOwners(runtime, owners.map((o) => o.id), sig);
				if (sig.aborted || !isCurrent()) return false;
				const unresolved = findUnresolvedWriteOwner(runtime, owners);
				if (unresolved) throw new Error(unresolved);
				return true;
			} finally { thread.waitingFor = undefined; if (!sig.aborted && isCurrent()) monitor.setActivity(runId, ""); }
		};

		const runGeneration = async (sig: AbortSignal, releaseSlot: () => void): Promise<void> => {
			const startedImmediately = !enqueueReturned && !waitedForOwners; let enteredSettlement = false;
			try {
				if (!isCurrent()) return;
				if (monitor.findRun(runId)?.activity?.startsWith("waiting for a free slot")) monitor.setActivity(runId, "");
				if (!(await awaitWriteOwners(sig, isolation === "worktree"))) return;
				if (isolation === "worktree" && !worktree) {
					let prepared: WorktreeIsolation | undefined;
					try { prepared = await createWorktreeIsolation(originalCwd, { tempBaseDir: join(projectRoot, "worktrees"), baselineCache: startedImmediately && !waitedForOwners ? startOptions.baselineCache : undefined }); }
					catch (error) {
						if (!startOptions.automaticIsolation || !(error instanceof WorktreeUnavailableError)) throw error;
						if (!isCurrent() || sig.aborted) return;
						isolation = thread.isolation = pending.isolation = "shared"; delete pending.integrationStatus;
						pending.isolationNote = `edits your files directly (no Git worktree: ${error.reason})`; monitor.setIsolation(runId, "shared");
						const cwdKey = comparablePath(originalCwd);
						if (!runtime.notifiedSharedFallbackDirs.has(cwdKey)) { runtime.notifiedSharedFallbackDirs.add(cwdKey); safeNotify(runCtx.ui, `#${runId}: ${pending.isolationNote}`, "info"); }
						installLifecycle(); if (!(await awaitWriteOwners(sig, false))) return;
					}
					if (prepared) {
						if (!isCurrent() || sig.aborted) { await prepared.discard().catch(() => undefined); return; }
						worktree = thread.worktree = prepared; executionCwd = thread.executionCwd = prepared.cwd;
						monitor.setIsolation(runId, "worktree", "pending"); installLifecycle();
					}
				}
				let result: SingleResult;
				try {
					const activeRoute = resolveDispatchModelRoute(agent, await loadConfig(runtime.configPath), runCtx, routeOverride);
					if (activeRoute.error) throw new Error(activeRoute.error);
					thread.thinkingLevel = activeRoute.thinkingLevel; monitor.setModel(runId, activeRoute.agent.model); monitor.setThinking(runId, activeRoute.thinkingLevel);
					let launchAgent = worktree ? withWorktreeSystemPrompt(activeRoute.agent, worktree) : activeRoute.agent;
					if (startOptions.systemPromptSuffix?.trim()) launchAgent = { ...launchAgent, systemPrompt: `${launchAgent.systemPrompt.trimEnd()}\n\n${startOptions.systemPromptSuffix.trim()}` };
					if (plainMessaging) {
						launchAgent = { ...launchAgent, systemPrompt: `${launchAgent.systemPrompt.trimEnd()}\n\nCommunication: You are run #${runId}. Call \`subagent_message({ to: "main", message })\` to ask main for direction or report mid-run blockers, \`subagent_message({ to: "peers" })\` to list live sibling runs, or \`subagent_message({ to: "#<id>", message })\` to message a live sibling directly (never inside a script tool).` };
					}
					const extraExtensions = [...new Set([...(startOptions.extraExtensions ?? []), ...(plainMessaging ? [CHILD_MESSAGING_EXTENSION_PATH] : [])])];
					const extraToolNames = [...new Set([...(startOptions.extraToolNames ?? []), ...(plainMessaging ? [CHILD_MESSAGING_TOOL_NAME] : [])])];
					const onChildBridgeRequest = plainMessaging ? async (request: ChildBridgeRequest): Promise<ChildBridgeReply> => {
						const rawTo = request.to.trim(), lower = rawTo.toLowerCase(), msg = request.message?.trim() ?? "";
						if (lower === "peers") {
							const peers = [...runtime.threads.values()]
								.filter((t) => t.id !== runId && t.messagingEnabled && !t.retired && !t.lifecycleOperation && (t.state === "queued" || t.state === "running"))
								.sort((a, b) => a.id - b.id)
								.map((t) => ({ id: t.id, agent: t.agentName, state: t.state, isolation: t.isolation, task: formatTaskSummary(t.task, 80, false) }));
							const text = peers.length ? peers.map((p) => `#${p.id} ${p.agent} (${p.state}, ${p.isolation}): ${p.task}`).join("\n") : "No other live sibling subagent runs.";
							return { ok: true, text, details: { peers } };
						}
						if (lower === "main") {
							if (!msg) return { ok: false, text: 'Message text is required when messaging "main".' };
							if (!runtime.sessionActive || runtime.suppressCompletions || thread.retired || thread.lifecycleOperation === "stop") return { ok: false, text: "Parent session is not accepting child messages right now." };
							runtime.sendChildMessage(
								`Message from subagent #${runId} (${agent.name}):\n${msg}\n\nReply with subagent_message({ id: ${runId}, message: "..." }) if direction or correction is needed.`,
								{ fromRunId: runId, fromAgent: agent.name },
							);
							return { ok: true, text: "Delivered to main." };
						}
						const targetId = parseExactRunId(rawTo);
						if (targetId !== undefined) {
							if (!msg) return { ok: false, text: "Message text is required when messaging a sibling run." };
							if (targetId === runId) return { ok: false, text: `Cannot send a message to yourself (#${runId}).` };
							const peer = runtime.threads.get(targetId);
							if (!peer || !peer.messagingEnabled || peer.retired || peer.lifecycleOperation || (peer.state !== "running" && peer.state !== "queued")) {
								return { ok: false, text: `Sibling run #${targetId} is not a live messageable sibling.` };
							}
							const worktreeNote = thread.isolation === "worktree" ? "\nNote: Sender is running in an isolated Git worktree; its uncommitted edits are not in the shared checkout yet." : "";
							const steerText = `Message from sibling subagent #${runId} (${agent.name}):\n${msg}${worktreeNote}\nReply directly with subagent_message({ to: "#${runId}", message: "..." }) if needed.`;
							try {
								const receipt = await peer.control.steer(steerText);
								peer.lastSteering = { ...receipt, message: formatTaskSummary(steerText, 160, false) };
								return { ok: true, text: `Delivered to #${peer.id} (${peer.agentName}) · ${receipt.disposition}.`, details: { targetId: peer.id, disposition: receipt.disposition } };
							} catch (error) { return { ok: false, text: `Could not deliver to #${peer.id}: ${errorMessage(error)}` }; }
						}
						return { ok: false, text: 'Invalid target. Use "main", "peers", or "#<id>" for a live sibling run.' };
					} : undefined;
					result = await runWorker({
						defaultCwd: executionCwd, agent: launchAgent, resolveAgentBeforeLaunch: (c) => resolveAgentTools(c, runtime.getActiveTools(), runtime.getToolInfos()),
						toolInfos: runtime.getToolInfos(), agentName, task, stdinText: startOptions.stdinText, cwd: executionCwd, thinkingLevel: activeRoute.thinkingLevel,
						signal: sig, onLive, control, idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_SEC * 1_000, sessionRoot: sessionsRoot, scratchRoot: join(projectRoot, "tmp"),
						...(startOptions.resumeSession ?? {}), ...(extraExtensions.length ? { extraExtensions } : {}),
						...(extraToolNames.length ? { extraToolNames } : {}), ...(startOptions.env ? { env: { ...process.env, ...startOptions.env } } : {}),
						...(onChildBridgeRequest ? { onChildBridgeRequest } : {}),
					});
				} catch (error) {
					const msg = errorMessage(error);
					result = { ...pending, task: control.getObjective(), exitCode: 1, stderr: msg, stopReason: sig.aborted ? "aborted" : "error", errorMessage: msg, dispatchFailed: true };
				} finally { releaseSlot(); }
				if (!isCurrent()) return;
				Object.assign(result, { runId, projectCwd: originalCwd, isolation, ...(pending.isolationNote ? { isolationNote: pending.isolationNote } : {}) });
				Object.assign(thread, { task: result.task, sessionId: result.sessionId, sessionDir: result.sessionDir, lastResult: result });
				runtime.retainSession(result); monitor.setModel(runId, result.model); monitor.setThinking(runId, result.thinking);
				if (thread.lifecycleOperation === "stop" || thread.state === "stopped" || sig.aborted || !runtime.sessionActive) return;
				enteredSettlement = true; await settleTerminalResult(result, false);
			} finally { if (!enteredSettlement && thread.lifecycleOperation !== "stop") runtime.releaseRunLock(runId); }
		};

		const queueController = runtime.backgroundQueue.enqueue(
			runGeneration,
			async (error) => {
				if (!isCurrent() || thread.lifecycleOperation === "stop") return;
				// Defensive: a settlement that itself threw (e.g. completion delivery) still keeps the richer lastResult below.
				const crashed: SingleResult = thread.lastResult
					? { ...thread.lastResult, runId, projectCwd: originalCwd, isolation, exitCode: 1, stopReason: "error", errorMessage: errorMessage(error), dispatchFailed: true }
					: { ...dispatchFailedResult(route.agent, control.getObjective(), error, thinkingLevel), runId, projectCwd: originalCwd, isolation };
				thread.lastResult = crashed; runtime.retainSession(crashed);
				try { await settleTerminalResult(crashed, true); } catch {}
			},
			{ ...(initialOwners.length ? { waitBeforeSlot: (sig) => awaitWriteOwners(sig, isolation === "worktree", initialOwners).then(() => undefined) } : {}), ...(startOptions.unslotted ? { unslotted: true } : {}), onSlotWait: (n) => { if (isCurrent() && !thread.retired) monitor.setActivity(runId, `waiting for a free slot (${n} running)`); } },
		);
		enqueueReturned = true; thread.queueController = queueController; thread.generationCompletion = runtime.backgroundQueue.waitForTask(queueController);
		runtime.emitEvent("pi-subagents:run_started", { runId, agent: agent.name, cwd: originalCwd, isolation, model: route.agent.model, thinking: thinkingLevel });
		return pending;
	};
}

export function createDispatchCore(runtime: SubagentRuntime): DispatchCore {
	let environment: DispatchEnvironment | undefined, cleanupPending: Promise<void> = Promise.resolve(), cleanupQueued = false;
	runtime.shutdownHooks.push(() => cleanupPending);
	const trackCleanup = (task: Promise<void>) => { cleanupPending = Promise.allSettled([cleanupPending, task]).then(() => undefined); };
	const scheduleCleanup = () => { if (!runtime.sessionActive || cleanupQueued) return; cleanupQueued = true; cleanupPending = cleanupPending.then(() => { cleanupQueued = false; return runAutomaticCleanup(runtime).then(() => undefined, () => undefined); }); };
	const finishedRuns = new Set<number>();
	const finishRun = (runId: number, status: "done" | "failed", opts?: { silent?: boolean }) => {
		const run = monitor.findRun(runId); if (!run || finishedRuns.has(runId)) return;
		finishedRuns.add(runId); scheduleCleanup(); if (opts?.silent || !runtime.sessionActive) return;
		const res = runtime.threads.get(runId)?.lastResult, err = status === "failed" ? (res ? getResultError(res) : "No failure reason was recorded.") : undefined;
		safeNotify(environment?.ctx.ui, `${status === "done" ? "✓" : "✗"} #${run.id} ${monitor.summarize(run)}${err ? ` · ${formatTaskSummary(err, 300, false)}` : ""}`, status === "done" ? "info" : "error");
	};
	const makeLiveHandler = (runId: number) => (e: SubagentLiveEvent) => {
		const t = runtime.threads.get(runId); if (!t) return;
		if (e.kind === "status") monitor.setStatus(runId, e.status);
		else if (e.kind === "model") { monitor.setModel(runId, e.model); monitor.setThinking(runId, e.thinking); }
		else if (e.kind === "usage") monitor.setUsage(runId, e.usage, e.model);
		else if (e.kind === "session") { runtime.retainSession({ sessionDir: e.sessionDir, sessionId: e.sessionId }); t.sessionId = e.sessionId; t.sessionDir = e.sessionDir; }
		else if (e.kind === "tool_start") { recordChildToolStart(runtime, runId, e.toolName, e.args); monitor.recordToolStart(runId, e.toolName, formatToolActivity(e.toolName, e.args)); }
		else if (e.kind === "tool_end") monitor.recordToolEnd(runId, e.toolName, e.isError);
		else monitor.setActivity(runId, e.kind === "thinking" ? "thinking" : "responding");
	};
	const startBackground = createBackgroundDispatcher({ runtime, finishRun, makeLiveHandler, getEnvironment: () => { if (!environment) throw new Error("pi-subagents dispatch environment is not ready yet."); return environment; } });
	return { setEnvironment: (n) => { environment = n; }, startBackground, finishRun, scheduleCleanup, trackCleanup, makeDetails: (mode) => (results) => ({ mode, results }) };
}
