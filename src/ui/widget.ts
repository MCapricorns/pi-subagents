/** Active-runs widget, idle-Esc editor hook, and session-start announcements. */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CustomEditor, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type EditorComponent } from "@earendil-works/pi-tui";
import { FOLLOW_WORKER_MODEL, describeRoleModels, loadConfig } from "../core/config.ts";
import { createTickTimer, formatElapsed, formatTaskSummary, isRunActiveStatus, monitor, retainedBadge, RUN_STATE_ORDER, runIconStatus, runLabel, runPriority, splitRow, statusIcon, statusLabel, type RunView } from "../core/monitor.ts";
import { announceRecoveryRecords } from "../storage/cleanup.ts";
import { ensureSafeSubagentsRoot, errorMessage } from "../storage/fs.ts";
import { ensureDefaultConfig } from "./setup.ts";

const WIDGET_ID = "pi-subagents", SEP = " · ", PKG_URL = new URL("../../package.json", import.meta.url);
export const MAX_VISIBLE_WIDGET_TASKS = 4;
export type IdleEscapeContext = Pick<ExtensionContext, "mode" | "isIdle"> & { ui: Pick<ExtensionContext["ui"], "setEditorComponent"> & Partial<Pick<ExtensionContext["ui"], "getEditorComponent">> };
export type IdleEscapeHandler = (editor: EditorComponent) => boolean;
type EscapableEditor = EditorComponent & { onEscape?: () => void; isShowingAutocomplete?: () => boolean };
type ThemeColor = "error" | "warning" | "accent" | "success" | "dim";
const installedEscapeUis = new WeakSet<object>();
/** A run row names a model by the last segment of its `provider/model-id` reference (`muse-ember-1.1`, not `magpie/zenmux-builder/meta/muse-ember-1.1`); the detail view and receipts keep the full reference. */
const modelDisplayName = (ref?: string): string | undefined => ref?.split("/").filter(Boolean).at(-1)?.trim() || undefined;
/** Shared right-column telemetry formatter for widget rows and Alt+S panel run rows. */
export function formatRightTelemetry({ model: ref, thinking, state, elapsed }: { model?: string; thinking?: string; state: string; elapsed: string }, { width, minWideWidth = 60, maxRight = width - Math.min(28, Math.ceil(width / 2)) - 2, narrowFallback, theme, stateColor = "dim" }: { width: number; minWideWidth?: number; maxRight?: number; narrowFallback?: "elapsed" | "tail"; theme?: Theme; stateColor?: ThemeColor }): string {
	const model = modelDisplayName(ref);
	const fg = (c: ThemeColor, s: string) => (theme && s ? theme.fg(c, s) : s), sep = fg("dim", SEP);
	const plainTail = [state, elapsed].filter(Boolean).join(SEP), tail = [fg(stateColor, state), fg("dim", elapsed)].filter(Boolean).join(sep);
	if (width < minWideWidth) return narrowFallback === "tail" ? (visibleWidth(plainTail) <= Math.floor(width * 0.45) ? tail : (fg("dim", elapsed) || fg(stateColor, state))) : fg("dim", elapsed);
	for (const group of [[model, thinking && `think:${thinking}`], [model], []]) {
		const meta = group.filter((v): v is string => Boolean(v));
		if (visibleWidth([...meta, ...(plainTail ? [plainTail] : [])].join(SEP)) <= maxRight) return [meta.length ? fg("dim", meta.join(SEP)) : "", tail].filter(Boolean).join(sep);
	}
	return tail;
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

export function formatSubagentWidgetLines(runs: readonly RunView[], theme: Theme, width: number, now = Date.now()): string[] {
	if (width <= 0) return [];
	const visible = runs.filter((r) => isRunActiveStatus(r.status) || r.status === "failed");
	if (!visible.length) return [];
	const rows = visible.map((run) => {
		const state = statusLabel(run), narrowState = width < 60 && state !== "running" ? SEP + state : "";
		const label = run.label ?? runLabel(run.task, { maxWidth: Math.max(1, width - 18), cwd: run.cwd });
		const left = `${statusIcon(runIconStatus(run), theme)} ${theme.fg("dim", "#" + run.id)} ${run.agent}${narrowState}${SEP}${label}`;
		const right = formatRightTelemetry({ model: run.model, thinking: run.thinking, state, elapsed: formatElapsed(run, now) }, { width });
		return { primary: splitRow(left, right && theme.fg("dim", right), width, Math.min(28, Math.ceil(width / 2))), detail: detailLine(run, theme, width), state, priority: runPriority(run.status) };
	});
	const counts = RUN_STATE_ORDER.map((s) => [s, rows.filter((r) => r.state === s).length] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`).join(SEP);
	const base = theme.bold("Subagents") + theme.fg("dim", "  " + counts), hinted = base + theme.fg("dim", SEP + "Alt+S");
	const ordered = [...rows].sort((a, b) => a.priority - b.priority).slice(0, MAX_VISIBLE_WIDGET_TASKS);
	const lines = [visibleWidth(hinted) <= width ? hinted : base, ...ordered.flatMap((r) => (r.detail ? [r.primary, r.detail] : [r.primary]))];
	if (rows.length > ordered.length) lines.push(theme.fg("dim", `… +${rows.length - ordered.length} task${rows.length - ordered.length === 1 ? "" : "s"}`));
	return lines.slice(0, 10).map((line) => truncateToWidth(line, width, "…"));
}

export function installActiveRunsWidget(ctx: Pick<ExtensionContext, "mode" | "ui">): void {
	if (ctx.mode !== "tui") return;
	ctx.ui.setWidget(WIDGET_ID, (tui, theme) => {
		let disposed = false, cache: { width: number; lines: readonly string[] } | undefined;
		const invalidate = () => { cache = undefined; }, ticker = createTickTimer(monitor, () => { invalidate(); tui.requestRender(); });
		const onUpdate = () => { if (!disposed) { invalidate(); ticker.sync(); tui.requestRender(); } };
		const unsubMonitor = monitor.subscribe(onUpdate); ticker.sync();
		return {
			render: (w: number) => cache?.width === w ? cache.lines : (cache = { width: w, lines: formatSubagentWidgetLines(monitor.getRuns(), theme, w) }).lines,
			invalidate, dispose() { disposed = true; invalidate(); unsubMonitor(); ticker.stop(); },
		};
	}, { placement: "aboveEditor" });
}
export const clearActiveRunsWidget = (ctx: Pick<ExtensionContext, "mode" | "ui">): void => { if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_ID, undefined); };
/** Chain the TUI editor so Escape interrupts active subagent runs when the parent turn is idle. */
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
	ctx.ui.notify(`pi-subagents ${version} is new here. Press Alt+S to pick a model for a run, steer it, or start a new one.`, "info");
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
				const modelCtx = { model: ctx.model, modelRegistry: ctx.modelRegistry, scopedModels: ctx.scopedModels ?? [] }, entries = describeRoleModels(config, modelCtx);
				// The verifier inherits Worker's model by default, so Worker's outage pauses both: say so once instead of twice.
				const workerDown = config.verifier.model === FOLLOW_WORKER_MODEL && entries.find((e) => e.role === "worker")?.unavailable;
				for (const entry of entries) {
					if (!entry.unavailable || entry.inherited) continue;
					const inherits = entry.role === "worker" && workerDown ? " Verifier follows worker, so its dispatch is paused too." : "";
					ctx.ui.notify(`pi-subagents: ${entry.role} model ${entry.unavailableRef} is unavailable. Its setting is preserved and dispatch is paused for this role.${inherits} — ${entry.text.split(" — ").at(-1)}`, "warning");
				}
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
