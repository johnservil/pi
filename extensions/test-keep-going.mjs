// Tests of keep-going.ts: when it asks the agent to resume, and when it stays quiet.
//   node test-keep-going.mjs
// The extension is run with stand-ins for Pi, for the session and for the timers; no time passes.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "keep-going-test-"));
process.env.KEEP_GOING_DIR = dir;
const { default: install, isPermanentSizeError } = await import(
	join(process.env.KEEP_GOING_EXT_DIR ?? here, "keep-going.ts")
);

const SESSION = "11111111-2222-3333-4444-555555555555";
const file = (name) => join(dir, name);
const sessions = file("keep-going.sessions");
const off = file("keep-going.off");
const noNudges = file("keep-going.no-nudges");
const logFile = file("keep-going.log");
const logText = () => (existsSync(logFile) ? readFileSync(logFile, "utf-8") : "");

// Timers that never run by themselves: the test fires the one it wants.
let timers = [];
globalThis.setTimeout = (fn, ms) => {
	const t = { fn, ms, cleared: false, fired: false };
	timers.push(t);
	return t;
};
globalThis.clearTimeout = (t) => {
	if (t) t.cleared = true;
};
const waiting = () => timers.filter((t) => !t.cleared && !t.fired);
const fire = () => {
	const w = waiting();
	assert.equal(w.length, 1, `expected one waiting message, found ${w.length}`);
	w[0].fired = true;
	w[0].fn();
};

function fresh({ named = true, isOff = false, quiet = false, id = SESSION } = {}) {
	for (const f of [sessions, off, noNudges, logFile]) rmSync(f, { force: true });
	writeFileSync(sessions, named ? `some-other-session\n${id}\n` : "some-other-session\n");
	if (isOff) writeFileSync(off, "");
	if (quiet) writeFileSync(noNudges, "");
	timers = [];
	const handlers = {};
	const sent = [];
	const notices = [];
	const state = { idle: true, pending: false };
	const pi = {
		on: (name, fn) => {
			handlers[name] = fn;
		},
		sendUserMessage: (text) => sent.push(text),
	};
	const ctx = {
		sessionManager: { getSessionId: () => id },
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		hasUI: true,
		ui: { notify: (msg, level) => notices.push({ msg, level }) },
	};
	install(pi);
	const end = async (stopReason, errorMessage, aborted = false, status = undefined) => {
		await handlers.agent_start?.({});
		if (status !== undefined) {
			handlers.before_provider_request?.({ payload: {} }, ctx);
			handlers.after_provider_response?.({ status, headers: {} }, ctx);
		}
		await handlers.agent_end({
			messages: [{ role: "user" }, { role: "assistant", stopReason, errorMessage }],
		});
		await handlers.agent_settled({ aborted }, ctx);
	};
	return { handlers, sent, notices, state, ctx, end };
}

let passed = 0;
async function test(name, body) {
	try {
		await body();
		passed += 1;
	} catch (e) {
		console.error(`FAILED: ${name}`);
		throw e;
	}
}

await test("after an error a message asks the agent to resume, 20 seconds later", async () => {
	const s = fresh();
	await s.end("error", "A Timeout Occurred");
	assert.deepEqual(waiting().map((t) => t.ms), [20_000]);
	assert.equal(s.sent.length, 0);
	fire();
	assert.equal(s.sent.length, 1);
	assert.match(s.sent[0], /automatic: the user did not write this/);
	assert.match(s.sent[0], /provider error \("A Timeout Occurred"\)/);
	assert.match(logText(), /sent after error \(errors 1, nudges 0\)/);
});

await test("errors in a row wait longer each time, and after six it stops", async () => {
	const s = fresh();
	const seen = [];
	for (let i = 0; i < 6; i++) {
		await s.end("error", "overloaded");
		seen.push(waiting()[0].ms / 1000);
		fire();
	}
	assert.deepEqual(seen, [20, 60, 180, 600, 1800, 3600]);
	assert.equal(s.sent.length, 6);
	await s.end("error", "overloaded");
	assert.equal(waiting().length, 0);
	assert.match(logText(), /gave up after 6 errors in a row: overloaded/);
});

await test("with keep-going.no-nudges the retry after an error still comes", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "A Timeout Occurred");
	assert.deepEqual(waiting().map((t) => t.ms), [20_000]);
	fire();
	assert.equal(s.sent.length, 1);
	assert.match(s.sent[0], /Resume the work where it stopped/);
});

await test("with keep-going.no-nudges a turn that ended normally is left alone", async () => {
	const s = fresh({ quiet: true });
	await s.end("stop");
	assert.equal(waiting().length, 0);
	assert.equal(s.sent.length, 0);
	assert.equal(logText(), "");
});

await test("without keep-going.no-nudges the nudges come as before: 20, 45, 90 minutes, then none", async () => {
	const s = fresh();
	const seen = [];
	for (let i = 0; i < 3; i++) {
		await s.end("stop");
		seen.push(waiting()[0].ms / 60_000);
		fire();
	}
	assert.deepEqual(seen, [20, 45, 90]);
	assert.equal(s.sent.length, 3);
	assert.match(s.sent[0], /20 minutes have passed/);
	await s.end("stop");
	assert.equal(waiting().length, 0);
});

await test("keep-going.no-nudges made while a nudge waits stops that nudge", async () => {
	const s = fresh();
	await s.end("stop");
	assert.equal(waiting().length, 1);
	writeFileSync(noNudges, "");
	fire();
	assert.equal(s.sent.length, 0);
});

await test("keep-going.no-nudges made while a retry waits does not stop the retry", async () => {
	const s = fresh();
	await s.end("error", "A Timeout Occurred");
	writeFileSync(noNudges, "");
	fire();
	assert.equal(s.sent.length, 1);
});

await test("keep-going.off turns off both, with or without the other file", async () => {
	for (const quiet of [false, true]) {
		const s = fresh({ isOff: true, quiet });
		await s.end("error", "A Timeout Occurred");
		assert.equal(waiting().length, 0);
		await s.end("stop");
		assert.equal(waiting().length, 0);
		assert.equal(s.sent.length, 0);
	}
});

await test("keep-going.off made while a retry waits stops it", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "A Timeout Occurred");
	writeFileSync(off, "");
	fire();
	assert.equal(s.sent.length, 0);
});

await test("a session that is not named gets nothing", async () => {
	const s = fresh({ named: false, quiet: true });
	await s.end("error", "A Timeout Occurred");
	assert.equal(waiting().length, 0);
	await s.end("stop");
	assert.equal(waiting().length, 0);
});

await test("a turn the user aborted is left alone", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "A Timeout Occurred", true);
	assert.equal(waiting().length, 0);
	await s.end("aborted");
	assert.equal(waiting().length, 0);
});

await test("what the user types cancels a waiting retry and starts the count again", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "x");
	fire();
	await s.end("error", "x");
	assert.equal(waiting()[0].ms, 60_000);
	await s.handlers.input({ source: "user" });
	assert.equal(waiting().length, 0);
	await s.end("error", "x");
	assert.equal(waiting()[0].ms, 20_000);
});

await test("a message from an extension does not start the count again", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "x");
	fire();
	await s.handlers.input({ source: "extension" });
	await s.end("error", "x");
	assert.equal(waiting()[0].ms, 60_000);
});

await test("a turn that ended normally starts the count of errors again", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "x");
	fire();
	await s.end("stop");
	assert.equal(waiting().length, 0);
	await s.end("error", "x");
	assert.equal(waiting()[0].ms, 20_000);
});

await test("nothing is sent into a session that is busy or has a message waiting", async () => {
	for (const change of [{ idle: false }, { pending: true }]) {
		const s = fresh({ quiet: true });
		await s.end("error", "x");
		Object.assign(s.state, change);
		fire();
		assert.equal(s.sent.length, 0);
	}
});

await test("a new turn cancels a waiting retry", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "x");
	assert.equal(waiting().length, 1);
	await s.handlers.agent_start({});
	assert.equal(waiting().length, 0);
});

await test("other ends of a turn (length, tool use) are left alone", async () => {
	const s = fresh();
	await s.end("length");
	assert.equal(waiting().length, 0);
	await s.end("toolUse");
	assert.equal(waiting().length, 0);
});

await test("a start or reload writes which code runs and what the switches are", async () => {
	let s = fresh({ quiet: true });
	await s.handlers.session_start({ reason: "reload" }, s.ctx);
	assert.match(
		logText(),
		new RegExp(
			`loaded version 3 \\(reload\\) in session ${SESSION}: retries after an error are on; ` +
				`off file absent; nudges off \\(keep-going\\.no-nudges\\)`,
		),
	);
	s = fresh({ isOff: true });
	await s.handlers.session_start({ reason: "startup" }, s.ctx);
	assert.match(logText(), /loaded version 3 \(startup\) .*: not active here; off file present; nudges on/);
	s = fresh({ named: false });
	await s.handlers.session_start({ reason: "startup" }, s.ctx);
	assert.match(logText(), /not active here; off file absent; nudges on/);
});

await test("payload-too-large errors (HTTP 413 or 8 MB limit) do not schedule retries", async () => {
	assert.equal(isPermanentSizeError(413, "generic error"), true);
	assert.equal(isPermanentSizeError(undefined, "413 payload_too_large"), true);
	assert.equal(isPermanentSizeError(400, "The total text input size exceeds 8 MB"), true);
	assert.equal(isPermanentSizeError(400, "Request Entity Too Large"), true);
	assert.equal(isPermanentSizeError(503, "Service Unavailable"), false);
	assert.equal(isPermanentSizeError(429, "rate limit exceeded"), false);

	for (const [errMsg, status] of [
		["413 payload_too_large", undefined],
		["The total text input size exceeds 8 MB", 400],
		["upstream rejected request", 413],
	]) {
		const s = fresh({ quiet: true });
		await s.end("error", errMsg, false, status);
		assert.equal(waiting().length, 0, `no timer for ${errMsg} (${status})`);
		assert.equal(s.sent.length, 0);
		assert.match(logText(), /skipped retry: request exceeded provider payload size limit/);
		assert.equal(s.notices.at(-1)?.level, "warning");
	}
});

await test("transient error after an earlier 413 still retries normally once status resets", async () => {
	const s = fresh({ quiet: true });
	await s.end("error", "413 payload_too_large", false, 413);
	assert.equal(waiting().length, 0);
	await s.end("error", "A Timeout Occurred", false, 504);
	assert.deepEqual(waiting().map((t) => t.ms), [20_000]);
	fire();
	assert.equal(s.sent.length, 1);
});

rmSync(dir, { recursive: true, force: true });
console.log(`keep-going: ${passed} tests passed`);
