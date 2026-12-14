/** Child-only subagent extension exposing model-only `subagent_message` over the parent RPC bridge. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { optStr, reqStr, toolReply } from "../core/config.ts";
import type { ChildBridgeReply } from "./runner.ts";

export const CHILD_BRIDGE_PREFIX = "pi-subagents-bridge:";
export const CHILD_MESSAGING_TOOL_NAME = "subagent_message";
// Outlasts the parent's 10 s sibling steer acknowledgement so its precise delivery error reaches the child.
const BRIDGE_REPLY_TIMEOUT_MS = 15_000;

function parseBridgeReply(raw: string): ChildBridgeReply | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return undefined;
		const rec = parsed as Record<string, unknown>;
		if (typeof rec.ok !== "boolean" || typeof rec.text !== "string") return undefined;
		const details = rec.details && typeof rec.details === "object" && !Array.isArray(rec.details)
			? (rec.details as Record<string, unknown>)
			: undefined;
		return { ok: rec.ok, text: rec.text, ...(details ? { details } : {}) };
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI): void {
	const token = process.env.PI_SUBAGENT_BRIDGE_TOKEN?.trim();
	if (!token) return;

	pi.registerTool({
		name: CHILD_MESSAGING_TOOL_NAME,
		label: "Subagent Message",
		exposure: "model-only",
		executionMode: "sequential",
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		description: 'Non-blocking coordination bridge: message the parent main agent ("main") when you need mid-run direction, list live sibling subagent runs ("peers"), or steer a live sibling run ("#<id>"). Never use it for routine progress updates or your final result.',
		promptSnippet: 'Message main ("main"), list live sibling runs ("peers"), or message a live sibling ("#<id>")',
		parameters: Type.Object({
			to: reqStr('Target: "main" to message the parent main agent, "peers" to list live sibling subagent runs, or "#<id>" (e.g. "#2") to message a live sibling run.'),
			message: optStr('Concise question, blocker, or sibling coordination message (required unless to is "peers").'),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const to = params.to.trim();
			if (!to) return toolReply('Target "to" must be non-empty.', {}, true);
			const msg = params.message?.trim();
			if (to.toLowerCase() !== "peers" && !msg) {
				return toolReply('A non-empty "message" is required unless to is "peers".', {}, true);
			}
			const raw = await ctx.ui.input(
				CHILD_BRIDGE_PREFIX + token,
				JSON.stringify({ to, ...(msg ? { message: msg } : {}) }),
				{ signal, timeout: BRIDGE_REPLY_TIMEOUT_MS },
			);
			if (!raw) return toolReply("Parent messaging bridge did not respond.", {}, true);
			const parsed = parseBridgeReply(raw);
			if (!parsed) return toolReply("Parent messaging bridge returned an invalid response.", {}, true);
			return toolReply(parsed.text, parsed.details ?? {}, !parsed.ok);
		},
	});
}
