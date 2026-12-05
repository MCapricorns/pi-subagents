import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatTaskSummary } from "../presentation/monitor.ts";
import { openSubagentsPanel, type SubagentsPanelRuntime } from "../presentation/panel-ui.ts";
import { countSwarmMemberStates } from "./board.ts";
import type { SwarmController, SwarmSnapshot } from "./controller.ts";

/** One-line Swarm header rendered above the subagents widget. */
export function formatSwarmWidgetSummary(snapshot: SwarmSnapshot, theme: Theme, width: number): string {
	if (width <= 0) return "";
	const { working, waiting, failed } = countSwarmMemberStates(snapshot.members);
	const counts = `${working} working · ${waiting} waiting${failed > 0 ? ` · ${failed} failed` : ""}`;
	const raw = snapshot.title.trim();
	const lead = `${raw && raw.toLowerCase() !== "swarm" ? ` · ${formatTaskSummary(raw, 28, false)}` : ""}${snapshot.done ? " [done]" : ""} · ${counts}`;
	const posts = `#${snapshot.head} post${snapshot.head === 1 ? "" : "s"}`;
	const prefix = theme.fg("accent", theme.bold("Swarm"));
	const tails = [`${lead} · ${posts} · Alt+S board`, `${lead} · ${posts}`, ` · ${counts} · #${snapshot.head}`];
	for (const tail of tails) {
		const candidate = prefix + theme.fg("dim", tail);
		if (visibleWidth(candidate) <= width) return candidate;
	}
	return truncateToWidth(prefix + theme.fg("dim", tails[2]!), width, "…");
}

export async function openSwarmBoardOverlay(ctx: Pick<ExtensionContext, "mode" | "ui">, runtime: SubagentsPanelRuntime, controller: SwarmController): Promise<void> {
	if (!controller.isActive()) return ctx.ui.notify("Swarm mode is not active. Start one with /swarm <goal>.", "info");
	await openSubagentsPanel(ctx, runtime, controller);
}
