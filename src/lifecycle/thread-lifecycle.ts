/** Stable logical-thread generation lifecycle for background sub-agents. */

import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { DEFAULT_IDLE_TIMEOUT_SEC, errorMessage, loadConfig } from "../configuration/config.ts";
import { resolveAgentTools } from "../delegation/agents.ts";
import { duplicatePhaseConflict } from "../delegation/prompt.ts";
import { ensureSafeSubagentsRoot, getProjectRoot, getResultError, isFailedResult, isModelLevelFailure, RunControl, runWorker, type SingleResult, type SubagentLiveEvent } from "../execution/spawn.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import { persistRecoveryRecords, recoveryRecordFromFinalization } from "../isolation/recovery.ts";
import { acquireDirectoryOccupancyLock } from "../isolation/temp-hygiene.ts";
import { createWorktreeIsolation, worktreeGroupId, WorktreeUnavailableError, type IsolationMode, type WorktreeFinalization, type WorktreeIsolation } from "../isolation/worktree.ts";
import { dispatchFailedResult, failedStartResult, queuedResult } from "../presentation/format.ts";
import { formatTaskSummary, monitor } from "../presentation/monitor.ts";
import { clearThreadLease, findUnresolvedWriteOwner, findWriteScopeOwners, waitForWriteOwners, writeOwnersToWait } from "./lease-guard.ts";
import type { SubagentRuntime, SubagentThread, ThreadState } from "./runtime.ts";
import { formatRuntimeCompletionBlock, markSessionSettled, resolveDispatchModelRoute, safeNotify, withWorktreeSystemPrompt, type DispatchEnvironment, type StartBackgroundInternal, type StartBackgroundOptions, type ThreadLifecycleDeps } from "./thread-shared.ts";

const notifyDetail = (msg: string | undefined, fallback: string) => formatTaskSummary(msg?.trim() || fallback, 300, false);
const formatWriteWait = (owners: ReadonlyArray<{ id: number; path: string }>) => owners.map((o) => `#${o.id} (${o.path})`).join(", ");

interface BackgroundDispatcherOptions {
	runtime: SubagentRuntime;
	getEnvironment: () => DispatchEnvironment;
	finishRun: (runId: number, status: "done" | "failed", opts?: { silent?: boolean }) => void;
	makeLiveHandler: (runId: number, generation: number) => (event: SubagentLiveEvent) => void;
}

export function createBackgroundDispatcher({ runtime, getEnvironment, finishRun, makeLiveHandler }: BackgroundDispatcherOptions): StartBackgroundInternal {
	return async (agentName, task, cwd, isolation: IsolationMode = "shared", startOptions: StartBackgroundOptions = {}): Promise<SingleResult> => {
		if (!runtime.sessionActive) return failedStartResult(agentName, task, "Parent session shut down before this subagent run could start.");
		const { ctx: runCtx, config: runConfig, agents } = getEnvironment();
		const agent = agents.find((c) => c.name === agentName);
		if (!agent) return failedStartResult(agentName, task, `Unknown agent: "${agentName}".`);
		const originalCwd = resolve(cwd ?? runCtx.cwd);
		if (isolation === "worktree" && agent.name === "researcher") {
			return { ...failedStartResult(agentName, task, `Agent "${agentName}" is read-only; worktree isolation is available only to write-capable agents such as worker.`), isolation };
		}
		if (!startOptions.skipDuplicateCheck) {
			const dup = duplicatePhaseConflict(runtime.threads.values(), task, originalCwd);
			if (dup) return failedStartResult(agentName, task, dup);
		}
		const writeOwners = findWriteScopeOwners(runtime, agent.name, task, originalCwd);
		try { ensureSafeSubagentsRoot(runtime.configPath); } catch (error) { return failedStartResult(agentName, task, errorMessage(error)); }

		const projectRoot = getProjectRoot(runtime.configPath, originalCwd);
		const sessionsRoot = join(projectRoot, "sessions");
		let worktree: WorktreeIsolation | undefined;
		let executionCwd = originalCwd;
		const routeOverride = startOptions.modelOverride || startOptions.thinkingOverride ? { model: startOptions.modelOverride, thinking: startOptions.thinkingOverride } : undefined;
		const route = resolveDispatchModelRoute(agent, runConfig, runCtx, routeOverride);
		if (route.error) return failedStartResult(agentName, task, route.error);
		const thinkingLevel = route.thinkingLevel;
		const runId = monitor.addRun(agent.name, task, route.agent.model, thinkingLevel, isolation, { ...(startOptions.label ? { label: startOptions.label } : {}), cwd: originalCwd });
		runtime.claimRunDelivery(runId, startOptions.deliveryRoute ?? "background");
		const generation = 1;
		const isCurrentGen = (): boolean => runtime.threads.get(runId)?.generation === generation;
		const pending: SingleResult = { ...queuedResult(route.agent, task, thinkingLevel), runId, projectCwd: originalCwd, isolation, ...(isolation === "worktree" ? { integrationStatus: "pending" as const } : {}) };

		let thread!: SubagentThread;
		const control = new RunControl(task, (phase) => {
			if (!isCurrentGen() || phase === "settled") return;
			const state: ThreadState = phase === "starting" ? "queued" : phase === "interrupting" || phase === "stopped" ? phase : "running";
			thread.state = state;
			if (state !== "stopped") monitor.setStatus(runId, state);
		});
		thread = {
			id: runId, durableId: randomUUID(), generation, agentName: agent.name, task, cwd: originalCwd, parentCwd: resolve(runCtx.cwd),
			executionCwd, thinkingLevel, isolation, state: "queued", control, generationCompletion: Promise.resolve(), lifecycleVersion: 0, elapsedMs: 0,
			...(startOptions.resumeSession ?? {}), finalizeIsolation: async () => undefined,
		};
		runtime.threads.set(runId, thread);
		const setWaiting = (owners: ReadonlyArray<{ id: number; path: string }>): void => {
			thread.waitingFor = formatWriteWait(owners);
			monitor.setActivity(runId, `waiting for ${thread.waitingFor}`);
		};
		const initialOwners = writeOwnersToWait(runtime, writeOwners.waitFor, isolation === "worktree");
		if (initialOwners.length > 0) setWaiting(initialOwners);
		runtime.registerRunLock(runId, acquireDirectoryOccupancyLock(sessionsRoot, `.active-${process.pid}-run-${runId}.lock`));
		if (thread.sessionDir) runtime.retainSession({ sessionDir: thread.sessionDir, sessionId: thread.sessionId });
		const installCurrentLifecycle = (): void => installThreadLifecycle(thread, { runtime, runCtx });
		if (isolation === "shared") installCurrentLifecycle();

		const onLive = makeLiveHandler(runId, generation);
		const settleTerminalResult = async (result: SingleResult, crashed: boolean): Promise<void> => {
			// Claim terminal settlement synchronously before the first slow await.
			const settlementVersion = ++thread.lifecycleVersion;
			thread.lifecycleOperation = "settle";
			const ownsSettlement = (): boolean =>
				isCurrentGen() && runtime.threads.get(runId) === thread && thread.lifecycleVersion === settlementVersion && thread.lifecycleOperation === "settle" && !thread.retired;
			let settledForCallback: SingleResult | undefined;
			try {
				await thread.finalizeIsolation(generation, result);
				if (!ownsSettlement()) return;
				const failed = crashed || isFailedResult(result);
				thread.state = failed ? "failed" : "completed";
				if (failed) {
					if (isolation === "worktree" && !worktree) monitor.setIsolation(runId, "shared");
					const cause = getResultError(result);
					if (cause) monitor.setActivity(runId, cause);
				}
				monitor.setStatus(runId, failed ? "failed" : "done");
				thread.elapsedMs = monitor.getElapsedMs(runId) ?? thread.elapsedMs;
				if (!runtime.sessionActive || !ownsSettlement()) return;
				markSessionSettled(thread);

				const modelLevel = !crashed && failed && isModelLevelFailure(result);
				const dispatchFailed = crashed || result.dispatchFailed === true;
				thread.queueController = undefined;
				finishRun(runId, failed ? "failed" : "done", modelLevel || dispatchFailed || startOptions.suppressParentDelivery ? { silent: true } : undefined);
				runtime.registerRunResult(runId, result);
				if (startOptions.suppressParentDelivery) { runtime.releaseRunDelivery(runId); }
				else {
					if (modelLevel) safeNotify(runCtx.ui, `✗ #${runId} ${result.agent} stopped: its model failed (${notifyDetail(result.errorMessage, "model unavailable or broken")})`, "error");
					else if (dispatchFailed) safeNotify(runCtx.ui, `✗ #${runId} ${result.agent} could not start: ${notifyDetail(result.errorMessage, "dispatch crashed")}`, "error");
					runtime.publishRunCompletion(runId, () => ({
						runId, agent: result.agent, block: formatRuntimeCompletionBlock(runtime, result, originalCwd),
						resultFile: result.resultFile, usage: result.usage, model: result.model,
					}), failed);
				}
				settledForCallback = result;
			} finally {
				if (ownsSettlement()) { thread.lifecycleOperation = undefined; clearThreadLease(runtime, runId); runtime.releaseRunLock(runId); }
			}
			if (settledForCallback && startOptions.onSettled) { try { startOptions.onSettled(settledForCallback); } catch { /* ignore caller hook errors */ } }
		};

		const waitOwners = async (owners: ReadonlyArray<{ id: number; path: string }>, backgroundSignal: AbortSignal): Promise<void> => {
			try {
				await waitForWriteOwners(runtime, owners.map((o) => o.id), backgroundSignal);
				if (backgroundSignal.aborted || !isCurrentGen()) return;
				const unresolved = findUnresolvedWriteOwner(runtime, owners);
				if (unresolved) throw new Error(unresolved);
			} finally {
				thread.waitingFor = undefined;
				if (!backgroundSignal.aborted && isCurrentGen()) monitor.setActivity(runId, "");
			}
		};

		let enqueueReturned = false;
		let waitedForOwners = initialOwners.length > 0;
		const waitBeforeSlot = initialOwners.length > 0 ? (sig: AbortSignal) => waitOwners(initialOwners, sig) : undefined;

		const runGeneration = async (backgroundSignal: AbortSignal, releaseSlot: () => void): Promise<void> => {
			const startedImmediately = !enqueueReturned && !waitedForOwners;
			let enteredSettlement = false;
			const awaitWriteOwners = async (ownWorktree: boolean): Promise<boolean> => {
				const merged = new Map(writeOwners.waitFor.map((o) => [o.id, o]));
				for (const o of findWriteScopeOwners(runtime, agent.name, task, originalCwd, runId).waitFor) if (!merged.has(o.id)) merged.set(o.id, o);
				const owners = writeOwnersToWait(runtime, [...merged.values()], ownWorktree);
				if (owners.length === 0) { thread.waitingFor = undefined; return isCurrentGen() && !backgroundSignal.aborted; }
				waitedForOwners = true;
				setWaiting(owners);
				await waitOwners(owners, backgroundSignal);
				return isCurrentGen() && !backgroundSignal.aborted;
			};
			try {
				if (!isCurrentGen()) return;
				if (monitor.findRun(runId)?.activity?.startsWith("waiting for a free slot")) monitor.setActivity(runId, "");
				if (!(await awaitWriteOwners(isolation === "worktree"))) return;
				if (isolation === "worktree" && !worktree) {
					let prepared: WorktreeIsolation | undefined;
					try {
						prepared = await createWorktreeIsolation(originalCwd, { tempBaseDir: join(projectRoot, "worktrees"), baselineCache: startedImmediately && !waitedForOwners ? startOptions.baselineCache : undefined });
					} catch (error) {
						if (!startOptions.automaticIsolation || !(error instanceof WorktreeUnavailableError)) throw error;
						if (!isCurrentGen() || backgroundSignal.aborted) return;
						isolation = thread.isolation = pending.isolation = "shared";
						delete pending.integrationStatus;
						pending.isolationNote = `edits your files directly (no Git worktree: ${error.reason})`;
						monitor.setIsolation(runId, "shared");
						const cwdKey = comparablePath(originalCwd);
						if (!runtime.notifiedSharedFallbackDirs.has(cwdKey)) { runtime.notifiedSharedFallbackDirs.add(cwdKey); safeNotify(runCtx.ui, `#${runId}: ${pending.isolationNote}`, "info"); }
						installCurrentLifecycle();
						if (!(await awaitWriteOwners(false))) return;
					}
					if (prepared) {
						if (!isCurrentGen() || backgroundSignal.aborted) { await prepared.discard().catch(() => undefined); return; }
						worktree = thread.worktree = prepared;
						executionCwd = thread.executionCwd = prepared.cwd;
						monitor.setIsolation(runId, "worktree", "pending", worktreeGroupId(prepared));
						installCurrentLifecycle();
					}
				}
				let result: SingleResult;
				try {
					const activeRoute = resolveDispatchModelRoute(agent, await loadConfig(runtime.configPath), runCtx, routeOverride);
					if (activeRoute.error) throw new Error(activeRoute.error);
					thread.thinkingLevel = activeRoute.thinkingLevel;
					monitor.setModel(runId, activeRoute.agent.model);
					monitor.setThinking(runId, activeRoute.thinkingLevel);
					let launchAgent = worktree ? withWorktreeSystemPrompt(activeRoute.agent, worktree) : activeRoute.agent;
					if (startOptions.systemPromptSuffix?.trim()) launchAgent = { ...launchAgent, systemPrompt: `${launchAgent.systemPrompt.trimEnd()}\n\n${startOptions.systemPromptSuffix.trim()}` };
					result = await runWorker({
						defaultCwd: executionCwd, agent: launchAgent, resolveAgentBeforeLaunch: (c) => resolveAgentTools(c, runtime.getActiveTools(), runtime.getToolInfos()),
						agentName, task, stdinText: startOptions.stdinText, cwd: executionCwd, thinkingLevel: activeRoute.thinkingLevel,
						signal: backgroundSignal, onLive, control, idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_SEC * 1_000, sessionRoot: sessionsRoot, scratchRoot: join(projectRoot, "tmp"),
						...(startOptions.resumeSession ?? {}), ...(startOptions.extraExtensions ? { extraExtensions: startOptions.extraExtensions } : {}),
						...(startOptions.extraToolNames ? { extraToolNames: startOptions.extraToolNames } : {}), ...(startOptions.env ? { env: { ...process.env, ...startOptions.env } } : {}),
					});
				} catch (error) {
					const msg = errorMessage(error);
					result = { ...pending, task: control.getObjective(), exitCode: 1, stderr: msg, stopReason: backgroundSignal.aborted ? "aborted" : "error", errorMessage: msg, dispatchFailed: true };
				} finally { releaseSlot(); }

				if (!isCurrentGen()) return;
				Object.assign(result, { runId, projectCwd: originalCwd, isolation, ...(pending.isolationNote ? { isolationNote: pending.isolationNote } : {}) });
				Object.assign(thread, { task: result.task, sessionId: result.sessionId, sessionDir: result.sessionDir, lastResult: result });
				runtime.retainSession(result);
				monitor.setModel(runId, result.model);
				monitor.setThinking(runId, result.thinking);
				if (thread.lifecycleOperation === "stop" || thread.state === "stopped" || backgroundSignal.aborted || !runtime.sessionActive) return;
				enteredSettlement = true;
				await settleTerminalResult(result, false);
			} finally { if (!enteredSettlement && thread.lifecycleOperation !== "stop") runtime.releaseRunLock(runId); }
		};

		const queueController = runtime.backgroundQueue.enqueue(
			runGeneration,
			async (error) => {
				if (!isCurrentGen() || thread.lifecycleOperation === "stop") return;
				const crashed: SingleResult = thread.lastResult
					? { ...thread.lastResult, runId, projectCwd: originalCwd, isolation, exitCode: 1, stopReason: "error", errorMessage: errorMessage(error), dispatchFailed: true }
					: { ...dispatchFailedResult(route.agent, control.getObjective(), error, thinkingLevel), runId, projectCwd: originalCwd, isolation };
				thread.lastResult = crashed;
				runtime.retainSession(crashed);
				try { await settleTerminalResult(crashed, true); } catch { /* never throw through queue */ }
			},
			{ ...(waitBeforeSlot ? { waitBeforeSlot } : {}), onSlotWait: (n) => { if (isCurrentGen() && !thread.retired) monitor.setActivity(runId, `waiting for a free slot (${n} running)`); } },
		);
		enqueueReturned = true;
		thread.queueController = queueController;
		thread.generationCompletion = runtime.backgroundQueue.waitForTask(queueController);
		return pending;
	};
}

function installThreadLifecycle(thread: SubagentThread, deps: ThreadLifecycleDeps): void {
	const { runtime } = deps;
	thread.durableId ??= randomUUID();
	const runId = thread.id, generationWorktree = thread.worktree;
	let generationFinalization: Promise<WorktreeFinalization> | undefined;

	thread.finalizeIsolation = async (expectedGeneration, result): Promise<WorktreeFinalization | undefined> => {
		if (thread.isolation !== "worktree" || !generationWorktree || thread.generation !== expectedGeneration || thread.worktree !== generationWorktree) return undefined;
		// Cache the lane-protected apply so superseding stop/shutdown paths share one finalization.
		if (!generationFinalization) {
			const groupId = worktreeGroupId(generationWorktree);
			monitor.setIsolation(runId, "worktree", "finalizing", groupId);
			generationFinalization = generationWorktree.finalize().then(async (fin) => {
				monitor.setIsolation(runId, "worktree", fin.status, groupId);
				if (fin.status === "retained") {
					const paths = [fin.worktreePath, fin.patchPath].filter(Boolean).join(" · ");
					safeNotify(deps.runCtx?.ui, `✗ ${thread.agentName} worktree ${fin.integrated ? "cleanup" : "integration"} failed${paths ? ` · retained ${paths}` : ""}: ${notifyDetail(fin.error, "unknown Git integration error")}`, "error");
					await persistRecoveryRecords(runtime.configPath, [recoveryRecordFromFinalization(runId, fin, thread.durableId!, Date.now(), generationWorktree.originalRoot)]).catch(() => undefined);
				}
				return fin;
			});
		}
		const fin = await generationFinalization;
		if (result) {
			Object.assign(result, { runId, isolation: "worktree" as const, integrationStatus: fin.status, integrationApplied: fin.integrated, integrationError: fin.error, integrationWorktreePath: fin.worktreePath, integrationPatchPath: fin.patchPath });
			if (fin.status === "retained") {
				const retained = [fin.worktreePath && `worktree ${fin.worktreePath}`, fin.patchPath && `patch ${fin.patchPath}`].filter(Boolean).join(", ");
				const msg = fin.integrated
					? `Worktree changes were applied, but cleanup failed${retained ? `; retained ${retained}` : ""}: ${fin.error ?? "unknown Git cleanup error"}`
					: `Worktree integration failed${retained ? `; retained ${retained}` : ""}: ${fin.error ?? "unknown Git integration error"}`;
				result.exitCode = 1;
				result.stopReason = "error";
				result.errorMessage = result.errorMessage ? `${result.errorMessage}\n${msg}` : msg;
				result.stderr = result.stderr ? `${result.stderr.trimEnd()}\n${msg}` : msg;
			}
		}
		return fin;
	};
}
