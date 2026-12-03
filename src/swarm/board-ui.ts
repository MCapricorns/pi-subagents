/**
 * Single-line Swarm widget header formatter and /swarm board entry point
 * delegating to the unified interactive subagents/swarm panel.
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatTaskSummary } from "../presentation/monitor.ts";
import { openSubagentsPanel, type SubagentsPanelRuntime } from "../presentation/panel-ui.ts";
import type { SwarmController, SwarmSnapshot } from "./controller.ts";

function countMemberStates(snapshot: SwarmSnapshot): { working: number; waiting: number; failed: number } {
	let working = 0;
	let waiting = 0;
	let failed = 0;
	for (const member of snapshot.members) {
		if (member.state === "working" || member.state === "queued") working++;
		else if (member.state === "waiting") waiting++;
		else if (member.state === "failed") failed++;
	}
	return { working, waiting, failed };
}

/** Concise one-line Swarm header rendered at the top of the subagents widget
 * while Swarm mode is active. Fits cleanly at any terminal width. */
export function formatSwarmWidgetSummary(snapshot: SwarmSnapshot, theme: Theme, width: number): string {
	if (width <= 0) return "";
	const { working, waiting, failed } = countMemberStates(snapshot);
	const counts = [
		working + " working",
		waiting + " waiting",
		...(failed > 0 ? [failed + " failed"] : []),
	].join(" · ");
	const postsLabel = "#" + snapshot.head + " post" + (snapshot.head === 1 ? "" : "s");
	const title = formatTaskSummary(snapshot.title || "Swarm", 28, false);
	const prefix = theme.fg("accent", theme.bold("Swarm"));
	const doneTag = snapshot.done ? " [done]" : "";

	const fullTail = " · " + title + doneTag + " · " + counts + " · " + postsLabel + " · Alt+S board";
	const mediumTail = " · " + title + doneTag + " · " + counts + " · " + postsLabel;
	const compactTail = " · " + counts + " · #" + snapshot.head;

	for (const tail of [fullTail, mediumTail, compactTail]) {
		const candidate = prefix + theme.fg("dim", tail);
		if (visibleWidth(candidate) <= width) return candidate;
	}
	return truncateToWidth(prefix + theme.fg("dim", compactTail), width, "…");
}

/** Open the unified interactive Swarm board overlay in TUI mode, or notify
 * status in non-TUI modes. */
export async function openSwarmBoardOverlay(
	ctx: Pick<ExtensionContext, "mode" | "ui">,
	runtime: SubagentsPanelRuntime,
	controller: SwarmController,
): Promise<void> {
	if (!controller.isActive()) {
		ctx.ui.notify("Swarm mode is not active. Start one with /swarm <goal>.", "info");
		return;
	}
	await openSubagentsPanel(ctx, runtime, controller);
}
