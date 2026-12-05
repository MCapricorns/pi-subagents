/** Bounded background task scheduler: up to MAX_CONCURRENT_SUBAGENTS tasks run concurrently. */
export const MAX_CONCURRENT_SUBAGENTS = 5;

interface PendingTask { task: (signal: AbortSignal, releaseSlot: () => void) => Promise<void>; controller: AbortController; complete: () => void; onError?: (error: unknown) => void | Promise<void>; }

export class BackgroundTaskQueue {
	private readonly concurrency: number;
	private readonly pending: PendingTask[] = [];
	private readonly waiting = new Set<AbortController>();
	private readonly executing = new Set<AbortController>();
	private readonly owned = new Set<AbortController>();
	private readonly completions = new WeakMap<AbortController, Promise<void>>();
	private readonly idleWaiters = new Set<() => void>();
	private stopped = false;

	constructor(concurrency: number = MAX_CONCURRENT_SUBAGENTS) { this.concurrency = Math.max(1, Math.floor(concurrency)); }
	waitForTask(controller: AbortController | undefined): Promise<void> { return (controller && this.completions.get(controller)) || Promise.resolve(); }
	get capacity(): number { return this.concurrency; }
	get activeCount(): number { return this.executing.size; }
	get pendingCount(): number { return this.pending.length + this.waiting.size; }
	waitForIdle(): Promise<void> { return this.owned.size === 0 ? Promise.resolve() : new Promise<void>((r) => this.idleWaiters.add(r)); }
	enqueue(task: PendingTask["task"], onError?: PendingTask["onError"], options?: { waitBeforeSlot?: (signal: AbortSignal) => Promise<void>; onSlotWait?: (activeCount: number) => void }): AbortController {
		const controller = new AbortController();
		if (this.stopped) { controller.abort(); this.completions.set(controller, Promise.resolve()); return controller; }
		let complete!: () => void;
		this.completions.set(controller, new Promise<void>((r) => { complete = r; }));
		this.owned.add(controller);
		const entry: PendingTask = { task, controller, complete, onError };
		const enqueuePending = (): void => { this.pending.push(entry); this.drain(); if (this.pending.includes(entry)) options?.onSlotWait?.(this.executing.size); };
		if (!options?.waitBeforeSlot) { enqueuePending(); return controller; }
		this.waiting.add(controller);
		void (async () => {
			try {
				await options.waitBeforeSlot!(controller.signal);
				if (!this.waiting.delete(controller)) return;
				if (!this.stopped && !controller.signal.aborted) { enqueuePending(); return; }
			} catch (error) {
				if (!this.waiting.delete(controller)) return;
				await this.reportError(controller, onError, error);
			}
			this.finish(controller, complete);
		})();
		return controller;
	}
	cancel(controller: AbortController | undefined): void {
		if (!controller) return;
		controller.abort();
		const index = this.pending.findIndex((e) => e.controller === controller);
		if (index !== -1) this.finish(controller, this.pending.splice(index, 1)[0]!.complete);
	}
	cancelAll(): void {
		this.stopped = true;
		for (const entry of this.pending.splice(0)) { entry.controller.abort(); this.finish(entry.controller, entry.complete); }
		for (const controller of this.owned) controller.abort();
	}
	private drain(): void {
		while (!this.stopped && this.executing.size < this.concurrency && this.pending.length > 0) {
			const { controller, task, onError, complete } = this.pending.shift()!;
			if (controller.signal.aborted) { this.finish(controller, complete); continue; }
			this.executing.add(controller);
			const releaseSlot = (): void => { if (this.executing.delete(controller)) this.drain(); };
			void (async () => task(controller.signal, releaseSlot))()
				.catch((error: unknown) => this.reportError(controller, onError, error))
				.finally(() => { releaseSlot(); this.finish(controller, complete); });
		}
	}
	private async reportError(c: AbortController, onError: PendingTask["onError"], error: unknown): Promise<void> {
		if (!c.signal.aborted) try { await onError?.(error); } catch { /* never strand ownership */ }
	}
	private finish(controller: AbortController, complete: () => void): void {
		this.owned.delete(controller); complete();
		if (this.owned.size === 0) { this.idleWaiters.forEach((r) => r()); this.idleWaiters.clear(); }
	}
}
