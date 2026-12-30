// node --test test-thrift-setup.mjs: what pi-thrift-setup.sh installs, in a temporary home directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "thrift-"));
after(() => rmSync(home, { recursive: true, force: true }));
const agent = join(home, "agent");
const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agent };
execFileSync("sh", [join(import.meta.dirname, "pi-thrift-setup.sh")], { env });
process.env.HOME = home; // where the extension saves long output
const handlers = {};
(await import(join(agent, "extensions", "thrift.ts"))).default({ on: (name, f) => (handlers[name] = f) });
const result = (command, text) =>
	handlers.tool_result({ toolName: "bash", toolCallId: "a/b", input: { command }, content: [{ type: "text", text }] });
const long = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");

test("commands have no time limit: nothing looks at a call before it runs", () => {
	assert.deepEqual(Object.keys(handlers), ["tool_result"]);
});

test("long output is saved whole; the first and last 60 lines are shown", async () => {
	const shown = (await result("make", long)).content[0].text;
	assert.equal(shown.split("\n").length, 121);
	assert.match(shown, /^line 0\n[\s\S]*\nline 1999$/);
	assert.equal(readFileSync(shown.match(/whole output is in (\S+)\. Ask/)[1], "utf8"), long);
});

test("short output, and output asked for in full, pass as they are", async () => {
	assert.equal(await result("make", "ok"), undefined);
	assert.equal(await result("make # thrift: full-output", long), undefined);
});

test("the settings are on", () => {
	const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.equal(settings.showCacheMissNotices, true);
	assert.match(readFileSync(join(home, ".profile"), "utf8"), /PI_CACHE_RETENTION=long/);
});
