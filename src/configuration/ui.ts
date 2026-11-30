/** Searchable model list for /subagents-setup, rendered inline like Pi's own selectors. */

import {
	Input, fuzzyFilter, truncateToWidth, visibleWidth,
	type Component, type Focusable, type KeybindingsManager, type TUI,
} from "@earendil-works/pi-tui";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { ModelPickerItem } from "./models.ts";

type PickerContext = Pick<ExtensionCommandContext, "ui">;
const PAGE_SIZE = 10;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/** Input owns Unicode editing, paste, and the IME cursor; arrows and paging move the list. */
class Picker implements Component, Focusable {
	private _focused = false;
	private cursor = 0;
	private inBracketedPaste = false;
	private filtered: ModelPickerItem[];
	private readonly search = new Input({ prompt: "Search: ", placeholder: "type to filter" });

	private readonly items: ModelPickerItem[];
	private readonly title: string;
	private readonly hint: string;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keys: KeybindingsManager;
	private readonly done: (value: string | undefined) => void;

	constructor(
		items: ModelPickerItem[], title: string, hint: string, tui: TUI, theme: Theme,
		keys: KeybindingsManager, done: (value: string | undefined) => void,
	) {
		this.items = items;
		this.title = title;
		this.hint = hint;
		this.tui = tui;
		this.theme = theme;
		this.keys = keys;
		this.done = done;
		this.filtered = items;
		this.cursor = Math.max(0, items.findIndex((item) => item.saved));
	}

	get focused(): boolean { return this._focused; }
	set focused(value: boolean) {
		this._focused = value;
		this.search.focused = value;
	}

	render(width: number): string[] {
		if (width <= 0) return [];
		const theme = this.theme;
		const dim = (text: string) => theme.fg("dim", text);
		const fit = (line: string) => truncateToWidth(line, width, "…");
		const border = theme.fg("border", "─".repeat(width));
		const lines = [border, fit(theme.fg("accent", theme.bold(this.title)))];
		if (this.hint) lines.push(fit(dim(this.hint)));
		lines.push(...this.search.render(width).map(fit));

		const start = Math.max(0, Math.min(this.cursor - Math.floor(PAGE_SIZE / 2), this.filtered.length - PAGE_SIZE));
		const visible = this.filtered.slice(start, start + PAGE_SIZE);
		if (!visible.length) lines.push(dim(fit("  No matches. Clear or change the search.")));
		for (const [index, item] of visible.entries()) {
			const candidateSuffix = item.saved ? " (current)" : "";
			// Drop the saved suffix on very narrow terminals rather than crushing the label to nothing.
			const suffix = candidateSuffix && width - 2 - visibleWidth(candidateSuffix) >= 6 ? candidateSuffix : "";
			const label = truncateToWidth(item.label, Math.max(0, width - 2 - visibleWidth(suffix)), "…") + suffix;
			lines.push(fit(start + index === this.cursor ? theme.fg("accent", "› " + theme.bold(label)) : "  " + label));
		}
		const count = this.filtered.length ? `${this.cursor + 1}/${this.filtered.length}` : "0/0";
		lines.push(fit(dim(`${count} · ↑↓ move · PgUp/PgDn page · Enter select · Esc back`)), border);
		return lines;
	}

	handleInput(data: string): void {
		const startIdx = data.lastIndexOf(BRACKETED_PASTE_START);
		const endIdx = data.lastIndexOf(BRACKETED_PASTE_END);
		if (this.inBracketedPaste || startIdx !== -1) {
			if (startIdx > endIdx) this.inBracketedPaste = true;
			else if (endIdx !== -1) this.inBracketedPaste = false;
			this.forwardToSearch(data);
			this.tui.requestRender();
			return;
		}
		const kb = this.keys;
		const count = this.filtered.length;
		if (kb.matches(data, "tui.select.cancel")) {
			this.done(undefined);
			return;
		}
		if (kb.matches(data, "tui.select.confirm")) {
			const item = this.filtered[this.cursor];
			if (item) this.done(item.value);
			return;
		}
		if (kb.matches(data, "tui.select.up")) {
			if (count) this.cursor = (this.cursor - 1 + count) % count;
		} else if (kb.matches(data, "tui.select.down")) {
			if (count) this.cursor = (this.cursor + 1) % count;
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.cursor = Math.max(0, this.cursor - PAGE_SIZE);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.cursor = Math.max(0, Math.min(count - 1, this.cursor + PAGE_SIZE));
		} else {
			this.forwardToSearch(data);
		}
		this.tui.requestRender();
	}

	private forwardToSearch(data: string): void {
		const before = this.search.getValue();
		this.search.handleInput(data);
		const query = this.search.getValue().trim();
		if (before.trim() !== query) {
			// Match against visible labels only so sentinel values (e.g. __current_main_model__) never leak into search.
			this.filtered = query ? fuzzyFilter(this.items, query, (item) => item.label) : this.items;
			this.cursor = 0;
		}
	}

	invalidate(): void { this.search.invalidate(); }
}

/** Single-select list with type-to-filter and paging. Esc resolves undefined. Callers check for the TUI. */
export function promptSelectOne(ctx: PickerContext, title: string, hint: string, items: ModelPickerItem[]): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>(
		(tui, theme, keys, done) => new Picker(items, title, hint, tui, theme, keys, done),
		{ blocked: { kind: "question", message: title } },
	);
}
