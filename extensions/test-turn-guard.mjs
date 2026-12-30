// node --test test-turn-guard.mjs: the guard's decisions on made-up replies. (Node 24 loads the TypeScript itself.)
import test from "node:test";
import assert from "node:assert/strict";
import { cutLeak, leakStart, namesItsTurnsUserAndModel } from "./turn-guard.ts";

test("a leak starts at a line that is exactly `user`, outside fences", () => {
	assert.equal(leakStart("done.\nuser\n[event-wake] CI ended\nmodel\n"), 6);
	assert.equal(leakStart("user\nhello"), 0);
	assert.equal(leakStart("done.\nuser"), 6);
	for (const none of ["", "the user\nsaid", "users\n", " user\n", "user:\n", "User\n", "user \n", "a\n```\nuser\n```\nb", "a\n  ```text\n  user\n  model\n  ```\n"])
		assert.equal(leakStart(none), -1, JSON.stringify(none));
	// After a fence closes, a leak counts again.
	assert.equal(leakStart("```\nuser\n```\nuser\n"), 13);
});

test("a fence closes with a run at least as long as its opening, and nothing else on the line", () => {
	assert.equal(leakStart("````md\n```\nuser\n```\n````\n"), -1);
	assert.equal(leakStart("```\n```text\nuser\n```\n"), -1);
	assert.equal(leakStart("```\ncode\n   ```  \nuser\nhello\n"), 18);
});

test("a fence opened in an indented list item and never closed does not turn the guard off", () => {
	// John's finding on ops PR 36: the list item, and its code with it, ends at the first line at the margin.
	const text = "1. Build it:\n    ```sh\n    make\n\nuser\n[event-wake] CI ended\nmodel\n";
	assert.equal(leakStart(text), text.indexOf("user\n"));
	// So a line at the margin after an indented opening is outside it, closed later or not.
	assert.equal(leakStart("a\n  ```text\nuser\nmodel\n  ```\n"), 12);
});

test("only models whose turns are named user and model are guarded", () => {
	for (const yes of ["google/gemini-4-neon", "gemini-2.5-pro", "google/gemma-3-27b-it", "models/gemini-4-carbon"]) assert.ok(namesItsTurnsUserAndModel(yes), yes);
	for (const no of ["anthropic/claude-fable-5.2", "openai/gpt-6.2-sol", "z-ai/glm-5.3-prime", undefined]) assert.ok(!namesItsTurnsUserAndModel(no), String(no));
});

const reply = (content, more = {}) => ({ role: "assistant", model: "google/gemini-4-neon", content, stopReason: "toolUse", ...more });
const leak = "I'm idle until the next wake.\nuser\n[event-wake] CI ended: 16 runs, all successful\nmodel\nAll 16 passed!";

test("what follows the leak goes: its text, the thinking and the tool calls after it", () => {
	const result = cutLeak(reply([{ type: "text", text: leak }, { type: "thinking", thinking: "CI is green" }, { type: "toolCall", name: "bash", arguments: {} }]));
	assert.deepEqual(result.reply.content, [{ type: "text", text: "I'm idle until the next wake." }]);
	assert.equal(result.reply.stopReason, "stop");
	assert.deepEqual(result.dropped, { text: leak.slice(30), blocks: ["thinking", "toolCall bash"] });
});

test("a reply that ended in the provider's error ends as a reply", () => {
	const result = cutLeak(reply([{ type: "text", text: leak }], { stopReason: "error", errorMessage: "Provider native_finish_reason: MALFORMED_RESPONSE" }));
	assert.equal(result.reply.stopReason, "stop");
	assert.ok(!("errorMessage" in result.reply));
});

test("what came before the leak stays, tool calls included", () => {
	const call = { type: "toolCall", name: "read", arguments: {} };
	const result = cutLeak(reply([{ type: "thinking", thinking: "t" }, call, { type: "text", text: leak }, { type: "toolCall", name: "bash", arguments: {} }]));
	assert.deepEqual(result.reply.content, [{ type: "thinking", thinking: "t" }, call, { type: "text", text: "I'm idle until the next wake." }]);
	assert.equal(result.reply.stopReason, "toolUse");
});

test("a reply that is nothing but the next turn keeps no text; an aborted reply stays aborted", () => {
	const only = cutLeak(reply([{ type: "text", text: "user\nhello\nmodel\n" }], { stopReason: "stop" }));
	assert.deepEqual(only.reply.content, []);
	const aborted = cutLeak(reply([{ type: "text", text: leak }], { stopReason: "aborted", errorMessage: "aborted" }));
	assert.equal(aborted.reply.stopReason, "aborted");
	assert.equal(aborted.reply.errorMessage, "aborted");
});

test("no leak, another model, or another role: nothing changes", () => {
	assert.equal(cutLeak(reply([{ type: "text", text: "All done.\nThe user asked for this." }])), null);
	assert.equal(cutLeak(reply([{ type: "text", text: leak }], { model: "anthropic/claude-fable-5.2" })), null);
	assert.equal(cutLeak({ role: "user", model: "google/gemini-4-neon", content: [{ type: "text", text: leak }] }), null);
	assert.equal(cutLeak(reply([{ type: "toolCall", name: "write", arguments: { content: "a\nuser\nb" } }])), null);
});
