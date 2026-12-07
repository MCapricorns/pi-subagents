/** Cancel work owned by a cancelled parent turn or an abandoned conversation branch. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { formatUsage } from "../presentation/format.ts";
import { formatDuration, formatTaskSummary, formatWorktreeStatus, monitor, runLabel } from "../presentation/monitor.ts";
import { CANCELLATION_STATS_ENTRY, type SubagentRuntime, type SubagentThread } from "./runtime.ts";
import { stopThreads } from "./stop.ts";
import { isLiveThread, safeNotify } from "./thread-shared.ts";

/** In-flight cancellation; `notifyParent` false (branch navigation) is the stricter mode and wins. */
interface Cancellation { done: Promise<void>; notifyParent: boolean; }
const cancellations = new WeakMap<SubagentRuntime, Cancellation>();
interface CancellationOptions { context?: Pick<ExtensionContext, "mode" | "ui">; notifyParent?: boolean; }
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** True when the child already settled and only Git integration and delivery remain. */
export const isSettlingThread = (thread: SubagentThread): boolean => !thread.retired && thread.lifecycleOperation === "settle";
function formatStoppedRun(runtime: SubagentRuntime, t: SubagentThread): string {
	const r = runtime.settledRuns.get(t.id);
	return [`#${t.id} ${t.agentName}`, monitor.findRun(t.id)?.label ?? runLabel(t.task, { cwd: t.cwd }), formatDuration(t.elapsedMs), r?.model && formatTaskSummary(r.model, 60, false), r && formatUsage(r.usage), r?.integrationStatus !== undefined && formatWorktreeStatus(r.integrationStatus, r.integrationApplied)].filter(Boolean).join(" · ");
}

export function cancelActiveWork(runtime: SubagentRuntime, reason: string, { context, notifyParent = true }: CancellationOptions = {}): Promise<void> {
	const existing = cancellations.get(runtime);
	// Join an equal or stricter cancellation; branch navigation upgrades an in-flight parent cancel.
	if (existing && (notifyParent || !existing.notifyParent)) return existing.done;
	runtime.suppressCompletions = true;
	const deferredCount = notifyParent ? runtime.deferPendingCompletions() : 0;
	runtime.discardCompletions(notifyParent);
	const threads = [...runtime.threads.values()];
	// Parent cancellation keeps finished settling work; branch navigation stops everything.
	const newlyDeferred = notifyParent ? threads.filter(isSettlingThread).filter((t) => runtime.deferRunDelivery(t.id)) : [];
	const active = threads.filter((t) => isLiveThread(t) && !(notifyParent && isSettlingThread(t)));
	const ids = active.map((t) => t.id), runCount = plural(ids.length, "subagent run"), idList = ids.map((id) => `#${id}`).join(", ");
	const entry: Cancellation = existing ?? { done: Promise.resolve(), notifyParent };
	entry.notifyParent = notifyParent;
	const stopping = stopThreads(runtime, ids, reason).then(() => {
		if (entry.notifyParent && runtime.sessionActive && ids.length > 0) {
			runtime.recordCancellation(ids, context?.mode === "tui" ? [`Stopped ${runCount}`, ...active.map((t) => formatStoppedRun(runtime, t))] : undefined);
		}
	});
	// The latest (possibly upgraded) cancellation owns teardown and reads the final mode.
	const done: Promise<void> = (existing ? Promise.all([existing.done.catch(() => undefined), stopping]) : stopping).then(() => undefined).finally(() => {
		if (entry.done !== done) return;
		runtime.discardCompletions(entry.notifyParent); runtime.suppressCompletions = false; cancellations.delete(runtime);
	});
	entry.done = done;
	cancellations.set(runtime, entry);
	if (runtime.sessionActive && context?.mode === "tui") {
		const notice = notifyParent
			? [ids.length && `Stopping ${runCount} · ${idList}`, ...newlyDeferred.map((t) => `#${t.id} ${t.agentName} finished and is ${t.isolation === "worktree" ? "applying worktree changes" : "finalizing its result"}.`), deferredCount && `${plural(deferredCount, "completed subagent result")} ready for your next message.`].filter(Boolean).join("\n")
			: ids.length > 0 ? `Switching branches stopped ${runCount} (${idList}); ${ids.length === 1 ? "its result was" : "their results were"} discarded.` : "";
		if (notice) safeNotify(context.ui, notice, "info");
	}
	return done;
}

export function registerCancellationHooks(pi: ExtensionAPI, runtime: SubagentRuntime): void {
	pi.registerEntryRenderer<string[]>(CANCELLATION_STATS_ENTRY, (entry, _o, theme) => (Array.isArray(entry.data) && entry.data.length ? new Text([theme.bold(entry.data[0]!), ...entry.data.slice(1)].join("\n"), 0, 0) : undefined));
	pi.on("agent_settled", (event, context) => (event.aborted ? cancelActiveWork(runtime, "Parent run was cancelled.", { context }) : undefined));
	pi.on("session_before_tree", (_event, context) => cancelActiveWork(runtime, "Parent navigated to another conversation branch.", { context, notifyParent: false }));
}
