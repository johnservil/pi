// A Gemini reply that goes on to write the next turn itself is cut where its own turn ended.
//
// What happens (google/gemini-4-neon through OpenRouter, November 22, 2026: 25 replies in 40 minutes of a
// long session, none in 24,464 other replies of that session): the model ends its reply and, in place of
// stopping, writes its chat template's next turn as plain text. A line `user`, a user message it invents
// (a CI result, a colleague's comment), a line `model`. Then it reasons about that message and calls
// tools, or stops and the provider reports MALFORMED_RESPONSE. Pi kept the invented text in the
// transcript and ran the tool calls made on its strength.
//
// The line `user` is where the model's own turn ended. This extension keeps what came before it and
// drops what came after, tool calls included, when the reply is finalized and before any tool runs.
// What it dropped stays in the session as a `turn-guard` entry, which the model never sees.
//
// The check: a line that is exactly `user`, outside fenced code, in the text of a reply from a model
// whose turns are named `user` and `model` (Gemini, Gemma).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Block = { type: string; text?: string; name?: string; [key: string]: unknown };
type Reply = { role: string; model?: string; content: Block[]; stopReason?: string; errorMessage?: string; [key: string]: unknown };

/**
 * Where `text` starts writing the next turn: the offset of a line that is exactly `user`, outside fenced
 * code; -1 if none.
 *
 * A fence opens with three or more backticks at the left margin and closes with a run at least as long.
 * A fence that opens indented (in a list item, as a rule) opens nothing here: its lines are indented with
 * it, so a line that is exactly `user` is none of them, and where such a fence is never closed the list
 * item ends at the first line at the margin. (The same rule as `findLeakedTurn` in the Pi fork's
 * packages/ai/src/utils/leaked-turn.ts.)
 */
export function leakStart(text: string): number {
	let fence = 0; // the length of the backtick run that opened the fence this line is in; 0 outside one
	let at = 0;
	for (const line of text.split("\n")) {
		if (fence > 0) {
			const closing = /^ {0,3}(`{3,})[ \t]*$/.exec(line);
			if (closing && closing[1].length >= fence) fence = 0;
		} else if (line === "user") return at;
		else fence = /^(`{3,})[^`]*$/.exec(line)?.[1].length ?? 0;
		at += line.length + 1;
	}
	return -1;
}

export const namesItsTurnsUserAndModel = (model: string | undefined) => /(^|[/_-])(gemini|gemma)/i.test(model ?? "");

/** `reply` without what follows its first leak, and what was dropped; null when it has no leak. */
export function cutLeak(reply: Reply): { reply: Reply; dropped: { text: string; blocks: string[] } } | null {
	if (reply.role !== "assistant" || !namesItsTurnsUserAndModel(reply.model)) return null;
	for (let i = 0; i < reply.content.length; i++) {
		const block = reply.content[i];
		if (block.type !== "text" || typeof block.text !== "string") continue;
		const at = leakStart(block.text);
		if (at < 0) continue;
		const kept = block.text.slice(0, at).trimEnd();
		const content = [...reply.content.slice(0, i), ...(kept ? [{ ...block, text: kept }] : [])];
		const cut: Reply = { ...reply, content };
		// The reply before the leak was whole: it ends as a reply does, unless the user aborted it.
		if (reply.stopReason !== "aborted") {
			cut.stopReason = content.some((b) => b.type === "toolCall") ? "toolUse" : "stop";
			delete cut.errorMessage;
		}
		const blocks = reply.content.slice(i + 1).map((b) => (b.type === "toolCall" ? `toolCall ${b.name}` : b.type));
		return { reply: cut, dropped: { text: block.text.slice(at), blocks } };
	}
	return null;
}

export default function (pi: ExtensionAPI) {
	let dropped: { text: string; blocks: string[] }[] = [];

	pi.on("message_end", (event, ctx) => {
		const result = cutLeak(event.message as unknown as Reply);
		if (!result) return;
		dropped.push(result.dropped);
		if (ctx.hasUI) {
			const calls = result.dropped.blocks.filter((b) => b.startsWith("toolCall")).length;
			ctx.ui.notify(
				`turn-guard: the model wrote the next turn itself; cut ${result.dropped.text.length} characters${calls ? ` and ${calls} tool call${calls > 1 ? "s" : ""}` : ""}`,
				"warning",
			);
		}
		return { message: result.reply as never };
	});

	// The record of what was cut, kept out of the model's context.
	pi.on("turn_end", (event) => {
		if (dropped.length === 0) return;
		const entries = dropped.map((data) => ({ type: "custom" as const, customType: "turn-guard", data }));
		dropped = [];
		return { entries: [...event.entries, ...entries] };
	});
}
