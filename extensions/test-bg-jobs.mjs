// Tests for pi/bg-jobs.ts cancellation (run with `node --test pi/test-bg-jobs.mjs`).
// They start real process trees and end them through the extension's own functions and its `bg_cancel` tool.
// Loads the TypeScript extension through Pi's jiti runtime, resolving @earendil-works/pi-coding-agent,
// @earendil-works/pi-ai and typebox from PI_PACKAGE_DIR, `which pi`, or standard install paths.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function findCodingAgentDir() {
	const candidates = [];
	if (process.env.PI_PACKAGE_DIR) candidates.push(process.env.PI_PACKAGE_DIR);
	try {
		const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
		let cur = piBin ? path.dirname(realpathSync(piBin)) : "";
		for (let i = 0; cur && i < 6; i++) {
			const pkgPath = path.join(cur, "package.json");
			if (existsSync(pkgPath) && JSON.parse(readFileSync(pkgPath, "utf8")).name === "@earendil-works/pi-coding-agent") {
				candidates.push(cur);
				break;
			}
			if (path.dirname(cur) === cur) break;
			cur = path.dirname(cur);
		}
	} catch {}
	candidates.push(
		path.join(os.homedir(), ".local/node/lib/node_modules/@earendil-works/pi-coding-agent"),
		path.join(os.homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent"),
		"/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
		"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
	);
	const found = candidates.find((p) => existsSync(path.join(p, "package.json")));
	assert.ok(found, "could not find @earendil-works/pi-coding-agent; set PI_PACKAGE_DIR");
	return found;
}

const codingAgentDir = findCodingAgentDir();
const require = createRequire(path.join(codingAgentDir, "package.json"));
const { createJiti } = require("jiti");
const alias = { "@earendil-works/pi-coding-agent": path.join(codingAgentDir, "dist", "index.js") };
for (const pkg of ["typebox", "@sinclair/typebox"]) {
	try {
		alias[pkg] = require.resolve(pkg);
	} catch {}
}
// pi-ai exports an ES module only, which `require.resolve` refuses: find its entry file beside the coding agent
// (a source checkout, a nested install, or a sibling in node_modules).
const piAi = [
	path.join(codingAgentDir, "..", "ai", "dist", "index.js"),
	path.join(codingAgentDir, "node_modules", "@earendil-works", "pi-ai", "dist", "index.js"),
	path.join(codingAgentDir, "..", "pi-ai", "dist", "index.js"),
].find((p) => existsSync(p));
assert.ok(piAi, "could not find @earendil-works/pi-ai beside the coding agent");
alias["@earendil-works/pi-ai"] = piAi;
// The extension keeps its state under ~/tmp/pi-bg-jobs. Give the tests a home of their own.
const home = mkdtempSync(path.join(os.tmpdir(), "bg-jobs-test-"));
process.env.HOME = home;
const jiti = createJiti(import.meta.url, { alias });
const mod = await jiti.import(path.join(here, "bg-jobs.ts"));
const { processTable, protectedPids, jobTree, terminateTree } = mod;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const timeoutBin = ["timeout", "gtimeout"].find((name) => {
	try {
		execFileSync(name, ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
});
const row = (pid, ppid, pgid, stat = "S", args = "x", started = "Thu Dec 17 13:00:00 2026") => [pid, { pid, ppid, pgid, stat, started, args }];
const alive = (pid) => {
	const found = processTable().get(pid);
	return Boolean(found) && !found.stat.startsWith("Z");
};
/** Start `script` as a detached bash, as bg_spawn starts its wrapper, and wait until `count` descendants exist. */
async function start(script, count) {
	const child = spawn("bash", ["-c", script], { detached: true, stdio: "ignore" });
	child.on("exit", () => {});
	for (let i = 0; i < 100; i++) {
		const tree = jobTree(child.pid, processTable());
		if (tree.live.length >= count) return { child, pids: tree.live.map((r) => r.pid), tree };
		await sleep(50);
	}
	throw new Error(`the test job never reached ${count} processes`);
}

test("processTable sees this process and its parent", () => {
	const table = processTable();
	const me = table.get(process.pid);
	assert.ok(me, "this process is in the table");
	assert.equal(me.ppid, process.ppid);
	assert.match(me.started, /^\S+ +\S+ +\d+ +[\d:]+ +\d{4}$/);
	assert.ok(me.args.includes("node") || me.args.includes("test-bg-jobs"), me.args);
	const keep = protectedPids(table);
	for (const pid of [0, 1, process.pid, process.ppid]) assert.ok(keep.has(pid), `pid ${pid} is protected`);
});

test("jobTree: descendants, groups a member leads, orphans by group, never zombies or protected processes", () => {
	const table = new Map([
		row(1, 0, 1), row(50, 1, 50), row(60, 50, 60), // 60 stands for Pi, 50 for its parent
		row(100, 60, 100), // the wrapper: detached, so it leads group 100
		row(101, 100, 101), // `timeout`: a group of its own
		row(102, 101, 101), row(103, 102, 101),
		row(104, 100, 100, "Z"), // a zombie child
		row(200, 1, 101), // its parent exited: only the group ties it to the job
		row(300, 1, 300), row(301, 300, 300), // someone else's job
		row(400, 60, 60), // another child of Pi, in Pi's group
	]);
	const keep = protectedPids(table, 60);
	assert.deepEqual([...keep].sort((a, b) => a - b), [0, 1, 50, 60]);
	const tree = jobTree(100, table, new Map(), keep);
	assert.deepEqual(tree.live.map((r) => r.pid).sort((a, b) => a - b), [100, 101, 102, 103, 200]);
	assert.deepEqual([...tree.groups].sort((a, b) => a - b), [100, 101]);
	// The wrapper has gone. What was seen before is still found, unless its PID now belongs to a later process.
	table.delete(100);
	const known = new Map([[101, "Thu Dec 17 13:00:00 2026"], [102, "Thu Dec 17 13:00:00 2026"], [300, "Thu Dec 17 12:00:00 2026"]]);
	const later = jobTree(100, table, known, keep);
	assert.deepEqual(later.live.map((r) => r.pid).sort((a, b) => a - b), [101, 102, 103, 200]);
	assert.deepEqual([...later.groups], [101]);
	// A job that somehow sits in Pi's own group is still found by descent, but that group is never signalled.
	const shared = new Map([row(1, 0, 1), row(60, 1, 60), row(100, 60, 60), row(101, 100, 60), row(400, 60, 60)]);
	const inside = jobTree(100, shared, new Map(), protectedPids(shared, 60));
	assert.deepEqual(inside.live.map((r) => r.pid).sort((a, b) => a - b), [100, 101]);
	assert.equal(inside.groups.size, 0);
});

test("terminateTree ends a plain tree with SIGTERM", async () => {
	const job = await start("sleep 300 & sleep 301 & wait # _pi_bg_finish", 3);
	const result = await terminateTree(job.child.pid);
	assert.equal(result.survivors.length, 0);
	assert.equal(result.killed, 0);
	assert.ok(result.found >= 3, `found ${result.found}`);
	for (const pid of job.pids) assert.equal(alive(pid), false, `pid ${pid}`);
});

test("terminateTree reaches a process that left the wrapper's group (GNU timeout)", { skip: !timeoutBin && "no GNU timeout on PATH" }, async () => {
	// The shape of a real bg_spawn job: wrapper bash, then `timeout`, which makes its own group, then the work.
	// Like the real wrapper it traps TERM, and bash runs a trap only after the foreground child has ended.
	const job = await start(`trap 'exit 143' TERM; ${timeoutBin} -k 5s 300s bash -c 'sleep 302 & sleep 303; wait' ; : # _pi_bg_finish`, 5);
	const table = processTable();
	const groups = new Set(job.pids.map((pid) => table.get(pid).pgid));
	assert.ok(groups.size >= 2, "timeout runs in a group of its own, so one group signal cannot reach it");
	// What the old cancel did: one SIGTERM to the wrapper's group. The work goes on.
	process.kill(-job.child.pid, "SIGTERM");
	await sleep(300);
	const left = job.pids.filter(alive);
	assert.equal(left.length, job.pids.length, `after the old cancel ${left.length} of ${job.pids.length} processes are still running`);
	const result = await terminateTree(job.child.pid);
	assert.equal(result.survivors.length, 0);
	for (const pid of job.pids) assert.equal(alive(pid), false, `pid ${pid}`);
});

test("terminateTree falls back to SIGKILL and reports it", async () => {
	const job = await start("trap '' TERM; (trap '' TERM; while :; do sleep 1; done) & while :; do sleep 1; done # _pi_bg_finish", 3);
	const result = await terminateTree(job.child.pid, { graceMs: 600, killWaitMs: 3000 });
	assert.equal(result.survivors.length, 0);
	assert.ok(result.killed >= 2, `needed SIGKILL for ${result.killed}`);
	for (const pid of job.pids) assert.equal(alive(pid), false, `pid ${pid}`);
});

test("terminateTree signals nothing when the PID is not a wrapper, and nothing when the job is gone", async () => {
	const other = spawn("bash", ["-c", "sleep 300; :"], { detached: true, stdio: "ignore" });
	await sleep(200);
	const result = await terminateTree(other.pid);
	assert.equal(result.notOurs?.pid, other.pid);
	assert.equal(alive(other.pid), true, "a process that is not a bg-jobs wrapper is left alone");
	process.kill(-other.pid, "SIGKILL");
	await sleep(200);
	// The wrapper is gone: nothing is found, and the result says that this is not proof that nothing runs.
	assert.deepEqual(await terminateTree(other.pid), { found: 0, killed: 0, survivors: [], wrapperGone: true });
});

test("bg_spawn then bg_cancel: the tool ends the tree and says so", { skip: !timeoutBin && "no GNU timeout on PATH" }, async () => {
	const tools = {};
	const handlers = {};
	const sent = [];
	mod.default({
		registerTool: (def) => { tools[def.name] = def; },
		registerCommand: () => {},
		on: (name, handler) => { handlers[name] = handler; },
		sendMessage: (message) => { sent.push(typeof message === "string" ? message : JSON.stringify(message)); },
	});
	const ctx = { cwd: home, hasUI: false, ui: { notify() {}, setStatus() {} } };
	await handlers.session_start?.({}, ctx);
	const log = path.join(home, "job.log");
	const spawned = await tools.bg_spawn.execute("t1", {
		jobs: [{ name: "held", command: `${timeoutBin} -k 5s 300s bash -c 'sleep 304 & sleep 305; wait'`, logPath: log }],
	}, undefined, undefined, ctx);
	const batchId = /batch-[a-z0-9-]+/.exec(spawned.content[0].text)[0];
	const wrapper = Number(/pid=(\d+)/.exec(spawned.content[0].text)[1]);
	let pids = [];
	for (let i = 0; i < 100 && pids.length < 5; i++) {
		await sleep(50);
		pids = jobTree(wrapper, processTable()).live.map((r) => r.pid);
	}
	assert.ok(pids.length >= 5, `the job has ${pids.length} processes`);
	const cancelled = await tools.bg_cancel.execute("t2", { batchId }, undefined, undefined, ctx);
	assert.notEqual(cancelled.isError, true, cancelled.content[0].text);
	assert.match(cancelled.content[0].text, /^Cancelled held \(job-[a-z0-9-]+\): \d+ process\(es\) ended.*none left in the process table\.$/);
	for (const pid of pids) assert.equal(alive(pid), false, `pid ${pid}`);
	// The wrapper's exit (143) arrives while the tree is being ended. It is a cancellation, not a failure.
	await sleep(500);
	const status = await tools.bg_status.execute("t4", { batchId }, undefined, undefined, ctx);
	assert.match(status.content[0].text, /cancelled/);
	assert.doesNotMatch(status.content[0].text, /\[failed\]/);
	for (const message of sent) assert.doesNotMatch(message, /\[failed\] held/, message);
	const again = await tools.bg_cancel.execute("t3", { batchId }, undefined, undefined, ctx);
	assert.equal(again.content[0].text, "No running matching jobs to cancel.");
	await handlers.session_shutdown?.({}, ctx);
});

test.after(() => rmSync(home, { recursive: true, force: true }));
