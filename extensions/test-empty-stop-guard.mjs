// node test-empty-stop-guard.mjs: the guard's decisions on made-up turn ends, through a stub of Pi's API.
// (The module is TypeScript: this loads it through jiti, as Pi does.)
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.env.PI_PACKAGE_DIR,
  path.join(os.homedir(), ".local/node/lib/node_modules/@earendil-works/pi-coding-agent"),
  path.join(os.homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent"),
  "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
  "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
].filter(Boolean);
const piRoot = candidates.find((p) => fs.existsSync(path.join(p, "package.json")));
assert.ok(piRoot, `could not find @earendil-works/pi-coding-agent; set PI_PACKAGE_DIR`);
const require = createRequire(path.join(piRoot, "package.json"));
const { createJiti } = require("jiti");
process.env.WAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "guard-test-"));
const jiti = createJiti(import.meta.url);
const guard = await jiti.import(path.join(here, "empty-stop-guard.ts"));

const make = () => { const handlers = {}; guard.default({ on: (name, h) => { handlers[name] = h; } }); assert.deepEqual(Object.keys(handlers).sort(), ["message_end", "turn_end"]); return handlers.turn_end; };
const turn = (message, more = {}) => ({ type: "turn_end", turnIndex: 0, message, toolResults: [], entries: [], continue: false, outcome: "completed", context: { canContinue: true }, ...more });
const empty = { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "..." }] };
const text = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] };
const call = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] };

// The predicate.
assert.equal(guard.isEmptyStop(empty), true);
assert.equal(guard.isEmptyStop({ role: "assistant", stopReason: "stop", content: [] }), true);
assert.equal(guard.isEmptyStop({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: " \n" }] }), true);
assert.equal(guard.isEmptyStop(text), false);
assert.equal(guard.isEmptyStop(call), false);
assert.equal(guard.isEmptyStop({ role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] }), false);
for (const reason of ["length", "error", "aborted", "toolUse"]) assert.equal(guard.isEmptyStop({ ...empty, stopReason: reason }), false, reason);
assert.equal(guard.isEmptyStop({ role: "user", content: [] }), false);

// An empty reply asks for one more request, with the notice after the entries proposed so far.
let h = make();
const before = [{ type: "custom", customType: "other" }];
let r = h(turn(empty, { entries: before }));
assert.equal(r.continue, true);
assert.equal(r.entries.length, 2);
assert.deepEqual(r.entries[0], before[0]);
assert.equal(r.entries[1].type, "custom_message");
assert.equal(r.entries[1].content, guard.NOTICE);
// A reply with text or a tool call is left alone.
assert.equal(h(turn(text)), undefined);
assert.equal(h(turn(call)), undefined);
// At most MAX_IN_A_ROW in a row; a reply that holds something resets the count.
h = make();
for (let i = 0; i < guard.MAX_IN_A_ROW; i++) assert.equal(h(turn(empty)).continue, true, `continuation ${i + 1}`);
assert.equal(h(turn(empty)), undefined, "the count is spent");
assert.equal(h(turn(text)), undefined);
assert.equal(h(turn(empty)).continue, true, "a reply with text reset the count");
// Not its run: stopped by the user, ended in an error, or one Pi cannot continue.
h = make();
assert.equal(h(turn(empty, { outcome: "aborted" })), undefined);
assert.equal(h(turn(empty, { outcome: "error" })), undefined);
// Before the notice the context ends with the empty reply, so Pi's preview says it cannot continue: the guard
// asks all the same, and Pi decides with the notice in place.
assert.equal(h(turn(empty, { context: { canContinue: false } })).continue, true);
const logged = fs.readFileSync(path.join(process.env.WAKE_HOME, "log", "empty-stop-guard.log"), "utf8").trim().split("\n");
assert.ok(logged.length >= 6 && logged.some((line) => line.includes("the run ends")), "each use is logged");
// The self-test's switch: the first final reply is emptied as it ends, once.
process.env.EMPTY_STOP_GUARD_SELFTEST = "1";
const handlers = {}; guard.default({ on: (name, h) => { handlers[name] = h; } });
assert.equal(handlers.message_end({ message: call }), undefined, "a reply with a tool call is no final reply");
assert.deepEqual(handlers.message_end({ message: text }).message.content, []);
assert.equal(handlers.message_end({ message: text }), undefined, "once");
delete process.env.EMPTY_STOP_GUARD_SELFTEST;
console.log(`empty-stop-guard: ${logged.length} log lines; every check passes`);
