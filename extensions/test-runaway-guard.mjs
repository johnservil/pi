// Tests of runaway-guard.ts: when it cuts a streaming reply, what it tells the model, and how it
// shortens a report of rejected arguments.
//   node test-runaway-guard.mjs
// The extension is run with stand-ins for Pi. It is taken from RUNAWAY_GUARD_EXT_DIR, or from
// beside this file, or from ~/.pi/agent/extensions. (Pi itself is exercised by
// test-runaway-guard-e2e.mjs.)
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extDir =
	process.env.RUNAWAY_GUARD_EXT_DIR ??
	(existsSync(join(here, "runaway-guard.ts")) ? here : join(homedir(), ".pi/agent/extensions"));
const dir = mkdtempSync(join(tmpdir(), "runaway-guard-test-"));
process.env.RUNAWAY_GUARD_DIR = dir;
const guard = await import(join(extDir, "runaway-guard.ts"));
const { RUN_LIMIT, ARGUMENTS_LIMIT, MAX_IN_A_ROW, MAX_ECHO, KEEP, TAIL, MARKER, feed, brief, notice, newBlock } = guard;
const logText = () => readFileSync(join(dir, "runaway-guard.log"), "utf-8");

// The shape of the two recorded calls: a script whose JSON string ends early, then blanks only.
const SLIP = `{"code":"await eval(load('wr'))(String.raw\`date -u\`.replaceAll('\\\\"  , "').replaceAll('\\\\"`;
const UNIT = `${" ".repeat(10)}\n\t${" ".repeat(4)}`;
const blanks = (n) => UNIT.repeat(Math.ceil(n / UNIT.length)).slice(0, n);
assert.equal(blanks(12345).length, 12345);
const pieces = (text, size) => {
	const out = [];
	for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size));
	return out;
};

// ---- feed: the decision on a streaming block ----
{
	// One blank short of the limit, then a character that is not blank: no cut, and the count starts again.
	const block = newBlock();
	assert.equal(feed(block, `x${blanks(RUN_LIMIT - 1)}`, true), undefined);
	assert.equal(feed(block, "y", true), undefined);
	assert.equal(block.run, 0);
	assert.equal(feed(block, blanks(RUN_LIMIT - 1), true), undefined);
	// The next blank is the RUN_LIMIT-th in a row.
	assert.equal(feed(block, " ", true), "blanks");
	assert.equal(block.chars, 1 + (RUN_LIMIT - 1) + 1 + RUN_LIMIT);
	assert.equal(block.before.at(-1), "y");
}
// Space, tab, CR and LF count; a no-break space or a letter ends the run.
for (const [filler, expected] of [[" ", "blanks"], ["\t", "blanks"], ["\r", "blanks"], ["\n", "blanks"], ["\u00a0", undefined], ["a", undefined]]) {
	assert.equal(feed(newBlock(), filler.repeat(RUN_LIMIT), false), expected, JSON.stringify(filler));
}
// The answer and the record do not depend on where the pieces were divided.
{
	const text = SLIP + blanks(3 * RUN_LIMIT) + "tail";
	const results = [1, 7, 94, 4096, text.length].map((size) => {
		const block = newBlock();
		let why;
		for (const piece of pieces(text, size)) if ((why = feed(block, piece, true))) break;
		return { why, chars: block.chars, before: block.before, run: block.run };
	});
	for (const result of results) assert.deepEqual(result, results[0]);
	assert.equal(results[0].why, "blanks");
	assert.equal(results[0].chars, SLIP.length + RUN_LIMIT);
	assert.equal(results[0].before, SLIP.slice(-TAIL));
}
// Short runs of blanks inside the text are kept as they were in `before`.
{
	const text = "first line\n    second line\t\tthird";
	for (const size of [1, 3, text.length]) {
		const block = newBlock();
		for (const piece of pieces(text + "   \n", size)) assert.equal(feed(block, piece, false), undefined);
		assert.equal(block.before, text, `pieces of ${size}`);
	}
}
// Size: only for the arguments of a tool call.
{
	const big = "x".repeat(ARGUMENTS_LIMIT);
	const args = newBlock();
	assert.equal(feed(args, big, true), undefined, "at the limit");
	assert.equal(feed(args, "x", true), "size", "one past it");
	const text = newBlock();
	assert.equal(feed(text, big + big, false), undefined, "text has no size limit");
}

// ---- brief: the report of rejected arguments ----
{
	const complaint = "Expected ':' after property name in JSON at position 12082721 (line 20320 column 1153)";
	const small = `${complaint}${MARKER}{"command": "ls" oops`;
	assert.equal(brief(small), small, "a short report is left as it is");
	const noMarker = "Some other error ".repeat(2000);
	assert.equal(brief(noMarker), noMarker, "no rejected arguments in it");

	// The second recorded call: 585 characters of script, then 12,082,136 blanks.
	const script = (SLIP + "x".repeat(585)).slice(0, 585);
	const recorded = `${complaint}${MARKER}${script}${blanks(12082136)}`;
	const short = brief(recorded);
	assert.ok(short.length < 1000, `${short.length} characters`);
	assert.ok(short.startsWith(complaint));
	assert.ok(short.includes("12,082,721 characters, the last 12,082,136 of them blank and left out"));
	assert.ok(short.includes("the tool did not run"));
	assert.ok(short.endsWith(script), "the script is shown whole");
	assert.equal(brief(short), short, "shortening twice changes nothing");
	assert.equal(brief(`Invalid arguments for tool "codemode": ${recorded}`), `Invalid arguments for tool "codemode": ${short}`);

	// Long arguments with no blanks at the end: both ends are shown.
	const body = `HEAD${"m".repeat(100000)}TAIL`;
	const long = brief(`Bad JSON${MARKER}${body}`);
	assert.ok(long.length < 2 * KEEP + 300, `${long.length} characters`);
	assert.ok(long.includes(`[... ${(body.length - 2 * KEEP).toLocaleString("en-US")} characters left out ...]`));
	assert.ok(long.includes("\nHEADmmm") && long.endsWith("mmmTAIL"));
	assert.ok(!long.includes("blank and left out"));

	// Bytes decide, not characters; and a cut between the halves of a character leaves no stray half.
	const accents = `Bad JSON${MARKER}${"\u00e9".repeat(5000)}`;
	assert.ok(accents.length < MAX_ECHO && brief(accents) !== accents, "10,000 bytes in 5,000 characters");
	const faces = brief(`Bad JSON${MARKER}x${"\u{1F600}".repeat(5000)}`);
	assert.ok(faces.isWellFormed(), "no half of a surrogate pair is left");
}

// ---- the extension, with stand-ins for Pi ----
function harness() {
	const handlers = {};
	const sent = [];
	const toasts = [];
	const state = { aborts: 0, idle: true };
	guard.default({
		on: (name, handler) => {
			assert.equal(handlers[name], undefined, `one handler for ${name}`);
			handlers[name] = handler;
		},
		sendUserMessage: (text, options) => sent.push({ text, options }),
	});
	const ctx = {
		hasUI: true,
		ui: { notify: (text, level) => toasts.push({ text, level }) },
		abort: () => (state.aborts += 1),
		isIdle: () => state.idle,
		sessionManager: { getSessionId: () => "11111111-2222-3333-4444-555555555555" },
	};
	// Streams one reply as a provider would: it stops sending once the reply is aborted.
	// `parts` is a list of { type: "toolcall" | "text" | "thinking", name?, pieces }.
	const stream = (parts, { start = true } = {}) => {
		const content = parts.map((p) => (p.type === "toolcall" ? { type: "toolCall", name: p.name, arguments: {} } : { type: p.type }));
		const message = { role: "assistant", content };
		const emit = (e) => handlers.message_update({ type: "message_update", message, assistantMessageEvent: e }, ctx);
		let delivered = 0;
		if (start) emit({ type: "start" });
		parts.forEach((p, contentIndex) => {
			if (state.aborts > 0) return;
			emit({ type: `${p.type}_start`, contentIndex });
			for (const delta of p.pieces) {
				if (state.aborts > 0) return;
				delivered += delta.length;
				emit({ type: `${p.type}_delta`, contentIndex, delta });
			}
		});
		return delivered;
	};
	const end = (stopReason) => handlers.message_end({ type: "message_end", message: { role: "assistant", content: [], stopReason } }, ctx);
	const settle = (aborted) => {
		handlers.agent_settled({ type: "agent_settled", aborted }, ctx);
		state.aborts = 0;
	};
	return { handlers, sent, toasts, state, ctx, stream, end, settle };
}
const runaway = (name = "codemode") => [{ type: "toolcall", name, pieces: [...pieces(SLIP, 40), ...pieces(blanks(200000), 94)] }];

{
	// A call that turns into blanks is cut once, soon after RUN_LIMIT blanks, and the model is told.
	const h = harness();
	assert.deepEqual(Object.keys(h.handlers).sort(), ["agent_settled", "message_end", "message_update", "session_start"]);
	const delivered = h.stream(runaway());
	assert.equal(h.state.aborts, 1);
	assert.ok(delivered >= SLIP.length + RUN_LIMIT && delivered < SLIP.length + RUN_LIMIT + 94, `${delivered} characters delivered`);
	assert.equal(h.toasts.length, 1);
	assert.equal(h.toasts[0].level, "warning");
	// Pieces that still arrive while the abort takes effect change nothing.
	h.handlers.message_update({ message: {}, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: blanks(50000) } }, h.ctx);
	assert.equal(h.state.aborts, 1);
	assert.equal(h.sent.length, 0, "nothing is sent before the run has ended");
	h.end("aborted");
	h.settle(true);
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0].options, undefined, "an idle session takes a plain message");
	const text = h.sent[0].text;
	assert.equal(text, notice({ why: "blanks", kind: "arguments", tool: "codemode", chars: SLIP.length + RUN_LIMIT, before: SLIP.slice(-TAIL) }));
	assert.ok(text.startsWith("[runaway-guard] Automatic notice, not from the user:"));
	assert.ok(text.includes("8,192 blank characters in a row in the arguments of a `codemode` call"));
	assert.ok(text.includes(".replaceAll('\\\\\""), "the place where the string ended is shown");
	assert.ok(text.length < 1200, `${text.length} characters`);
	// The run that the notice starts ends normally: nothing more is sent.
	h.end("stop");
	h.settle(false);
	assert.equal(h.sent.length, 1);
}
{
	// A session that is not idle when the run ends gets the notice as a follow-up.
	const h = harness();
	h.stream(runaway("bash"));
	h.state.idle = false;
	h.settle(true);
	assert.deepEqual(h.sent[0].options, { deliverAs: "followUp" });
	assert.ok(h.sent[0].text.includes("a `bash` call"));
}
{
	// At most MAX_IN_A_ROW notices running; a reply that ends by itself resets the count.
	const h = harness();
	for (let i = 0; i < MAX_IN_A_ROW; i++) {
		h.stream(runaway());
		h.end("aborted");
		h.settle(true);
		assert.equal(h.sent.length, i + 1, `notice ${i + 1}`);
	}
	h.stream(runaway());
	assert.equal(h.state.aborts, 1, "the reply is still cut");
	h.end("aborted");
	h.settle(true);
	assert.equal(h.sent.length, MAX_IN_A_ROW, "but the model is not asked again");
	assert.equal(h.toasts.at(-1).level, "error");
	h.end("error");
	h.stream(runaway());
	h.settle(true);
	assert.equal(h.sent.length, MAX_IN_A_ROW, "a reply that ended in an error resets nothing");
	h.end("toolUse");
	h.stream(runaway());
	h.settle(true);
	assert.equal(h.sent.length, MAX_IN_A_ROW + 1, "a reply that ended by itself reset the count");
}
{
	// Not this guard's: a run the user stopped, and a reply that ended before the abort took effect.
	const h = harness();
	h.stream([{ type: "text", pieces: ["Working on it."] }]);
	h.end("aborted");
	h.settle(true);
	assert.equal(h.sent.length, 0);
	h.stream(runaway());
	h.end("toolUse");
	h.settle(false);
	assert.equal(h.sent.length, 0);
	assert.ok(logText().includes("the reply ended before the abort took effect"));
}
{
	// Text and reasoning are cut at blanks too, and have no size limit.
	for (const type of ["text", "thinking"]) {
		const h = harness();
		h.stream([{ type, pieces: ["Let me think.", ...pieces(blanks(20000), 94)] }]);
		assert.equal(h.state.aborts, 1, type);
		h.settle(true);
		assert.ok(h.sent[0].text.includes(type === "text" ? "in its text" : "in its reasoning"));
		assert.ok(h.sent[0].text.includes("Let me think.") && h.sent[0].text.endsWith("Go on from where the work stood."));
		const long = harness();
		long.stream([{ type, pieces: pieces("word ".repeat(100000), 1000) }]);
		assert.equal(long.state.aborts, 0, `${type}: 500,000 characters of prose`);
	}
	// Arguments past the size limit.
	const h = harness();
	const delivered = h.stream([{ type: "toolcall", name: "write", pieces: pieces(`{"content":"${"abcdefg ".repeat(50000)}`, 1000) }]);
	assert.equal(h.state.aborts, 1);
	assert.ok(delivered > ARGUMENTS_LIMIT && delivered <= ARGUMENTS_LIMIT + 1000, `${delivered} characters delivered`);
	h.settle(true);
	assert.ok(h.sent[0].text.includes("more than 262,144 characters in the arguments of a `write` call"));
	assert.ok(h.sent[0].text.endsWith("Make the call again in smaller parts."));
}
{
	// The count of blanks belongs to one block of one reply.
	const h = harness();
	const most = pieces(blanks(RUN_LIMIT - 100), 94);
	h.stream([{ type: "text", pieces: ["a", ...most] }, { type: "toolcall", name: "bash", pieces: ['{"command":"ls"}', ...most] }]);
	h.stream([{ type: "text", pieces: most }]); // a new reply: its `start` clears the blocks
	h.stream([{ type: "text", pieces: most }], { start: false }); // and so does the block's own start
	h.end("stop");
	h.stream([{ type: "toolcall", name: "bash", pieces: most }], { start: false });
	assert.equal(h.state.aborts, 0);
	// Ordinary replies: indented code in a JSON string, a table, blank lines.
	const code = JSON.stringify({ path: "a.py", content: "def f():\n" + "        return 1\n\n\n".repeat(2000) });
	const table = ("| " + "cell".padEnd(120) + " |\n").repeat(500) + "\n".repeat(40);
	h.stream([{ type: "thinking", pieces: pieces(table, 50) }, { type: "text", pieces: pieces(table, 50) }, { type: "toolcall", name: "write", pieces: pieces(code, 50) }]);
	assert.equal(h.state.aborts, 0);
	assert.equal(h.sent.length, 0);
}
{
	// Layer 2: the report is shortened in the reply and in the tool's error; the rest is left alone.
	const h = harness();
	const report = `Expected ',' or '}' after property value in JSON at position 12858744 (line 17707 column 193)${MARKER}${SLIP}${blanks(500000)}`;
	const call = { type: "toolCall", id: "call_1", name: "codemode", arguments: {}, argumentsError: report };
	const good = { type: "toolCall", id: "call_2", name: "bash", arguments: { command: "ls" } };
	const words = { type: "text", text: "Checking." };
	const reply = { role: "assistant", stopReason: "toolUse", content: [words, call, good] };
	const out = h.handlers.message_end({ message: reply }, h.ctx).message;
	assert.equal(out.role, "assistant");
	assert.equal(out.stopReason, "toolUse");
	assert.ok(out.content[0] === words && out.content[2] === good, "the other parts are the same objects");
	assert.deepEqual({ ...out.content[1], argumentsError: undefined }, { ...call, argumentsError: undefined });
	assert.equal(out.content[1].argumentsError, brief(report));
	assert.ok(out.content[1].argumentsError.length < 600);
	assert.equal(h.handlers.message_end({ message: out }, h.ctx), undefined, "a second pass changes nothing");

	const error = { role: "toolResult", toolCallId: "call_1", toolName: "codemode", isError: true, content: [{ type: "text", text: `Invalid arguments for tool "codemode": ${report}` }] };
	const shorter = h.handlers.message_end({ message: error }, h.ctx).message;
	assert.equal(shorter.content[0].text, `Invalid arguments for tool "codemode": ${brief(report)}`);
	assert.ok(shorter.isError && shorter.toolCallId === "call_1");
	for (const same of [
		{ ...error, isError: false },
		{ ...error, content: [{ type: "text", text: `Command failed: ${report}` }] },
		{ ...error, content: [{ type: "text", text: `Invalid arguments for tool "bash": Bad JSON${MARKER}{"command": oops` }] },
		{ role: "user", content: [{ type: "text", text: report }] },
		{ role: "assistant", stopReason: "stop", content: "plain" },
		{ role: "assistant", stopReason: "toolUse", content: [good] },
	]) {
		assert.equal(h.handlers.message_end({ message: same }, h.ctx), undefined);
	}
	assert.equal(h.state.aborts, 0);
	assert.equal(h.sent.length, 0);
}
{
	// The log says which code a session runs, and each use.
	const h = harness();
	h.handlers.session_start({ type: "session_start", reason: "reload" }, h.ctx);
	const log = logText();
	assert.ok(log.includes("11111111-2222-3333-4444-555555555555 loaded version 1 (reload)"));
	for (const line of ["cut after", "notice sent (1 of 3 in a row)", "3 cuts in a row: the run is left stopped", "the report is"]) {
		assert.ok(log.includes(line), line);
	}
	console.log(`runaway-guard: ${log.trim().split("\n").length} log lines; every check passes`);
}
rmSync(dir, { recursive: true, force: true });
