/** Searchable model list for /subagents-setup, rendered inline like Pi's own selectors. */

import { Input, fuzzyFilter, truncateToWidth, visibleWidth, type Component, type Focusable, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { ModelPickerItem } from "./models.ts";

const PAGE_SIZE = 10;
const PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";

function createPicker(
	items: ModelPickerItem[], title: string, hint: string, tui: TUI, theme: Theme, keys: KeybindingsManager,
	done: (value: string | undefined) => void,
): Component & Focusable {
	let focused = false, cursor = Math.max(0, items.findIndex((item) => item.saved)), inPaste = false;
	let filtered = items;
	const search = new Input({ prompt: "Search: ", placeholder: "type to filter" });
	const forwardToSearch = (data: string) => {
		const before = search.getValue().trim();
		search.handleInput(data);
		const query = search.getValue().trim();
		if (before !== query) { filtered = query ? fuzzyFilter(items, query, (item) => item.label) : items; cursor = 0; }
	};
	return {
		get focused() { return focused; },
		set focused(value: boolean) { focused = value; search.focused = value; },
		render(width: number): string[] {
			if (width <= 0) return [];
			const dim = (t: string) => theme.fg("dim", t), fit = (l: string) => truncateToWidth(l, width, "…");
			const border = theme.fg("border", "─".repeat(width));
			const lines = [border, fit(theme.fg("accent", theme.bold(title))), ...(hint ? [fit(dim(hint))] : []), ...search.render(width).map(fit)];
			const start = Math.max(0, Math.min(cursor - Math.floor(PAGE_SIZE / 2), filtered.length - PAGE_SIZE));
			const visible = filtered.slice(start, start + PAGE_SIZE);
			if (!visible.length) lines.push(dim(fit("  No matches. Clear or change the search.")));
			for (const [i, item] of visible.entries()) {
				const suffix = item.saved && width - 2 - visibleWidth(" (current)") >= 6 ? " (current)" : "";
				const label = truncateToWidth(item.label, Math.max(0, width - 2 - visibleWidth(suffix)), "…") + suffix;
				lines.push(fit(start + i === cursor ? theme.fg("accent", "› " + theme.bold(label)) : "  " + label));
			}
			const count = filtered.length ? `${cursor + 1}/${filtered.length}` : "0/0";
			lines.push(fit(dim(`${count} · ↑↓ move · PgUp/PgDn page · Enter select · Esc back`)), border);
			return lines;
		},
		handleInput(data: string): void {
			const s = data.lastIndexOf(PASTE_START), e = data.lastIndexOf(PASTE_END);
			if (inPaste || s !== -1) {
				if (s > e) inPaste = true; else if (e !== -1) inPaste = false;
				forwardToSearch(data); tui.requestRender(); return;
			}
			const n = filtered.length;
			if (keys.matches(data, "tui.select.cancel")) { done(undefined); return; }
			if (keys.matches(data, "tui.select.confirm")) { if (filtered[cursor]) done(filtered[cursor]!.value); return; }
			if (keys.matches(data, "tui.select.up")) { if (n) cursor = (cursor - 1 + n) % n; }
			else if (keys.matches(data, "tui.select.down")) { if (n) cursor = (cursor + 1) % n; }
			else if (keys.matches(data, "tui.select.pageUp")) cursor = Math.max(0, cursor - PAGE_SIZE);
			else if (keys.matches(data, "tui.select.pageDown")) cursor = Math.max(0, Math.min(n - 1, cursor + PAGE_SIZE));
			else forwardToSearch(data);
			tui.requestRender();
		},
		invalidate() { search.invalidate(); },
	};
}

export const promptSelectOne = (
	ctx: Pick<ExtensionCommandContext, "ui">, title: string, hint: string, items: ModelPickerItem[],
): Promise<string | undefined> => ctx.ui.custom<string | undefined>(
	(tui, theme, keys, done) => createPicker(items, title, hint, tui, theme, keys, done),
	{ blocked: { kind: "question", message: title } },
);
