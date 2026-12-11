/** Active-runs widget, Swarm summary header, idle-Esc editor hook, and session-start announcements. */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CustomEditor, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type EditorComponent } from "@earendil-works/pi-tui";
import { BUILTIN_AGENT_NAMES, VERIFIER_FOLLOW_MAIN, availableModelsInScope, findModelByRef, loadConfig, unavailableModelHint } from "../core/config.ts";
import { createTickTimer, formatElapsed, formatTaskSummary, isRunActiveStatus, monitor, retainedBadge, RUN_STATE_ORDER, runIconStatus, runLabel, runPriority, splitRow, statusIcon, statusLabel, type RunView } from "../core/monitor.ts";
import { announceRecoveryRecords } from "../storage/cleanup.ts";
import { ensureSafeSubagentsRoot, errorMessage } from "../storage/fs.ts";
import { countSwarmMemberStates } from "../swarm/board.ts";
import { ensureDefaultConfig } from "./setup.ts";

const WIDGET_ID = "pi-subagents", SEP = " · ", PKG_URL = new URL("../../package.json", import.meta.url);
export const MAX_VISIBLE_WIDGET_TASKS = 4;
export interface SwarmWidgetSnapshot { active: boolean; title: string; done?: boolean; head: number; members: readonly { state: string }[] }
export interface SwarmWidgetSource { getSnapshot(): SwarmWidgetSnapshot; subscribe(cb: () => void): () => void }
export type IdleEscapeContext = Pick<ExtensionContext, "mode" | "isIdle"> & { ui: Pick<ExtensionContext["ui"], "setEditorComponent"> & Partial<Pick<ExtensionContext["ui"], "getEditorComponent">> };
export type IdleEscapeHandler = (editor: EditorComponent) => boolean;
type EscapableEditor = EditorComponent & { onEscape?: () => void; isShowingAutocomplete?: () => boolean };
type ThemeColor = "error" | "warning" | "accent" | "success" | "dim";
let swarmWidgetSource: SwarmWidgetSource | undefined;
const swarmSourceListeners = new Set<() => void>(), installedEscapeUis = new WeakSet<object>();
export function setSwarmWidgetSource(source: SwarmWidgetSource | undefined): void {
	swarmWidgetSource = source;
	for (const listener of [...swarmSourceListeners]) try { listener(); } catch { /* ignore */ }
}
/** Shared right-column telemetry formatter for widget rows and Alt+S panel run rows. */
export function formatRightTelemetry({ model, thinking, state, elapsed }: { model?: string; thinking?: string; state: string; elapsed: string }, { width, minWideWidth = 60, maxRight = width - Math.min(28, Math.ceil(width / 2)) - 2, narrowFallback, theme, stateColor = "dim" }: { width: number; minWideWidth?: number; maxRight?: number; narrowFallback?: "elapsed" | "tail"; theme?: Theme; stateColor?: ThemeColor }): string {
	const fg = (c: ThemeColor, s: string) => (theme && s ? theme.fg(c, s) : s), sep = fg("dim", SEP);
	const plainTail = [state, elapsed].filter(Boolean).join(SEP), tail = [fg(stateColor, state), fg("dim", elapsed)].filter(Boolean).join(sep);
	if (width < minWideWidth) return narrowFallback === "tail" ? (visibleWidth(plainTail) <= Math.floor(width * 0.45) ? tail : (fg("dim", elapsed) || fg(stateColor, state))) : fg("dim", elapsed);
	for (const group of [[model, thinking && `think:${thinking}`], [model], []]) {
		const meta = group.filter((v): v is string => Boolean(v));
		if (visibleWidth([...meta, ...(plainTail ? [plainTail] : [])].join(SEP)) <= maxRight) return [meta.length ? fg("dim", meta.join(SEP)) : "", tail].filter(Boolean).join(sep);
	}
	return tail;
}

/** One-line Swarm header rendered above the subagents widget. */
export function formatSwarmWidgetSummary(s: SwarmWidgetSnapshot, theme: Theme, width: number): string {
	if (width <= 0) return "";
	const { working, waiting, failed } = countSwarmMemberStates(s.members);
	const counts = `${working} working · ${waiting} waiting${failed > 0 ? ` · ${failed} failed` : ""}`, raw = s.title.trim(), posts = `#${s.head} post${s.head === 1 ? "" : "s"}`;
	const lead = `${raw && raw.toLowerCase() !== "swarm" ? ` · ${formatTaskSummary(raw, 28, false)}` : ""}${s.done ? " [done]" : ""} · ${counts}`, prefix = theme.fg("accent", theme.bold("Swarm"));
	const tails = [`${lead} · ${posts} · Alt+S board`, `${lead} · ${posts}`, ` · ${counts} · #${s.head}`];
	return tails.map((t) => prefix + theme.fg("dim", t)).find((c) => visibleWidth(c) <= width) ?? truncateToWidth(prefix + theme.fg("dim", tails[2]!), width, "…");
}

function detailLine(run: RunView, theme: Theme, width: number): string | undefined {
	const badge = retainedBadge(run);
	if (!run.activity) return badge && visibleWidth(badge) <= width - 4 ? theme.fg("dim", "    " + badge) : undefined;
	const fit = (max: number) => "↳ " + formatTaskSummary(run.activity!, max, false), budget = Math.max(1, width - 6 - (badge ? visibleWidth(badge) + SEP.length : 0));
	let line = fit(Math.max(1, width - 6));
	if (badge && visibleWidth(line + SEP + badge) <= width - 4) line += SEP + badge;
	else if (badge && budget >= 16 && visibleWidth(fit(budget) + SEP + badge) <= width - 4) line = fit(budget) + SEP + badge;
	return theme.fg("dim", "    " + line);
}

export function formatSubagentWidgetLines(runs: readonly RunView[], theme: Theme, width: number, now = Date.now(), swarmSnapshot?: SwarmWidgetSnapshot): string[] {
	if (width <= 0) return [];
	const visible = runs.filter((r) => isRunActiveStatus(r.status) || r.status === "failed");
	const swarmHeader = swarmSnapshot?.active ? formatSwarmWidgetSummary(swarmSnapshot, theme, width) : undefined;
	if (!visible.length) return swarmHeader ? [swarmHeader] : [];
	const rows = visible.map((run) => {
		const state = statusLabel(run), narrowState = width < 60 && state !== "running" ? SEP + state : "";
		const label = run.label ?? runLabel(run.task, { maxWidth: Math.max(1, width - 18), cwd: run.cwd });
		const left = `${statusIcon(runIconStatus(run), theme)} ${theme.fg("dim", "#" + run.id)} ${run.explicitLabel ? "swarm" : run.agent}${narrowState}${SEP}${label}`;
		const right = formatRightTelemetry({ model: run.model, thinking: run.thinking, state, elapsed: formatElapsed(run, now) }, { width });
		return { primary: splitRow(left, right && theme.fg("dim", right), width, Math.min(28, Math.ceil(width / 2))), detail: detailLine(run, theme, width), state, priority: runPriority(run.status) };
	});
	const counts = RUN_STATE_ORDER.map((s) => [s, rows.filter((r) => r.state === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`).join(SEP);
	const base = theme.bold("Subagents") + theme.fg("dim", "  " + counts), hinted = base + theme.fg("dim", SEP + "Alt+S");
	const ordered = [...rows].sort((a, b) => a.priority - b.priority).slice(0, MAX_VISIBLE_WIDGET_TASKS);
	const lines = [swarmHeader ?? (visibleWidth(hinted) <= width ? hinted : base), ...ordered.flatMap((r) => (r.detail ? [r.primary, r.detail] : [r.primary]))];
	if (rows.length > ordered.length) lines.push(theme.fg("dim", `… +${rows.length - ordered.length} task${rows.length - ordered.length === 1 ? "" : "s"}`));
	return lines.slice(0, 10).map((line) => truncateToWidth(line, width, "…"));
}

export function installActiveRunsWidget(ctx: Pick<ExtensionContext, "mode" | "ui">): void {
	if (ctx.mode !== "tui") return;
	ctx.ui.setWidget(WIDGET_ID, (tui, theme) => {
		let disposed = false, cache: { width: number; lines: readonly string[] } | undefined, unsubSwarm: (() => void) | undefined;
		const invalidate = () => { cache = undefined; }, ticker = createTickTimer(monitor, () => { invalidate(); tui.requestRender(); });
		const onUpdate = () => { if (!disposed) { invalidate(); ticker.sync(); tui.requestRender(); } };
		const unsubMonitor = monitor.subscribe(onUpdate), bindSwarm = () => { unsubSwarm?.(); unsubSwarm = swarmWidgetSource?.subscribe(onUpdate); onUpdate(); };
		unsubSwarm = swarmWidgetSource?.subscribe(onUpdate); swarmSourceListeners.add(bindSwarm); ticker.sync();
		return {
			render: (w: number) => cache?.width === w ? cache.lines : (cache = { width: w, lines: formatSubagentWidgetLines(monitor.getRuns(), theme, w, Date.now(), swarmWidgetSource?.getSnapshot()) }).lines,
			invalidate, dispose() { disposed = true; invalidate(); unsubMonitor(); unsubSwarm?.(); ticker.stop(); swarmSourceListeners.delete(bindSwarm); unsubSwarm = undefined; },
		};
	}, { placement: "aboveEditor" });
}
export const clearActiveRunsWidget = (ctx: Pick<ExtensionContext, "mode" | "ui">): void => { if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_ID, undefined); };

/** Chain the TUI editor so Escape interrupts active Swarm/subagent runs when the parent turn is idle. */
export function installIdleEscapeHook(ctx: IdleEscapeContext, onIdleInterrupt: IdleEscapeHandler): void {
	if (ctx.mode !== "tui" || typeof ctx.ui.setEditorComponent !== "function" || installedEscapeUis.has(ctx.ui)) return;
	installedEscapeUis.add(ctx.ui);
	const prev = ctx.ui.getEditorComponent?.(), canInterrupt = (ed: EditorComponent) => ctx.isIdle() && !(ed.getText?.() ?? "").trimStart().startsWith("!");
	ctx.ui.setEditorComponent((tui, theme, keybindings) => {
		const editor = (prev ? prev(tui, theme, keybindings) : new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true })) as EscapableEditor;
		const origHandleInput = editor.handleInput?.bind(editor);
		let wrapped: (() => void) | undefined;
		editor.handleInput = (data: string) => {
			if (typeof editor.onEscape === "function" && editor.onEscape !== wrapped) {
				const origEscape = editor.onEscape;
				wrapped = () => { if (canInterrupt(editor) && onIdleInterrupt(editor)) return; origEscape(); };
				editor.onEscape = wrapped;
			}
			if (!wrapped && keybindings.matches(data, "app.interrupt") && !editor.isShowingAutocomplete?.() && canInterrupt(editor) && onIdleInterrupt(editor)) return;
			origHandleInput?.(data);
		};
		return editor;
	});
}

/** Notify once per installed version; marker stays in managed storage and failed writes stay silent. */
export async function announceVersionOnce(ctx: Pick<ExtensionContext, "ui">, configPath: string): Promise<void> {
	let version: unknown;
	try {
		version = (JSON.parse(await readFile(fileURLToPath(PKG_URL), "utf8")) as { version?: unknown }).version;
		if (typeof version !== "string" || !version) return;
		const file = join(ensureSafeSubagentsRoot(configPath), "last-announced-version.txt");
		if ((await readFile(file, "utf8").catch(() => "")).trim() === version) return;
		await writeFile(file, version, "utf8");
	} catch { return; }
	ctx.ui.notify(`pi-subagents ${version} is new here. Try Swarm mode for big jobs: /swarm <goal> — named workers plus a nitpicking verifier that reviews their work.`, "info");
}

export function registerAnnouncements(pi: ExtensionAPI, runtime: { configPath: string }, options: { waitForStartup?: () => Promise<void>; onIdleInterrupt?: (ctx: ExtensionContext, editor: EditorComponent) => boolean } = {}): void {
	pi.on("session_start", async (_event, ctx) => {
		// The widget and idle-Esc hook do not depend on startup config, announcements, or cleanup, so install them before awaiting those.
		installActiveRunsWidget(ctx);
		if (options.onIdleInterrupt) installIdleEscapeHook(ctx, (ed) => options.onIdleInterrupt!(ctx, ed));
		const checkModels = ensureDefaultConfig(ctx, runtime.configPath).then(async () => {
			let config;
			try { config = await loadConfig(runtime.configPath); } catch (e) { ctx.ui.notify(`pi-subagents: ${errorMessage(e)} Dispatch is paused until fixed.`, "warning"); return; }
			try {
				const modelCtx = { model: ctx.model, modelRegistry: ctx.modelRegistry, scopedModels: ctx.scopedModels ?? [] }, models = availableModelsInScope(modelCtx), v = config.verifier?.model;
				for (const [role, ref, scope] of [...BUILTIN_AGENT_NAMES.map((r) => [r, config[r].model, "this role"] as const), ["verifier", v === VERIFIER_FOLLOW_MAIN ? undefined : v, "Swarm verifier"] as const])
					if (ref && !findModelByRef(models, ref)) ctx.ui.notify(`pi-subagents: ${role} model ${ref} is unavailable. Its setting is preserved and dispatch is paused for ${scope} — ${unavailableModelHint(ref, modelCtx)}`, "warning");
			} catch { /* non-fatal */ }
		});
		await Promise.all([checkModels, announceVersionOnce(ctx, runtime.configPath), (options.waitForStartup?.() ?? Promise.resolve()).then(() => announceRecoveryRecords(runtime.configPath, ctx).catch((e) => ctx.ui.notify(`pi-subagents: recovery inspection failed; continuing startup: ${errorMessage(e)}`, "warning")))]);
	});
	pi.on("session_compact_failed", async (event, ctx) => {
		if (event.aborted && !event.errorMessage) return;
		const d = event.errorMessage ? `: ${event.errorMessage}` : "";
		ctx.ui.notify(event.willRetry ? `pi-subagents: session compaction failed${d} — retrying automatically.` : `pi-subagents: session compaction failed${d}. Long threads may hit context limits soon; run /compact to retry or trim old results.`, event.willRetry ? "warning" : "error");
	});
}
