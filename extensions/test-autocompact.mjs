// Tests of the extension pi-autocompact-setup.sh installs: when it asks for notes, when it
// compacts, and what it does when the turn for notes fails.
//   node test-autocompact.mjs
// The script installs into a scratch directory; the extension runs with stand-ins for Pi.
// (Pi itself is exercised by test-autocompact-e2e.mjs.)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "autocompact-test-"));
execFileSync("sh", [join(here, "pi-autocompact-setup.sh")], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, stdio: "pipe" });
delete process.env.PI_AUTOCOMPACT_TOKENS;
delete process.env.PI_AUTOCOMPACT_FRACTION;
delete process.env.PI_AUTOCOMPACT_BYTES;
const autocompact = await import(join(dir, "extensions", "autocompact.ts"));
const { limitOf, outcomeOf, byteLimitOf, isPayloadTooLarge, DEFAULT_MAX_BYTES } = autocompact;

const WINDOW = 1050000;
assert.equal(limitOf(WINDOW), 700000);
assert.equal(limitOf(1048576), 699050);
assert.equal(byteLimitOf({}), DEFAULT_MAX_BYTES);
assert.equal(byteLimitOf({ PI_AUTOCOMPACT_BYTES: "4500000" }), 4500000);
assert.equal(byteLimitOf({ PI_AUTOCOMPACT_BYTES: "0" }), 0);
assert.equal(isPayloadTooLarge(413, "anything"), true);
assert.equal(isPayloadTooLarge(undefined, "413 payload_too_large"), true);
assert.equal(isPayloadTooLarge(400, "The total text input size exceeds 8 MB"), true);
assert.equal(isPayloadTooLarge(400, "Request Entity Too Large"), true);
assert.equal(isPayloadTooLarge(503, "overloaded"), false);
assert.equal(isPayloadTooLarge(undefined, "A Timeout Occurred"), false);

function harness() {
	const handlers = {};
	const sent = [];
	const toasts = [];
	const compactions = [];
	const state = { tokens: 100000, idle: false };
	autocompact.default({
		on: (name, handler) => (handlers[name] = handler),
		sendUserMessage: (text, options) => sent.push({ text, options }),
	});
	const ctx = {
		hasUI: true,
		ui: { notify: (text, level) => toasts.push({ text, level }) },
		isIdle: () => state.idle,
		getContextUsage: () => (state.tokens === null ? { tokens: null, contextWindow: WINDOW, percent: null } : { tokens: state.tokens, contextWindow: WINDOW, percent: 0 }),
		compact: (options) => compactions.push(options),
	};
	const turn = (outcome = "completed", errorMessage) =>
		handlers.turn_end({ type: "turn_end", outcome, message: { role: "assistant", ...(errorMessage ? { errorMessage } : {}) } }, ctx);
	const settle = (aborted = false) => handlers.agent_settled({ type: "agent_settled", aborted }, ctx);
	const provider = (payload, status = 200) => {
		handlers.before_provider_request({ type: "before_provider_request", payload }, ctx);
		handlers.after_provider_response({ type: "after_provider_response", status, headers: {} }, ctx);
	};
	// A run of one turn, as Pi reports it.
	const run = (outcome = "completed", errorMessage) => {
		state.idle = false;
		turn(outcome, errorMessage);
		state.idle = true;
		settle(outcome === "aborted");
	};
	return { handlers, sent, toasts, compactions, state, turn, settle, provider, run };
}
const isNotes = (m) => m.text.startsWith("[autocompact] This session's context is at ");
const isBytesNotes = (m) => m.text.startsWith("[autocompact] This session's outgoing request payload is at ");
const isResume = (m) => m.text.startsWith("[autocompact] The session was compacted. Read the notes files");
const isResumeNoNotes = (m) => m.text.startsWith("[autocompact] The session was compacted without a turn for notes");

// How a turn ended, with and without Pi's `outcome`.
assert.equal(outcomeOf({ outcome: "error", message: { stopReason: "stop" } }), "error");
assert.equal(outcomeOf({ message: { stopReason: "error" } }), "error");
assert.equal(outcomeOf({ message: { stopReason: "aborted" } }), "aborted");
assert.equal(outcomeOf({ message: { stopReason: "toolUse" } }), "completed");
assert.equal(outcomeOf({}), "completed");

{
	// Below the limit nothing happens; past it the agent is asked once, and the run's end compacts.
	const h = harness();
	h.run();
	h.state.tokens = 700000;
	h.run();
	assert.equal(h.sent.length, 0, "at the limit");
	assert.equal(h.compactions.length, 0);
	h.state.tokens = 700001;
	h.state.idle = false;
	h.turn();
	assert.equal(h.sent.length, 1);
	assert.ok(isNotes(h.sent[0]) && h.sent[0].text.includes("700,001 tokens, past the limit of 700,000"));
	assert.deepEqual(h.sent[0].options, { deliverAs: "steer" }, "a run is under way");
	h.turn();
	h.turn();
	assert.equal(h.sent.length, 1, "asked once");
	assert.equal(h.compactions.length, 0, "not before the run has ended");
	h.state.idle = true;
	h.settle();
	assert.equal(h.compactions.length, 1);
	assert.ok(h.compactions[0].customInstructions.startsWith("Keep verbatim: the paths of the notes files"));
	assert.ok(!h.compactions[0].customInstructions.includes("could not be asked"));
	h.settle();
	assert.equal(h.compactions.length, 1, "one compaction");
	h.compactions[0].onComplete();
	assert.equal(h.sent.length, 2);
	assert.ok(isResume(h.sent[1]));
	assert.equal(h.sent[1].options, undefined, "an idle session takes a plain message");
	// Idle again: the next time past the limit it asks again.
	h.state.tokens = 50000;
	h.run();
	h.state.tokens = 800000;
	h.state.idle = false;
	h.turn();
	assert.equal(h.sent.length, 3);
}
{
	// The request can only be sent after the run that passed the limit has ended with it.
	const h = harness();
	h.state.tokens = 800000;
	h.run();
	assert.equal(h.sent.length, 1);
	assert.equal(h.compactions.length, 0, "the agent has had no turn with the request yet");
	h.run();
	assert.equal(h.compactions.length, 1);
	// A message the user queued started a run before the compaction's end was reported: the
	// agent is told as that run goes on.
	h.state.idle = false;
	h.compactions[0].onComplete();
	assert.ok(isResume(h.sent[1]));
	assert.deepEqual(h.sent[1].options, { deliverAs: "steer" });
}
for (const outcome of ["error", "aborted"]) {
	// The turn for notes failed or was stopped, inside the window: no compaction without notes.
	// The request stands, and the next run that ends normally is followed by the compaction.
	const h = harness();
	h.state.tokens = 800000;
	h.run();
	h.run(outcome);
	assert.equal(h.compactions.length, 0, outcome);
	assert.ok(h.toasts.at(-1).text.includes("the request stands"));
	h.run(outcome);
	assert.equal(h.compactions.length, 0, `${outcome}, again`);
	assert.equal(h.sent.length, 1, "the request is not sent twice");
	h.state.idle = false;
	h.turn("completed");
	h.turn("error"); // a run of two turns whose last one failed
	h.state.idle = true;
	h.settle();
	assert.equal(h.compactions.length, 0, "the run did not end normally");
	h.run();
	assert.equal(h.compactions.length, 1);
	assert.ok(!h.compactions[0].customInstructions.includes("could not be asked"));
	h.compactions[0].onComplete();
	assert.ok(isResume(h.sent.at(-1)));
}
{
	// The turn for notes failed and the context is past the model's whole window: no run can
	// be had, so it compacts at once, says so to the summary, and tells the agent.
	const h = harness();
	h.state.tokens = 3311091;
	h.run();
	h.run("error");
	assert.equal(h.compactions.length, 1);
	assert.ok(h.compactions[0].customInstructions.startsWith("Keep verbatim:"));
	assert.ok(h.compactions[0].customInstructions.endsWith("keep the work in progress in detail."));
	h.compactions[0].onComplete();
	const told = h.sent.at(-1);
	assert.ok(isResumeNoNotes(told));
	assert.ok(told.text.includes("3,311,091 tokens") && told.text.includes("1,050,000") && told.text.includes("it is void"));
	// At the window itself a run can still be had.
	const edge = harness();
	edge.state.tokens = WINDOW;
	edge.run();
	edge.run("error");
	assert.equal(edge.compactions.length, 0);
	// A run the user stopped is the user's, whatever the size; so is one whose size is not known.
	const stopped = harness();
	stopped.state.tokens = 3311091;
	stopped.run();
	stopped.run("aborted");
	assert.equal(stopped.compactions.length, 0);
	stopped.state.idle = false;
	stopped.turn("error");
	stopped.state.tokens = null;
	stopped.state.idle = true;
	stopped.settle();
	assert.equal(stopped.compactions.length, 0);
}
{
	// A compaction from elsewhere answers the request; a failed one frees the extension to ask again.
	const h = harness();
	h.state.tokens = 800000;
	h.run();
	h.run("error");
	h.handlers.session_compact({ type: "session_compact" }, {});
	h.state.tokens = 40000;
	h.run();
	assert.equal(h.compactions.length, 0);
	h.state.tokens = 800000;
	h.run();
	h.run();
	assert.equal(h.sent.filter(isNotes).length, 2);
	assert.equal(h.compactions.length, 1);
	h.compactions[0].onError(new Error("no model"));
	assert.equal(h.toasts.at(-1).level, "error");
	assert.equal(h.sent.length, 2, "nothing is said to the agent");
	h.run();
	assert.equal(h.sent.filter(isNotes).length, 3, "asked again");
	// Pi reports the extension's own compaction, once saved, just before its end: until that end
	// a run that is past the limit is not asked for notes.
	h.run();
	assert.equal(h.compactions.length, 2);
	h.handlers.session_compact({ type: "session_compact" }, {});
	h.run();
	assert.equal(h.sent.length, 3);
	h.compactions[1].onComplete();
	assert.ok(isResume(h.sent.at(-1)));
}
for (const kind of ["tokens", "bytes"]) {
	// What stays past a limit after a compaction is not compacted again: it says so once, and
	// asks again only after a turn within the limits.
	if (kind === "bytes") process.env.PI_AUTOCOMPACT_BYTES = "500";
	try {
		const h = harness();
		const past = () => (kind === "tokens" ? (h.state.tokens = 800000) : h.provider({ text: "x".repeat(600) }));
		const within = () => (kind === "tokens" ? (h.state.tokens = 50000) : h.provider({ text: "small" }));
		const asked = () => h.sent.filter((m) => isNotes(m) || isBytesNotes(m)).length;
		past();
		h.run();
		h.run();
		assert.equal(h.compactions.length, 1);
		h.compactions[0].onComplete();
		const toasts = h.toasts.length;
		past();
		h.run("error", "overloaded");
		assert.equal(h.toasts.length, toasts, `${kind}: a turn that failed says nothing of the size`);
		for (let i = 0; i < 5; i++) {
			past();
			h.run();
		}
		assert.equal(asked(), 1, `${kind}: not asked again`);
		assert.equal(h.compactions.length, 1, `${kind}: not compacted again`);
		assert.equal(h.toasts.length, toasts + 1, `${kind}: said once`);
		assert.ok(h.toasts.at(-1).level === "warning" && h.toasts.at(-1).text.includes("after a compaction"));
		within();
		h.run();
		past();
		h.run();
		assert.equal(asked(), 2, `${kind}: asked again once a turn was within the limits`);
	} finally {
		delete process.env.PI_AUTOCOMPACT_BYTES;
	}
}
{
	// Too large for the provider right after a compaction: it stops there and says so. Once a
	// turn has been answered there is something new to remove, and it compacts again.
	const h = harness();
	const refused = () => {
		h.provider({ text: "x".repeat(1000) }, 413);
		h.run("error", "413 payload_too_large");
	};
	refused();
	assert.equal(h.compactions.length, 1);
	h.compactions[0].onComplete();
	assert.equal(h.sent.length, 1);
	for (let i = 0; i < 5; i++) refused();
	assert.equal(h.compactions.length, 1, "not compacted again");
	assert.equal(h.sent.length, 1, "nothing is sent that would be refused as well");
	assert.ok(h.toasts.at(-1).level === "error" && h.toasts.at(-1).text.includes("right after a compaction"));
	h.provider({ text: "small" }, 200);
	h.run();
	refused();
	assert.equal(h.compactions.length, 2);
}
{
	// Proactive byte-size trigger: tokens are well under the token limit, but the outgoing
	// JSON request payload passes PI_AUTOCOMPACT_BYTES -> asks for notes, then compacts.
	process.env.PI_AUTOCOMPACT_BYTES = "500";
	try {
		const h = harness();
		h.state.tokens = 50000;
		h.provider({ text: "x".repeat(400) }, 200);
		h.run();
		assert.equal(h.sent.length, 0, "under byte limit");

		h.provider({ text: "x".repeat(600) }, 200);
		h.run();
		assert.equal(h.sent.length, 1);
		assert.ok(isBytesNotes(h.sent[0]) && h.sent[0].text.includes("past the limit of 500 bytes"));
		assert.equal(h.compactions.length, 0, "waits for notes turn");

		h.run();
		assert.equal(h.compactions.length, 1);
		h.compactions[0].onComplete();
		assert.ok(isResume(h.sent.at(-1)));
		// After compaction, byte counter resets so a small follow-up turn does not re-trigger.
		h.run();
		assert.equal(h.sent.length, 2);
	} finally {
		delete process.env.PI_AUTOCOMPACT_BYTES;
	}
}
{
	// HTTP 413 / payload_too_large while idle (well below token window): no notes turn can
	// succeed, so autocompact compacts immediately when the run settles.
	const h = harness();
	h.state.tokens = 120000;
	h.provider({ text: "x".repeat(1000) }, 413);
	h.run("error", "413 payload_too_large");
	assert.equal(h.sent.length, 0, "does not send a doomed notes request");
	assert.equal(h.compactions.length, 1);
	assert.ok(h.compactions[0].customInstructions.endsWith("keep the work in progress in detail."));
	h.compactions[0].onComplete();
	const told = h.sent.at(-1);
	assert.ok(isResumeNoNotes(told) && told.text.includes("HTTP 413") && told.text.includes("request size limit"));
}
{
	// Payload-too-large during the notes turn (e.g. 400 "total text input size exceeds 8 MB"
	// while token count is still under window): compacts at once without waiting.
	const h = harness();
	h.state.tokens = 800000;
	h.run();
	assert.equal(h.sent.length, 1);
	h.provider({ text: "x".repeat(1000) }, 400);
	h.run("error", "The total text input size exceeds 8 MB");
	assert.equal(h.compactions.length, 1);
	h.compactions[0].onComplete();
	assert.ok(isResumeNoNotes(h.sent.at(-1)) && h.sent.at(-1).text.includes("request size limit"));
}
{
	// User abort (Escape) after an idle 413 does not leave a phantom request standing.
	const h = harness();
	h.state.tokens = 100000;
	h.provider({ text: "x".repeat(1000) }, 413);
	h.state.idle = false;
	h.turn("error", "413 payload_too_large");
	h.state.idle = true;
	h.settle(true);
	assert.equal(h.compactions.length, 0);
	h.provider({ text: "small" }, 200);
	h.run();
	assert.equal(h.compactions.length, 0, "state reset cleanly after abort");
}
rmSync(dir, { recursive: true, force: true });
console.log("autocompact: every check passes");
