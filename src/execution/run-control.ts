/** Shared one-shot result types and stable logical-run control. */
import type { Message } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "../configuration/config.ts";
import type { IsolationMode, WorktreeFinalizationStatus } from "../isolation/worktree.ts";

export interface UsageStats {
	input: number; output: number; cacheRead: number; cacheWrite: number;
	cost: number; contextTokens: number; turns: number;
}

export interface RunResult {
	agent: string; task: string; exitCode: number;
	messages: Message[]; referencedFiles?: string[];
	stderr: string; usage: UsageStats;
	model?: string; thinking?: string;
	stopReason?: string; errorMessage?: string;
	dispatchFailed?: boolean; activityObserved?: boolean;
	failedTools?: Array<{ toolName: string; error: string }>;
	sessionId?: string; sessionDir?: string;
	resultFile?: string; projectCwd?: string; runId?: number;
	isolation?: IsolationMode; isolationNote?: string;
	integrationStatus?: "pending" | WorktreeFinalizationStatus;
	integrationApplied?: boolean; integrationError?: string;
	integrationWorktreePath?: string; integrationPatchPath?: string;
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

type RunControlPhase = "queued" | "starting" | "running" | "interrupting" | "settled" | "stopped";
export interface SteeringReceipt { requestId?: string; disposition: "queued" | "handled"; acknowledgedAt: number; }
export interface AttemptControl { stop(reason?: string): Promise<void>; steer?(message: string): Promise<SteeringReceipt>; }

/** Prevent CLI prompt expansion when a message starts with a slash command. */
export function asPlainTextPrompt(message: string): string {
	return message.trimStart().startsWith("/")
		? `Treat the following as plain-text sub-agent instructions, not a Pi command:\n\n${message}`
		: message;
}

/** Stable logical-run controller: child attempts attach/detach beneath it, and concurrent stops share one promise. */
export class RunControl {
	private readonly objective: string;
	private phase: RunControlPhase = "queued";
	private attempt?: { token: number; control: AttemptControl };
	private nextToken = 1;
	private stopInFlight?: Promise<void>;
	private stopRequested = false;
	private stopMessage = "Subagent was aborted";
	private childPids = new Set<number>();
	private readonly onPhase?: (phase: RunControlPhase) => void;

	constructor(objective: string, onPhase?: (phase: RunControlPhase) => void) { this.objective = objective; this.onPhase = onPhase; }
	getObjective(): string { return this.objective; }
	getPhase(): RunControlPhase { return this.phase; }
	isStopRequested(): boolean { return this.stopRequested; }
	getStopMessage(): string { return this.stopMessage; }
	noteChildPid(pid: number): void { if (Number.isInteger(pid) && pid > 0) this.childPids.add(pid); }
	getChildPids(): number[] { return [...this.childPids]; }
	markStarting(): void { this.setPhase("starting"); }
	beginAttempt(): number { return this.nextToken++; }
	attach(token: number, control: AttemptControl): void { this.attempt = { token, control }; }
	detach(token: number): void { if (this.attempt?.token === token) this.attempt = undefined; }
	updateAttemptPhase(token: number, phase: RunControlPhase): void { if (this.attempt?.token === token) this.setPhase(phase); }

	markSettled(): void {
		this.attempt = undefined;
		this.childPids.clear();
		if (!this.stopRequested) this.setPhase("settled");
	}
	async steer(message: string): Promise<SteeringReceipt> {
		if (this.stopRequested || this.phase !== "running" || !this.attempt?.control.steer) throw new Error("This run is not accepting steering messages.");
		return this.attempt.control.steer(message);
	}
	stop(reason = "Subagent was aborted"): Promise<void> {
		// Record stop synchronously so pre-spawn checks and same-tick steer() observe it immediately.
		if (!this.stopRequested) { this.stopRequested = true; this.stopMessage = reason; }
		if (this.stopInFlight) return this.stopInFlight;
		const stopPromise = (async () => {
			if (this.attempt?.control) await this.attempt.control.stop(this.stopMessage);
			this.childPids.clear();
			this.setPhase("stopped");
		})().finally(() => { if (this.stopInFlight === stopPromise) this.stopInFlight = undefined; });
		return (this.stopInFlight = stopPromise);
	}
	private setPhase(phase: RunControlPhase): void {
		// Completed stop is terminal so late child events cannot reopen the generation.
		if (this.phase === phase || this.phase === "stopped") return;
		this.phase = phase;
		try { this.onPhase?.(phase); } catch { /* monitor callbacks must never break control flow */ }
	}
}

export const emptyUsage = (): UsageStats => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 });
