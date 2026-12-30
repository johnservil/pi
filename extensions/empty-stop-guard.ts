// empty-stop-guard: when a model ends a turn with a reply that holds nothing (no text and no tool call: its
// reasoning alone, stop reason "stop"), Pi takes that for the end of the run, and the work halts in the middle with
// nothing said. Gemini 4 Neon did so four times in John's session on November 22, 2026, three of them right after
// a tool's result. This asks for one more model request, with a short
// notice the model reads, at most MAX_IN_A_ROW times running; a reply that holds anything resets the count.
//
// To install, copy this file to ~/.pi/agent/extensions/empty-stop-guard.ts and run /reload
// (or start Pi with -e PATH). Every use is logged in ~/wake/log/empty-stop-guard.log
// (or $WAKE_HOME/log/empty-stop-guard.log).
//
// EMPTY_STOP_GUARD_SELFTEST=1 empties the first final reply of the process, once (its content is replaced by
// nothing as the message ends): a way to see the continuation work end to end, the empty reply in the next
// request included, without waiting for a model to fail.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MAX_IN_A_ROW = 3;
export const NOTICE =
	"[empty-stop-guard] Automated notice, not from the user: your last reply was empty (no text and no tool call), " +
	"which ends the run. If the work is not finished, continue it from where it stood. If it is finished, say so in a sentence.";

type Part = { type: string; text?: string };
type Reply = { role: string; content?: Part[] | string; stopReason?: string };

/** A reply that ended the turn normally and holds neither text nor a tool call. */
export function isEmptyStop(message: Reply): boolean {
	if (message.role !== "assistant" || message.stopReason !== "stop") return false;
	const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content ?? []);
	return !parts.some((part) => part.type === "toolCall" || (part.type === "text" && (part.text ?? "").trim() !== ""));
}

export default function (pi: ExtensionAPI) {
	let inARow = 0;
	let selfTest = process.env.EMPTY_STOP_GUARD_SELFTEST === "1";
	const log = (line: string) => {
		try {
			const file = path.join(process.env.WAKE_HOME ?? path.join(os.homedir(), "wake"), "log", "empty-stop-guard.log");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
		} catch {
			// The log is a convenience; the guard does not depend on it.
		}
	};

	pi.on("message_end", (event) => {
		const message = event.message as Reply;
		if (!selfTest || message.role !== "assistant" || message.stopReason !== "stop" || isEmptyStop(message)) return;
		selfTest = false;
		log("self-test: a final reply is emptied, once");
		return { message: { ...event.message, content: [] } as typeof event.message };
	});

	pi.on("turn_end", (event) => {
		const message = event.message as Reply;
		if (message.role !== "assistant") return;
		if (!isEmptyStop(message)) {
			inARow = 0;
			return;
		}
		// A run the user stopped, or one that ended in an error, is not this guard's. (Whether Pi can go on is
		// Pi's to say once the notice is in the context: before it, the context ends with the empty reply.)
		if (event.outcome !== "completed") {
			log(`an empty reply, left alone: outcome ${event.outcome}`);
			return;
		}
		if (inARow >= MAX_IN_A_ROW) {
			log(`an empty reply after ${inARow} continuations in a row: the run ends`);
			return;
		}
		inARow += 1;
		log(`an empty reply (turn ${event.turnIndex}): continuation ${inARow} of ${MAX_IN_A_ROW}`);
		return {
			entries: [...event.entries, { type: "custom_message" as const, customType: "empty-stop-guard", content: NOTICE, display: true }],
			continue: true,
		};
	});
}
