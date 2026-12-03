/**
 * Stable logical-thread generation lifecycle for background sub-agents.
 *
 * Dispatch owns tool policy and role briefs; this module owns one
 * stable parent generation end to end: worktree setup/finalization,
 * queue/process ownership, recovery artifacts, and guarded one-time terminal
 * publication.
 */

import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { resolveAgentTools } from "../delegation/agents.ts";
import { DEFAULT_IDLE_TIMEOUT_SEC, errorMessage, loadConfig } from "../configuration/config.ts";
import { dispatchFailedResult, failedStartResult, queuedResult } from "../presentation/format.ts";
import { formatTaskSummary, monitor } from "../presentation/monitor.ts";
import { duplicatePhaseConflict } from "../delegation/prompt.ts";
import { clearThreadLease, findUnresolvedWriteOwner, findWriteScopeOwners, waitForWriteOwners, writeOwnersToWait } from "./lease-guard.ts";
import { comparablePath } from "../isolation/managed-paths.ts";
import { persistRecoveryRecords, recoveryRecordFromFinalization } from "../isolation/recovery.ts";
import { acquireDirectoryOccupancyLock } from "../isolation/temp-hygiene.ts";
import { type SubagentRuntime, type SubagentThread, type ThreadState } from "./runtime.ts";
import {
	ensureSafeSubagentsRoot,
	getProjectRoot,
	getResultError,
	RunControl,
	isFailedResult,
	isModelLevelFailure,
	runWorker,
	type SingleResult,
	type SubagentLiveEvent,
} from "../execution/spawn.ts";
import {
	formatRuntimeCompletionBlock,
	persistThreadCheckpoint,
	resolveDispatchModelRoute,
	safeNotify,
	withWorktreeSystemPrompt,
	type DispatchEnvironment,
	type StartBackgroundInternal,
	type StartBackgroundOptions,
	type ThreadLifecycleDeps,
} from "./thread-shared.ts";
import {
	createWorktreeIsolation,
	WorktreeUnavailableError,
	worktreeGroupId,
	type IsolationMode,
	type WorktreeFinalization,
	type WorktreeIsolation,
} from "../isolation/worktree.ts";

/** One-line toast detail. Error messages can embed a child's whole stderr
 * tail; the completion block and its result file carry the full text. */
function notifyDetail(errorMessage: string | undefined, fallback: string): string {
	return formatTaskSummary(errorMessage?.trim() || fallback, 300, false);
}

function formatWriteWait(owners: ReadonlyArray<{ id: number; path: string }>): string {
	return owners.map((owner) => `#${owner.id} (${owner.path})`).join(", ");
}

interface BackgroundDispatcherOptions {
	runtime: SubagentRuntime;
	/** Current parent context, config, and role catalog for a fresh dispatch. */
	getEnvironment: () => DispatchEnvironment;
	finishRun: (
		runId: number,
		status: "done" | "failed",
		opts?: { silent?: boolean },
	) => void;
	makeLiveHandler: (
		runId: number,
		generation: number,
	) => (event: SubagentLiveEvent) => void;
}

export function createBackgroundDispatcher(options: BackgroundDispatcherOptions): StartBackgroundInternal {
	const {
		runtime,
		getEnvironment,
		finishRun,
		makeLiveHandler,
	} = options;

	const startBackground: StartBackgroundInternal = async (
		agentName: string,
		task: string,
		cwd: string | undefined,
		isolation: IsolationMode = "shared",
		startOptions: StartBackgroundOptions = {},
	): Promise<SingleResult> => {
		if (!runtime.sessionActive) {
			return failedStartResult(agentName, task, "Parent session shut down before this subagent run could start.");
		}
		const baseEnvironment = getEnvironment();
		const runCtx = baseEnvironment.ctx;
		const runConfig = baseEnvironment.config;
		const agent = baseEnvironment.agents.find((candidate) => candidate.name === agentName);
		if (!agent) return failedStartResult(agentName, task, `Unknown agent: "${agentName}".`);
		const originalCwd = resolve(cwd ?? runCtx.cwd);
		if (isolation === "worktree" && agent.name === "researcher") {
			return {
				...failedStartResult(agentName, task, `Agent "${agentName}" is read-only; worktree isolation is available only to write-capable agents such as worker.`),
				isolation,
			};
		}
		if (!startOptions.skipDuplicateCheck) {
			const duplicate = duplicatePhaseConflict(runtime.threads.values(), task, originalCwd);
			if (duplicate) return failedStartResult(agentName, task, duplicate);
		}
		// Overlapping live writers queue this run instead of rejecting it, so main
		// never rewrites a brief; only an interrupted owner still blocks.
		const writeOwners = findWriteScopeOwners(runtime, agent.name, task, originalCwd);
		if (writeOwners.blocked) return failedStartResult(agentName, task, writeOwners.blocked);
		try {
			ensureSafeSubagentsRoot(runtime.configPath);
		} catch (error) {
			return failedStartResult(agentName, task, errorMessage(error));
		}
		const projectRoot = getProjectRoot(runtime.configPath, originalCwd);
		const sessionsRoot = join(projectRoot, "sessions");
		const worktreesRoot = join(projectRoot, "worktrees");
		const scratchRoot = join(projectRoot, "tmp");
		let worktree: WorktreeIsolation | undefined;
		let executionCwd = originalCwd;
		const routeOverride = startOptions.modelOverride || startOptions.thinkingOverride
			? { model: startOptions.modelOverride, thinking: startOptions.thinkingOverride }
			: undefined;
		const route = resolveDispatchModelRoute(agent, runConfig, runCtx, routeOverride);
		if (route.error) return failedStartResult(agentName, task, route.error);
		const thinkingLevel = route.thinkingLevel;
		const runId = monitor.addRun(agent.name, task, route.agent.model, thinkingLevel, isolation);
		if (startOptions.label) {
			const view = monitor.findRun(runId);
			if (view) view.label = startOptions.label;
		}
		runtime.claimRunDelivery(runId, startOptions.deliveryRoute ?? "background");
		const generation = 1;
		const pending: SingleResult = {
			...queuedResult(route.agent, task, thinkingLevel),
			runId,
			projectCwd: originalCwd,
			isolation,
			...(isolation === "worktree" ? { integrationStatus: "pending" as const } : {}),
		};

		let thread!: SubagentThread;
		const control = new RunControl(task, (phase) => {
			if (runtime.threads.get(runId)?.generation !== generation || phase === "settled") return;
			const state: ThreadState =
				phase === "starting"
					? "queued"
					: phase === "interrupting"
						? "interrupting"
						: phase === "stopped"
							? "stopped"
							: "running";
			thread.state = state;
			if (phase === "starting" && !thread.retired && thread.sessionId && thread.sessionDir) {
				persistThreadCheckpoint(runtime, thread, "parked");
			}
			if (state === "queued") monitor.setStatus(runId, "queued");
			else if (state === "interrupting") monitor.setStatus(runId, "interrupting");
			else if (state === "running") monitor.setStatus(runId, "running");
		});

		thread = {
			id: runId,
			durableId: randomUUID(),
			generation,
			agentName: agent.name,
			task,
			cwd: originalCwd,
			parentCwd: resolve(runCtx.cwd),
			executionCwd,
			thinkingLevel,
			isolation,
			state: "queued",
			control,
			generationCompletion: Promise.resolve(),
			lifecycleVersion: 0,
			elapsedMs: 0,
			...(startOptions.resumeSession ?? {}),
			finalizeIsolation: async () => undefined,
		};
		runtime.threads.set(runId, thread);
		const initialOwners = writeOwnersToWait(runtime, writeOwners.waitFor, isolation === "worktree");
		if (initialOwners.length > 0) {
			thread.waitingFor = formatWriteWait(initialOwners);
			monitor.setActivity(runId, `waiting for ${thread.waitingFor}`);
		}
		runtime.registerRunLock(runId, acquireDirectoryOccupancyLock(sessionsRoot, `.active-${process.pid}-run-${runId}.lock`));
		if (thread.sessionDir) runtime.retainSession({ sessionDir: thread.sessionDir, sessionId: thread.sessionId });
		const installCurrentLifecycle = (): void => installThreadLifecycle(thread, {
			runtime,
			runCtx,
		});
		if (isolation === "shared") installCurrentLifecycle();

		const onLive = makeLiveHandler(runId, generation);
		/** Shared terminal settlement for both normal results and queue crashes. */
		const settleTerminalResult = async (result: SingleResult, crashed: boolean): Promise<void> => {
			// Claim terminal settlement synchronously before the first slow await.
			// Shutdown therefore either wins while the child is still active, or is rejected
			// once settlement owns the generation. Destructive stop may supersede
			// this reservation; publication is revalidated after Git finalization.
			const settlementVersion = ++thread.lifecycleVersion;
			thread.lifecycleOperation = "settle";
			const ownsSettlement = (): boolean =>
				runtime.threads.get(runId) === thread &&
				thread.generation === generation &&
				thread.lifecycleVersion === settlementVersion &&
				thread.lifecycleOperation === "settle" &&
				!thread.retired;
			let settledForCallback: SingleResult | undefined;
			try {
				// Keep ownership until isolated Git finalization finishes.
				await thread.finalizeIsolation(generation, result);
				if (!ownsSettlement()) return;

				const failed = crashed || isFailedResult(result);
				thread.state = failed ? "failed" : "completed";
				if (failed) {
					if (isolation === "worktree" && !worktree) monitor.setIsolation(runId, "shared");
					const cause = getResultError(result);
					if (cause) monitor.setActivity(runId, cause);
				}
				// Stamp the terminal monitor state before projecting it. This gives every
				// path a fixed endedAt even when the row is removed immediately.
				monitor.setStatus(runId, failed ? "failed" : "done");
				thread.elapsedMs = monitor.getElapsedMs(runId) ?? thread.elapsedMs;
				// Persist before the sessionActive check: a shutdown that won the
				// lifecycle race must still leave the settled record on disk.
				persistThreadCheckpoint(runtime, thread, failed ? "failed" : "completed");
				if (!runtime.sessionActive || !ownsSettlement()) return;

				const modelLevel = !crashed && failed && isModelLevelFailure(result);
				const dispatchFailed = crashed || result.dispatchFailed === true;
				thread.queueController = undefined;
				finishRun(
					runId,
					failed ? "failed" : "done",
					modelLevel || dispatchFailed || startOptions.suppressParentDelivery ? { silent: true } : undefined,
				);
				runtime.registerRunResult(runId, result);
				if (startOptions.suppressParentDelivery) {
					runtime.releaseRunDelivery(runId);
				} else {
					if (modelLevel) {
						const detail = notifyDetail(result.errorMessage, "model unavailable or broken");
						safeNotify(runCtx.ui, `✗ #${runId} ${result.agent} stopped: its model failed (${detail})`, "error");
					} else if (dispatchFailed) {
						safeNotify(runCtx.ui, `✗ #${runId} ${result.agent} could not start: ${notifyDetail(result.errorMessage, "dispatch crashed")}`, "error");
					}
					runtime.publishRunCompletion(runId, () => {
						const block = formatRuntimeCompletionBlock(runtime, result, originalCwd);
						return {
							runId,
							agent: result.agent,
							block,
							resultFile: result.resultFile,
							usage: result.usage,
							model: result.model,
						};
					}, failed);
				}
				settledForCallback = result;
			} finally {
				if (ownsSettlement()) {
					thread.lifecycleOperation = undefined;
					clearThreadLease(runtime, runId);
					runtime.releaseRunLock(runId);
				}
			}
			if (settledForCallback && startOptions.onSettled) {
				try {
					startOptions.onSettled(settledForCallback);
				} catch {
					/* caller settlement hooks must never disrupt runtime completion */
				}
			}
		};

		const waitOwners = async (owners: ReadonlyArray<{ id: number; path: string }>, backgroundSignal: AbortSignal): Promise<void> => {
			try {
				await waitForWriteOwners(runtime, owners.map((owner) => owner.id), backgroundSignal);
				if (backgroundSignal.aborted || runtime.threads.get(runId)?.generation !== generation) return;
				const unresolved = findUnresolvedWriteOwner(runtime, owners);
				if (unresolved) throw new Error(unresolved);
			} finally {
				thread.waitingFor = undefined;
				if (!backgroundSignal.aborted && runtime.threads.get(runId)?.generation === generation) {
					monitor.setActivity(runId, "");
				}
			}
		};

		let enqueueReturned = false;
		let waitedForOwners = initialOwners.length > 0;
		// Wait for overlapping write owners before claiming an execution slot so
		// blocked writers never starve unrelated researchers or disjoint workers.
		const waitBeforeSlot = initialOwners.length > 0
			? (backgroundSignal: AbortSignal): Promise<void> => waitOwners(initialOwners, backgroundSignal)
			: undefined;

		const runGeneration = async (backgroundSignal: AbortSignal, releaseSlot: () => void): Promise<void> => {
			// A batch baselineCache is safe only when this run started immediately
			// without waiting behind a write owner or a full concurrency queue.
			const startedImmediately = !enqueueReturned && !waitedForOwners;
			let enteredSettlement = false;
			/** Hold this run until overlapping earlier writers settle; false when stopped or replaced meanwhile. */
			const awaitWriteOwners = async (ownWorktree: boolean): Promise<boolean> => {
				const dynamic = findWriteScopeOwners(runtime, agent.name, task, originalCwd, runId);
				if (dynamic.blocked) throw new Error(dynamic.blocked);
				const merged = new Map<number, { id: number; path: string }>();
				for (const owner of writeOwners.waitFor) merged.set(owner.id, owner);
				for (const owner of dynamic.waitFor) {
					if (!merged.has(owner.id)) merged.set(owner.id, owner);
				}
				const owners = writeOwnersToWait(runtime, [...merged.values()], ownWorktree);
				if (owners.length === 0) {
					thread.waitingFor = undefined;
					return runtime.threads.get(runId)?.generation === generation && !backgroundSignal.aborted;
				}
				waitedForOwners = true;
				thread.waitingFor = formatWriteWait(owners);
				monitor.setActivity(runId, `waiting for ${thread.waitingFor}`);
				await waitOwners(owners, backgroundSignal);
				return runtime.threads.get(runId)?.generation === generation && !backgroundSignal.aborted;
			};
			try {
			if (runtime.threads.get(runId)?.generation !== generation) return;
			if (monitor.findRun(runId)?.activity?.startsWith("waiting for a free slot")) monitor.setActivity(runId, "");
			if (!(await awaitWriteOwners(isolation === "worktree"))) return;
			if (isolation === "worktree" && !worktree) {
				let prepared: WorktreeIsolation | undefined;
				try {
					prepared = await createWorktreeIsolation(originalCwd, {
						tempBaseDir: worktreesRoot,
						baselineCache: startedImmediately && !waitedForOwners ? startOptions.baselineCache : undefined,
					});
				} catch (error) {
					if (!startOptions.automaticIsolation || !(error instanceof WorktreeUnavailableError)) throw error;
					if (runtime.threads.get(runId)?.generation !== generation || backgroundSignal.aborted) return;
					isolation = "shared";
					thread.isolation = "shared";
					pending.isolation = "shared";
					delete pending.integrationStatus;
					pending.isolationNote = `edits your files directly (no Git worktree: ${error.reason})`;
					monitor.setIsolation(runId, "shared");
					const cwdKey = comparablePath(originalCwd);
					if (!runtime.notifiedSharedFallbackDirs.has(cwdKey)) {
						runtime.notifiedSharedFallbackDirs.add(cwdKey);
						safeNotify(runCtx.ui, `#${runId}: ${pending.isolationNote}`, "info");
					}
					installCurrentLifecycle();
					// Writers skipped above as independent worktrees now share this checkout.
					if (!(await awaitWriteOwners(false))) return;
				}
				if (prepared) {
					if (runtime.threads.get(runId)?.generation !== generation || backgroundSignal.aborted) {
						await prepared.discard().catch(() => undefined);
						return;
					}
					worktree = prepared;
					executionCwd = prepared.cwd;
					thread.worktree = prepared;
					thread.executionCwd = executionCwd;
					monitor.setIsolation(runId, "worktree", "pending", worktreeGroupId(prepared));
					installCurrentLifecycle();
				}
			}
			let result: SingleResult;
			try {
				// Re-read preferences after worktree preparation. Invalid settings
				// block launch just as they do during admission.
				const startConfig = await loadConfig(runtime.configPath);
				const activeRoute = resolveDispatchModelRoute(agent, startConfig, runCtx, routeOverride);
				if (activeRoute.error) throw new Error(activeRoute.error);
				thread.thinkingLevel = activeRoute.thinkingLevel;
				monitor.setModel(runId, activeRoute.agent.model);
				monitor.setThinking(runId, activeRoute.thinkingLevel);
				let launchAgent = worktree ? withWorktreeSystemPrompt(activeRoute.agent, worktree) : activeRoute.agent;
				if (startOptions.systemPromptSuffix?.trim()) {
					launchAgent = {
						...launchAgent,
						systemPrompt: `${launchAgent.systemPrompt.trimEnd()}\n\n${startOptions.systemPromptSuffix.trim()}`,
					};
				}
				result = await runWorker(
					{
						defaultCwd: executionCwd,
						agent: launchAgent,
						resolveAgentBeforeLaunch: (candidate) =>
							resolveAgentTools(candidate, runtime.getActiveTools(), runtime.getToolInfos()),
						agentName,
						task,
						stdinText: startOptions.stdinText,
						cwd: executionCwd,
						thinkingLevel: activeRoute.thinkingLevel,
						signal: backgroundSignal,
						onLive,
						control,
						idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_SEC * 1_000,
						sessionRoot: sessionsRoot,
						...(startOptions.resumeSession ?? {}),
						...(startOptions.extraExtensions ? { extraExtensions: startOptions.extraExtensions } : {}),
						...(startOptions.extraToolNames ? { extraToolNames: startOptions.extraToolNames } : {}),
						...(startOptions.env ? { env: { ...process.env, ...startOptions.env } } : {}),
						scratchRoot,
					},
				);
			} catch (error) {
				const message = errorMessage(error);
				result = {
					...pending,
					task: control.getObjective(),
					exitCode: 1,
					stderr: message,
					stopReason: backgroundSignal.aborted ? "aborted" : "error",
					errorMessage: message,
					dispatchFailed: true,
				};
			} finally {
				// The child process has exited; Git integration no longer holds a concurrency slot.
				releaseSlot();
			}

			// Stale work from a retired parent owns no publication or monitor updates.
			if (runtime.threads.get(runId)?.generation !== generation) return;
			result.runId = runId;
			result.projectCwd = originalCwd;
			result.isolation = isolation;
			if (pending.isolationNote) result.isolationNote = pending.isolationNote;
			thread.task = result.task;
			thread.sessionId = result.sessionId;
			thread.sessionDir = result.sessionDir;
			thread.lastResult = result;
			runtime.retainSession(result);
			monitor.setModel(runId, result.model);
			monitor.setThinking(runId, result.thinking);
			// Stop owns publication once it claims the lifecycle. Leave the partial
			// result on the thread for that owner to finalize and deliver once.
			if (thread.lifecycleOperation === "stop" || thread.state === "stopped") return;

			// A shutdown can win in the microtask gap after the child
			// settles. Never replace the stable top-level session with an
			// aborted partial.
			if (backgroundSignal.aborted || !runtime.sessionActive) return;
			// Only isolated runs have slow post-child Git integration where a crash
			// needs a fresh pre-integration checkpoint on disk.
			if (thread.isolation === "worktree" && thread.worktree && result.sessionId && result.sessionDir) {
				persistThreadCheckpoint(runtime, thread, "parked");
			}
			enteredSettlement = true;
			await settleTerminalResult(result, false);
			} finally {
				if (!enteredSettlement && thread.lifecycleOperation !== "stop") {
					runtime.releaseRunLock(runId);
				}
			}
		};
		// No await separates the sessionActive check above from this enqueue, and
		// only shutdown stops the queue after clearing sessionActive, so the
		// queue always accepts this task.
		const queueController = runtime.backgroundQueue.enqueue(
			runGeneration,
			async (error) => {
				if (runtime.threads.get(runId)?.generation !== generation) return;
				// Queue-level crashes use the same settlement reservation as ordinary
				// results. A concurrent destructive stop may supersede it while
				// slow worktree finalization is running, in which case that owner
				// publishes once.
				if (thread.lifecycleOperation === "stop") return;
				const latest = thread.lastResult;
				const crashed: SingleResult = latest
					? {
						...latest,
						runId,
						projectCwd: originalCwd,
						isolation,
						exitCode: 1,
						stopReason: "error",
						errorMessage: errorMessage(error),
						dispatchFailed: true,
					}
					: {
						...dispatchFailedResult(route.agent, control.getObjective(), error, thinkingLevel),
						runId,
						projectCwd: originalCwd,
						isolation,
					};
				thread.lastResult = crashed;
				runtime.retainSession(crashed);
				try {
					await settleTerminalResult(crashed, true);
				} catch {
					/* a second delivery failure must not throw through the queue */
				}
			},
			{
				...(waitBeforeSlot ? { waitBeforeSlot } : {}),
				onSlotWait: (activeCount) => {
					if (runtime.threads.get(runId)?.generation === generation && !thread.retired) {
						monitor.setActivity(runId, `waiting for a free slot (${activeCount} running)`);
					}
				},
			},
		);
		enqueueReturned = true;
		thread.queueController = queueController;
		thread.generationCompletion = runtime.backgroundQueue.waitForTask(queueController);
		return pending;
	};

	return startBackground;
}

/** Install the shared settlement hook for a fresh run or recovered worktree. */
export function installThreadLifecycle(thread: SubagentThread, deps: ThreadLifecycleDeps): void {
	const { runtime } = deps;
	thread.durableId ??= randomUUID();
	const runId = thread.id;

	const notifyIsolationFailure = (finalization: WorktreeFinalization): void => {
		const paths = [finalization.worktreePath, finalization.patchPath].filter(Boolean).join(" · ");
		safeNotify(
			deps.runCtx?.ui,
			`✗ ${thread.agentName} worktree ${finalization.integrated ? "cleanup" : "integration"} failed${paths ? ` · retained ${paths}` : ""}: ${notifyDetail(finalization.error, "unknown Git integration error")}`,
			"error",
		);
	};

	const generationWorktree = thread.worktree;
	let generationFinalization: Promise<WorktreeFinalization> | undefined;
	thread.finalizeIsolation = async (
		expectedGeneration: number,
		result?: SingleResult,
	): Promise<WorktreeFinalization | undefined> => {
		if (thread.isolation !== "worktree" || !generationWorktree) return undefined;
		if (thread.generation !== expectedGeneration || thread.worktree !== generationWorktree) return undefined;
		// All normal, destructive-stop, and shutdown owners converge here. Cache
		// the lane-protected apply itself so superseding lifecycle paths can project
		// the same finalization onto their own result without acquiring twice.
		if (!generationFinalization) {
			monitor.setIsolation(
				runId,
				"worktree",
				"finalizing",
				worktreeGroupId(generationWorktree),
			);
			generationFinalization = generationWorktree.finalize().then(async (finalization) => {
				monitor.setIsolation(runId, "worktree", finalization.status, worktreeGroupId(generationWorktree));
				if (finalization.status === "retained") {
					notifyIsolationFailure(finalization);
					// Save recovery before any caller removes the parked checkpoint.
					await persistRecoveryRecords(runtime.configPath, [
						recoveryRecordFromFinalization(runId, finalization, thread.durableId!, Date.now(), generationWorktree.originalRoot),
					]).catch(() => undefined);
				}
				return finalization;
			});
		}
		const finalization = await generationFinalization;
		if (result) {
			result.runId = runId;
			result.isolation = "worktree";
			result.integrationStatus = finalization.status;
			result.integrationApplied = finalization.integrated;
			result.integrationError = finalization.error;
			result.integrationWorktreePath = finalization.worktreePath;
			result.integrationPatchPath = finalization.patchPath;
			if (finalization.status === "retained") {
				const retained = [
					finalization.worktreePath ? `worktree ${finalization.worktreePath}` : undefined,
					finalization.patchPath ? `patch ${finalization.patchPath}` : undefined,
				].filter(Boolean).join(", ");
				const integrationMessage = finalization.integrated
					? `Worktree changes were applied, but cleanup failed${retained ? `; retained ${retained}` : ""}: ${finalization.error ?? "unknown Git cleanup error"}`
					: `Worktree integration failed${retained ? `; retained ${retained}` : ""}: ${finalization.error ?? "unknown Git integration error"}`;
				result.exitCode = 1;
				result.stopReason = "error";
				result.errorMessage = result.errorMessage
					? `${result.errorMessage}\n${integrationMessage}`
					: integrationMessage;
				result.stderr = result.stderr ? `${result.stderr.trimEnd()}\n${integrationMessage}` : integrationMessage;
			}
		}
		return finalization;
	};

}
