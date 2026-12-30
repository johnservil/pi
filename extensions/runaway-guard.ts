// runaway-guard: a reply that has turned into blank characters is cut while it streams, and a
// report of rejected tool arguments is kept short.
//
// What happened, seven times in one session from December 13 to 16, 2026 (openai/gpt-6.3-astra
// through OpenRouter; four `codemode` calls and three `edit` calls): the JSON of a tool call
// ended early, and from there the model wrote blank characters and nothing else, up to its
// ceiling of 128,000 output tokens unless someone stopped it. In the two calls looked at closely
// a quote inside the JSON string lacked its backslash. A call held 1 to 12.9 MB of blanks; the
// seven took 2 h 21 min, and the five that ran to the ceiling cost $31.63. Pi refused each call
// and repeated all of its text in the error it returns to the model (parseToolCallArguments in
// packages/ai/src/utils/json-parse.ts). Twice on December 16 the next request then carried over
// 12 MB of text; the provider takes 8 MB and answered `400: The total text input size exceeds
// 8 MB`.
//
// Two layers. Either one alone prevents that error; the first also saves the half hour.
//
// 1. While a reply streams. For each block (text, reasoning, the arguments of a tool call) the
//    guard counts blank characters in a row (space, tab, CR, LF), and for arguments their length.
//    At RUN_LIMIT blanks in a row, or past ARGUMENTS_LIMIT characters of arguments, it aborts the
//    reply. Pi leaves an aborted reply out of later requests, so when the run has ended the guard
//    tells the model what was cut and how the block read before the blanks, and the work goes on.
//    It does so at most MAX_IN_A_ROW times running; a reply that ends by itself resets the count.
// 2. When a message is finalized. A report of rejected arguments longer than MAX_ECHO bytes is
//    shortened to the parser's complaint, the size, and the first and last KEEP characters of
//    what the model sent, without its trailing blanks. The call stays rejected.
//
// Limits. A block that needs RUN_LIMIT blanks in a row has to be made another way, for example
// by a script. In the terminal UI the abort is the one Escape makes: messages waiting in the
// queue go back to the editor. A provider that delivers a whole block in one piece gives layer 1
// nothing to cut short, and layer 2 still applies.
//
// To install: copy this file to ~/.pi/agent/extensions/ and run /reload. Every use is logged in
// ~/.pi/agent/runaway-guard.log. Tests, beside this file in the ops repository's pi/ directory:
// node test-runaway-guard.mjs (stand-ins for Pi) and node test-runaway-guard-e2e.mjs (the Pi on
// the PATH against a local endpoint). node scan-runaway-guard.mjs SESSION.jsonl lists the blocks
// of a recorded session that layer 1 would cut.
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const RUN_LIMIT = 8192; // blank characters in a row, in any block
export const ARGUMENTS_LIMIT = 262144; // characters in the arguments of one tool call
export const MAX_IN_A_ROW = 3; // cuts running, after which the guard no longer asks the model to go on
export const MAX_ECHO = 8192; // bytes: a report of rejected arguments this short is left as it is
export const KEEP = 2048; // characters kept from each end of longer rejected arguments
export const TAIL = 200; // characters shown to the model of how the block read before the blanks
export const MARKER = "\n\nReceived arguments:\n"; // Pi puts the rejected text after this line
const VERSION = 1;

// `before` is the end of the block up to its last character that is not blank; `pending` is the
// blanks since then. Both hold TAIL characters at most.
export type Block = { chars: number; run: number; before: string; pending: string };
export type Cut = {
	why: "blanks" | "size";
	kind: "arguments" | "text" | "reasoning";
	tool?: string;
	chars: number;
	before: string;
};

export const newBlock = (): Block => ({ chars: 0, run: 0, before: "", pending: "" });
const isBlank = (code: number) => code === 32 || code === 9 || code === 10 || code === 13;
const count = (n: number) => n.toLocaleString("en-US");
// A slice may end between the two halves of a character outside the basic plane.
const whole = (text: string): string => {
	const fix = (text as unknown as { toWellFormed?: () => string }).toWellFormed;
	return typeof fix === "function" ? fix.call(text) : text;
};

/**
 * Takes the next piece of a block as it streams. Returns why the block must be cut, if it must:
 * "blanks" at RUN_LIMIT blank characters in a row, "size" once arguments pass ARGUMENTS_LIMIT.
 * The answer does not depend on where the pieces were divided.
 */
export function feed(block: Block, piece: string, isArguments: boolean): Cut["why"] | undefined {
	let run = block.run;
	let solidEnd = 0; // one past the last character of `piece` that is not blank
	let taken = piece.length;
	let why: Cut["why"] | undefined;
	for (let i = 0; i < piece.length; i++) {
		if (!isBlank(piece.charCodeAt(i))) {
			run = 0;
			solidEnd = i + 1;
		} else if (++run >= RUN_LIMIT) {
			why = "blanks";
			taken = i + 1;
			break;
		}
	}
	if (solidEnd > 0) {
		block.before = (block.before + block.pending + piece.slice(0, solidEnd)).slice(-TAIL);
		block.pending = piece.slice(solidEnd, taken).slice(-TAIL);
	} else {
		block.pending = (block.pending + piece.slice(0, taken)).slice(-TAIL);
	}
	block.run = run;
	block.chars += taken;
	if (!why && isArguments && block.chars > ARGUMENTS_LIMIT) why = "size";
	return why;
}

/** A report of rejected arguments, shortened if it is longer than MAX_ECHO bytes. */
export function brief(report: string): string {
	const at = report.indexOf(MARKER);
	if (at < 0 || Buffer.byteLength(report, "utf8") <= MAX_ECHO) return report;
	const complaint = whole(report.slice(0, Math.min(at, 1024)));
	const sent = report.slice(at + MARKER.length);
	const body = sent.trimEnd();
	const blanks = sent.length - body.length;
	const shown =
		body.length <= 2 * KEEP
			? body
			: `${whole(body.slice(0, KEEP))}\n[... ${count(body.length - 2 * KEEP)} characters left out ...]\n${whole(body.slice(-KEEP))}`;
	const size = `${count(sent.length)} characters${blanks > 0 ? `, the last ${count(blanks)} of them blank and left out` : ""}`;
	return `${complaint}\n\nReceived arguments (${size}; the tool did not run):\n${shown}`;
}

const describe = (cut: Cut): string => {
	const where =
		cut.kind === "arguments" ? `the arguments of ${cut.tool ? `a \`${cut.tool}\` call` : "a tool call"}` : `its ${cut.kind}`;
	const what =
		cut.why === "blanks" ? `${count(RUN_LIMIT)} blank characters in a row` : `more than ${count(ARGUMENTS_LIMIT)} characters`;
	return `${what} in ${where}`;
};

/** What the model is told after a cut. Pi left the cut reply out, so this is all it sees of it. */
export function notice(cut: Cut): string {
	const parts = [
		`[runaway-guard] Automatic notice, not from the user: your last reply was cut off at ${describe(cut)}. ` +
			"The reply was dropped whole and nothing in it ran, including any earlier call in the same reply.",
	];
	if (cut.before) parts.push(`Before ${cut.why === "blanks" ? "the blanks" : "the cut"} that block read:`, cut.before);
	if (cut.kind !== "arguments") parts.push("Go on from where the work stood.");
	else if (cut.why === "size") parts.push("Make the call again in smaller parts.");
	else
		parts.push(
			"Blanks like these have followed a quote that ended the JSON string early. Make the call again. " +
				"If it needs quotes inside quotes, write the script to a file first and run the file.",
		);
	return parts.join("\n\n");
}

type Part = { type: string; text?: string; name?: string; argumentsError?: string };
type Message = { role: string; content?: Part[] | string; stopReason?: string; isError?: boolean };
type StreamEvent = { type: string; contentIndex?: number; delta?: string };

export default function (pi: ExtensionAPI) {
	const blocks = new Map<number, Block>();
	let cut: Cut | undefined; // set from the abort this guard made until that run has ended
	let inARow = 0;

	const log = (ctx: { sessionManager?: { getSessionId(): string } } | undefined, line: string) => {
		try {
			let id = "?";
			try {
				id = ctx?.sessionManager?.getSessionId() ?? "?";
			} catch {
				// The line is still worth writing without the id.
			}
			const dir = process.env.RUNAWAY_GUARD_DIR ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
			appendFileSync(join(dir, "runaway-guard.log"), `${new Date().toISOString()} ${id} ${line}\n`);
		} catch {
			// A log that cannot be written must not stop the session.
		}
	};

	pi.on("session_start", (event, ctx) => {
		const reason = (event as { reason?: string }).reason ?? "start";
		log(ctx, `loaded version ${VERSION} (${reason}): cut at ${RUN_LIMIT} blanks in a row or ${ARGUMENTS_LIMIT} characters of arguments`);
	});

	// Layer 1.
	pi.on("message_update", (event, ctx) => {
		if (cut) return;
		const e = (event as { assistantMessageEvent?: StreamEvent }).assistantMessageEvent;
		if (!e || typeof e.type !== "string") return;
		if (e.type === "start") {
			blocks.clear();
			return;
		}
		if (typeof e.contentIndex !== "number") return;
		if (e.type.endsWith("_start")) {
			blocks.set(e.contentIndex, newBlock());
			return;
		}
		if (!e.type.endsWith("_delta") || typeof e.delta !== "string" || e.delta.length === 0) return;
		let block = blocks.get(e.contentIndex);
		if (!block) blocks.set(e.contentIndex, (block = newBlock()));
		const isArguments = e.type === "toolcall_delta";
		const why = feed(block, e.delta, isArguments);
		if (!why) return;
		const content = (event as { message?: Message }).message?.content;
		const part = Array.isArray(content) ? content[e.contentIndex] : undefined;
		cut = {
			why,
			kind: isArguments ? "arguments" : e.type === "text_delta" ? "text" : "reasoning",
			tool: isArguments ? part?.name : undefined,
			chars: block.chars,
			before: block.before,
		};
		log(ctx, `cut after ${count(cut.chars)} characters of the block: ${describe(cut)}`);
		if (ctx.hasUI) ctx.ui.notify(`runaway-guard: ${describe(cut)}; the reply is cut`, "warning");
		ctx.abort();
	});

	pi.on("agent_settled", (event, ctx) => {
		const was = cut;
		cut = undefined;
		blocks.clear();
		if (!was) return;
		if (!(event as { aborted?: boolean }).aborted) {
			log(ctx, "the reply ended before the abort took effect; no notice sent");
			return;
		}
		if (inARow >= MAX_IN_A_ROW) {
			log(ctx, `${inARow} cuts in a row: the run is left stopped`);
			if (ctx.hasUI) ctx.ui.notify(`runaway-guard: ${inARow} replies in a row were cut; the run is left stopped`, "error");
			return;
		}
		inARow += 1;
		try {
			if (ctx.isIdle()) pi.sendUserMessage(notice(was));
			else pi.sendUserMessage(notice(was), { deliverAs: "followUp" });
			log(ctx, `notice sent (${inARow} of ${MAX_IN_A_ROW} in a row)`);
		} catch (error) {
			log(ctx, `could not send the notice: ${error}`);
		}
	});

	// Layer 2, and the bookkeeping of layer 1.
	pi.on("message_end", (event, ctx) => {
		const message = (event as { message: Message }).message;
		if (message.role === "assistant") {
			blocks.clear();
			if (!cut && message.stopReason !== "aborted" && message.stopReason !== "error") inARow = 0;
			if (!Array.isArray(message.content)) return;
			let shortened = 0;
			const content = message.content.map((part) => {
				if (part.type !== "toolCall" || typeof part.argumentsError !== "string") return part;
				const argumentsError = brief(part.argumentsError);
				if (argumentsError === part.argumentsError) return part;
				shortened += part.argumentsError.length - argumentsError.length;
				return { ...part, argumentsError };
			});
			if (shortened === 0) return;
			log(ctx, `rejected arguments: the report is ${count(shortened)} characters shorter`);
			return { message: { ...message, content } as never };
		}
		if (message.role !== "toolResult" || !message.isError || !Array.isArray(message.content) || message.content.length !== 1) return;
		const part = message.content[0];
		if (part.type !== "text" || typeof part.text !== "string") return;
		if (!/^(Invalid arguments|Validation failed) for tool "/.test(part.text)) return;
		const text = brief(part.text);
		if (text === part.text) return;
		log(ctx, `tool error: the report of rejected arguments is ${count(part.text.length - text.length)} characters shorter`);
		return { message: { ...message, content: [{ ...part, text }] } as never };
	});
}
