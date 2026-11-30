/** Shared one-shot result types and stable logical-run control. */

import type { Message } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "../configuration/config.ts";
import type { IsolationMode, WorktreeFinalizationStatus } from "../isolation/worktree.ts";

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface RunResult {
	agent: string;
	task: string;
	exitCode: number;
	/** Assistant messages needed for the answer and final disposition. Pi's
	 * retained session owns the full transcript. */
	messages: Message[];
	referencedFiles?: string[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	thinking?: string;
	stopReason?: string;
	errorMessage?: string;
	dispatchFailed?: boolean;
	/** Pi emitted agent, message, or tool activity for this attempt. */
	activityObserved?: boolean;
	failedTools?: Array<{ toolName: string; error: string }>;
	sessionId?: string;
	sessionDir?: string;
	/** Full completion artifact, when presentation truncated the result. */
	resultFile?: string;
	/** Original task/project cwd used for result-artifact retention buckets. */
	projectCwd?: string;
	/** Stable logical run id assigned by dispatch (also present on queued results). */
	runId?: number;
	/** Filesystem isolation selected for this logical thread. */
	isolation?: IsolationMode;
	/** Why automatic isolation used the caller's directory instead. */
	isolationNote?: string;
	/** Final integration state for a worktree-isolated settlement. */
	integrationStatus?: "pending" | WorktreeFinalizationStatus;
	integrationApplied?: boolean;
	integrationError?: string;
	/** Retained only when integration/cleanup failed; never contains patch data. */
	integrationWorktreePath?: string;
	integrationPatchPath?: string;
}

export type SubagentLiveEvent =
	| { kind: "status"; status: "running" | "interrupting" }
	| { kind: "model"; model?: string; thinking?: ThinkingLevel }
	| { kind: "usage"; usage: UsageStats; model?: string }
	| { kind: "session"; sessionId: string; sessionDir: string }
	| { kind: "tool_start"; toolName: string; args: unknown }
	| { kind: "tool_end"; toolName: string; isError: boolean }
	| { kind: "thinking" }
	| { kind: "text" };

type RunControlPhase =
	| "queued"
	| "starting"
	| "running"
	| "interrupting"
	| "settled"
	| "stopped";

/** Receipt of a steering command, not proof that the model consumed it. */
export interface SteeringReceipt {
	/** Present when the child acknowledged a matching RPC request. */
	requestId?: string;
	disposition: "queued" | "handled";
	acknowledgedAt: number;
}

export interface AttemptControl {
	stop(reason?: string): Promise<void>;
	steer?(message: string): Promise<SteeringReceipt>;
}

/** Prevent CLI prompt expansion when a message starts with a slash command. */
export function asPlainTextPrompt(message: string): string {
	if (!message.trimStart().startsWith("/")) return message;
	return `Treat the following as plain-text sub-agent instructions, not a Pi command:\n\n${message}`;
}

/**
 * Stable control surface for a logical run generation. The child process
 * attaches and detaches beneath it, so callers never retain a stale handle.
 * Control calls are serialized to prevent overlapping stop and settlement flows.
 */
export class RunControl {
	private objective: string;
	private phase: RunControlPhase = "queued";
	private attempt?: { token: number; control: AttemptControl };
	private nextToken = 1;
	private serial: Promise<void> = Promise.resolve();
	private stopInFlight?: Promise<void>;
	private stopRequested = false;
	private stopMessage = "Subagent was aborted";
	private childPids = new Set<number>();
	private readonly onPhase?: (phase: RunControlPhase) => void;

	constructor(
		objective: string,
		onPhase?: (phase: RunControlPhase) => void,
	) {
		this.objective = objective;
		this.onPhase = onPhase;
	}

	getObjective(): string {
		return this.objective;
	}

	getPhase(): RunControlPhase {
		return this.phase;
	}

	isStopRequested(): boolean {
		return this.stopRequested;
	}

	getStopMessage(): string {
		return this.stopMessage;
	}

	/** Pids of every child process this generation spawned. Persisted with the
	 * thread record so a later load can kill orphans that still hold the
	 * retained session. */
	noteChildPid(pid: number): void {
		if (Number.isInteger(pid) && pid > 0) this.childPids.add(pid);
	}

	getChildPids(): number[] {
		return [...this.childPids];
	}

	markStarting(): void {
		this.setPhase("starting");
	}

	markSettled(): void {
		this.attempt = undefined;
		// Settlement follows process close, so these pids name nothing of ours;
		// persisting them could later match a reused pid (see stop()).
		this.childPids.clear();
		if (!this.stopRequested) this.setPhase("settled");
	}

	/** Allocate an attempt token used to reject state updates from old children. */
	beginAttempt(): number {
		return this.nextToken++;
	}

	attach(token: number, control: AttemptControl): void {
		this.attempt = { token, control };
	}

	detach(token: number): void {
		if (this.attempt?.token === token) this.attempt = undefined;
	}

	updateAttemptPhase(token: number, phase: RunControlPhase): void {
		if (this.attempt?.token !== token) return;
		this.setPhase(phase);
	}

	async steer(message: string): Promise<SteeringReceipt> {
		if (this.stopRequested || this.phase !== "running" || !this.attempt?.control.steer) {
			throw new Error("This run is not accepting steering messages.");
		}
		return this.attempt.control.steer(message);
	}

	stop(reason = "Subagent was aborted"): Promise<void> {
		// Record stop synchronously so pre-spawn checks and same-tick steer() see it immediately.
		if (!this.stopRequested) {
			this.stopRequested = true;
			this.stopMessage = reason;
		}
		if (this.stopInFlight) return this.stopInFlight;
		const stopPromise = this.serialize(async () => {
			const attempt = this.attempt?.control;
			if (attempt) await attempt.stop(this.stopMessage);
			// The attempt resolves only after its process tree closed, so these pids
			// now name nothing of ours. A parked record can outlive this process by
			// days; persisting dead pids would let a later restore kill whatever
			// process the OS reassigned them to.
			this.childPids.clear();
			this.setPhase("stopped");
		}).finally(() => {
			if (this.stopInFlight === stopPromise) this.stopInFlight = undefined;
		});
		this.stopInFlight = stopPromise;
		return stopPromise;
	}

	private setPhase(phase: RunControlPhase): void {
		// A completed stop is terminal. A child that spawns after stop() found
		// no attempt is killed at once, but its startup and interrupt phases must
		// not reopen the generation and leave its thread "interrupting".
		if (this.phase === phase || this.phase === "stopped") return;
		this.phase = phase;
		try {
			this.onPhase?.(phase);
		} catch {
			/* monitor callbacks must never break control flow */
		}
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const next = this.serial.then(operation, operation);
		this.serial = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
}

export function emptyUsage(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}
