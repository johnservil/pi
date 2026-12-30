// Unit & live concurrency integration tests for pi/tool-order.ts
// Run with: `node --test pi/test-tool-order.mjs`
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
		if (piBin) {
			let cur = path.dirname(realpathSync(piBin));
			for (let i = 0; i < 6; i++) {
				const pkgPath = path.join(cur, "package.json");
				if (existsSync(pkgPath)) {
					try {
						const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
						if (pkg.name === "@earendil-works/pi-coding-agent") {
							candidates.push(cur);
							break;
						}
					} catch {}
				}
				const parent = path.dirname(cur);
				if (parent === cur) break;
				cur = parent;
			}
		}
	} catch {}
	const home = os.homedir();
	candidates.push(
		path.join(home, ".local/node/lib/node_modules/@earendil-works/pi-coding-agent"),
		"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
		"/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
	);
	for (const c of candidates) {
		if (existsSync(path.join(c, "package.json"))) return c;
	}
	throw new Error("Could not locate @earendil-works/pi-coding-agent; set PI_PACKAGE_DIR.");
}

const codingAgentDir = findCodingAgentDir();
const req = createRequire(path.join(codingAgentDir, "package.json"));
const { createJiti } = req("jiti");
const alias = {
	"@earendil-works/pi-coding-agent": path.join(codingAgentDir, "dist", "index.js"),
};
for (const pkg of ["typebox", "@sinclair/typebox"]) {
	try {
		alias[pkg] = req.resolve(pkg);
	} catch {}
}
const jiti = createJiti(import.meta.url, { alias });

const mod = await jiti.import(path.join(here, "tool-order.ts"));
const { default: registerExt, ToolOrderScheduler, canonicalPath, classifyToolCall, computeDependencies, isPathInside, PARALLEL_OK_MARKER } = mod;

function createMockPi() {
	const handlers = new Map();
	const tools = new Map();
	const pi = {
		registerTool(def) {
			tools.set(def.name, def);
		},
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
	};
	registerExt(pi);
	async function emit(event, payload, ctx = { cwd: process.cwd() }) {
		let last;
		for (const fn of handlers.get(event) ?? []) {
			const res = await fn(payload, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	}
	return { tools, emit };
}

/** Mimic Pi's `executeToolCallsParallel`: sequential preflight -> `Promise.all` execute. */
async function runParallelBatch(harness, calls, cwd, opts = {}) {
	await harness.emit("message_end", { message: { role: "assistant" } }, { cwd });
	const ctx = {
		cwd,
		sessionManager: {
			getSessionId: () => "test-session",
			getSessionFile: () => undefined,
		},
	};
	const tasks = [];

	for (const c of calls) {
		await harness.emit("tool_execution_start", { toolCallId: c.id, toolName: c.name, args: c.args, parentToolCallId: c.parentToolCallId }, ctx);
		if (opts.blockId === c.id) {
			await harness.emit(
				"tool_execution_end",
				{ toolCallId: c.id, toolName: c.name, result: { content: [{ type: "text", text: "blocked by policy" }] }, isError: true },
				ctx,
			);
			tasks.push(async () => ({ id: c.id, blocked: true, isError: true }));
			continue;
		}
		const tcRes = await harness.emit("tool_call", { toolCallId: c.id, toolName: c.name, input: c.args, parentToolCallId: c.parentToolCallId }, ctx);
		if (tcRes?.block) {
			await harness.emit(
				"tool_execution_end",
				{ toolCallId: c.id, toolName: c.name, result: { content: [{ type: "text", text: tcRes.reason }] }, isError: true },
				ctx,
			);
			tasks.push(async () => ({ id: c.id, blocked: true, reason: tcRes.reason, isError: true }));
			continue;
		}
		const tool = harness.tools.get(c.name);
		assert.ok(tool, `expected tool ${c.name} to be registered`);
		tasks.push(async () => {
			try {
				const res = await tool.execute(c.id, c.args, c.signal, undefined, ctx);
				const isError = res?.isError === true;
				await harness.emit("tool_execution_end", { toolCallId: c.id, toolName: c.name, result: res, isError }, ctx);
				return { id: c.id, res, isError };
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const res = { content: [{ type: "text", text: msg }], isError: true };
				await harness.emit("tool_execution_end", { toolCallId: c.id, toolName: c.name, result: res, isError: true }, ctx);
				return { id: c.id, res, isError: true, error: msg };
			}
		});
	}

	const outcomes = await Promise.all(tasks.map((t) => t()));
	await harness.emit("turn_end", { entries: [] }, ctx);
	return outcomes;
}

test("canonicalPath resolves relative paths, symlinks, and non-existent children under symlinked dirs", () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-canon-"));
	try {
		const realDir = path.join(tmp, "real");
		const linkDir = path.join(tmp, "link");
		mkdirSync(realDir);
		symlinkSync(realDir, linkDir);
		const fileA = path.join(realDir, "a.txt");
		writeFileSync(fileA, "hi");

		assert.equal(canonicalPath("a.txt", realDir), canonicalPath(path.join(linkDir, "a.txt"), tmp));
		assert.equal(canonicalPath("./a.txt", realDir), canonicalPath("@a.txt", realDir));
		// Non-existent child under symlinked directory still resolves identically:
		assert.equal(canonicalPath(path.join(realDir, "sub", "new.txt"), tmp), canonicalPath(path.join(linkDir, "sub", "new.txt"), tmp));
		assert.ok(isPathInside(canonicalPath(path.join(realDir, "sub", "new.txt"), tmp), canonicalPath(linkDir, tmp)));
		assert.ok(!isPathInside(canonicalPath(path.join(tmp, "real2", "a.txt"), tmp), canonicalPath(realDir, tmp)));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("pure hazard graph preserves parallelism on independent files and orders all hazards", () => {
	const cwd = "/tmp/demo";
	const rec = (id, name, args) => ({ id, toolName: name, wrapped: true, cls: classifyToolCall(name, args, cwd) });

	// Independent edits and reads: zero dependencies.
	const c0 = rec("c0", "edit", { path: "a.rs" });
	const c1 = rec("c1", "edit", { path: "b.rs" });
	const c2 = rec("c2", "read", { path: "c.rs" });
	assert.deepEqual(computeDependencies([c0], c1.cls), []);
	assert.deepEqual(computeDependencies([c0, c1], c2.cls), []);

	// Same-file read after edit waits (not failFast).
	const rA = rec("rA", "read", { path: "./a.rs" });
	assert.deepEqual(computeDependencies([c0, c1], rA.cls), [{ id: "c0", label: "edit (a.rs)", failFast: false }]);

	// Tree scan inside vs outside edited subtree.
	const editSub = rec("es", "edit", { path: "src/foo.rs" });
	assert.equal(computeDependencies([editSub], classifyToolCall("grep", { path: "src" }, cwd)).length, 1);
	assert.equal(computeDependencies([editSub], classifyToolCall("grep", { path: "docs" }, cwd)).length, 0);

	// Shell waits on earlier writes (failFast) and reads (non-failFast).
	const sh = rec("sh", "bash", { command: "cargo test" });
	assert.deepEqual(computeDependencies([c0, c1, c2], sh.cls), [
		{ id: "c0", label: "edit (a.rs)", failFast: true },
		{ id: "c1", label: "edit (b.rs)", failFast: true },
		{ id: "c2", label: "read (c.rs)", failFast: false },
	]);

	// Second shell serializes by default, but `# tool-order: parallel-ok` skips shell->shell edge while keeping write->shell!
	const sh2 = rec("sh2", "bash", { command: "echo hi" });
	assert.deepEqual(
		computeDependencies([c0, sh], sh2.cls).map((d) => d.id),
		["c0", "sh"],
	);
	const sh2Par = rec("sh2p", "bash", { command: `${PARALLEL_OK_MARKER}\necho hi` });
	assert.deepEqual(
		computeDependencies([c0, sh], sh2Par.cls).map((d) => d.id),
		["c0"],
	);
});

test("live Promise.all: edit + bash on the same file always runs edit first so bash sees updated bytes", async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-e2e-"));
	try {
		const target = path.join(tmp, "code.py");
		const harness = createMockPi();
		for (let round = 0; round < 5; round++) {
			writeFileSync(target, `VAL = "before-${round}"\n`);
			const outcomes = await runParallelBatch(
				harness,
				[
					{ id: `e${round}`, name: "edit", args: { path: target, edits: [{ oldText: `before-${round}`, newText: `after-${round}` }] } },
					{ id: `b${round}`, name: "bash", args: { command: `cat "${target}"` } },
				],
				tmp,
			);
			assert.equal(outcomes[0].isError, false, `edit failed on round ${round}`);
			assert.equal(outcomes[1].isError, false, `bash failed on round ${round}`);
			const bashText = outcomes[1].res.content.map((p) => p.text).join("");
			assert.match(bashText, new RegExp(`VAL = "after-${round}"`), `bash saw stale file on round ${round}: ${bashText}`);
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("live fail-fast: failed edit skips downstream bash so stale builds/commits never run", async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-ff-"));
	try {
		const target = path.join(tmp, "file.txt");
		const sentinel = path.join(tmp, "ran.txt");
		writeFileSync(target, "hello\n");
		const harness = createMockPi();

		const outcomes = await runParallelBatch(
			harness,
			[
				{ id: "e1", name: "edit", args: { path: target, edits: [{ oldText: "NONEXISTENT", newText: "new" }] } },
				{ id: "b1", name: "bash", args: { command: `echo RAN > "${sentinel}"` } },
			],
			tmp,
		);
		assert.equal(outcomes[0].isError, true);
		assert.equal(outcomes[1].isError, true);
		assert.equal(existsSync(sentinel), false, "downstream bash must NOT run when earlier edit failed");
		const msg = outcomes[1].res.content.map((p) => p.text).join("");
		assert.match(msg, /tool-order: skipped `bash` because earlier `edit/);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("live fail-fast when earlier edit is blocked in preflight before bash starts", async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-blk-"));
	try {
		const target = path.join(tmp, "file.txt");
		const sentinel = path.join(tmp, "ran.txt");
		writeFileSync(target, "hello\n");
		const harness = createMockPi();

		const outcomes = await runParallelBatch(
			harness,
			[
				{ id: "e1", name: "edit", args: { path: target, edits: [{ oldText: "hello", newText: "world" }] } },
				{ id: "b1", name: "bash", args: { command: `echo RAN > "${sentinel}"` } },
			],
			tmp,
			{ blockId: "e1" },
		);
		assert.equal(outcomes[0].blocked, true);
		assert.equal(outcomes[1].isError, true);
		assert.equal(existsSync(sentinel), false, "downstream bash must NOT run when earlier edit was blocked in preflight");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("live Promise.all: write -> edit -> read chain and bash -> edit chain run in exact source order", async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-chain-"));
	try {
		const f1 = path.join(tmp, "seq.txt");
		const f2 = path.join(tmp, "from-bash.txt");
		const harness = createMockPi();

		const r1 = await runParallelBatch(
			harness,
			[
				{ id: "w1", name: "write", args: { path: f1, content: "step-1\n" } },
				{ id: "e1", name: "edit", args: { path: f1, edits: [{ oldText: "step-1", newText: "step-2" }] } },
				{ id: "r1", name: "read", args: { path: f1 } },
			],
			tmp,
		);
		assert.equal(r1[0].isError, false);
		assert.equal(r1[1].isError, false);
		assert.equal(r1[2].isError, false);
		assert.match(r1[2].res.content.map((p) => p.text).join(""), /step-2/);

		const r2 = await runParallelBatch(
			harness,
			[
				{ id: "b1", name: "bash", args: { command: `printf 'seed\n' > "${f2}"` } },
				{ id: "e2", name: "edit", args: { path: f2, edits: [{ oldText: "seed", newText: "patched" }] } },
			],
			tmp,
		);
		assert.equal(r2[0].isError, false);
		assert.equal(r2[1].isError, false);
		assert.equal(readFileSync(f2, "utf8"), "patched\n");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("scheduler allows true concurrency for independent files and blocks unwrapped conflicting custom tools", async () => {
	const scheduler = new ToolOrderScheduler();
	const cwd = "/tmp/par";
	scheduler.recordStart("eA", "edit", { path: "a.txt" }, cwd, true);
	scheduler.recordStart("eB", "edit", { path: "b.txt" }, cwd, true);
	scheduler.recordStart("appA", "append_file", { path: "a.txt" }, cwd, false);

	// Unwrapped append_file on a.txt must be blocked while edit(a.txt) is still pending!
	const reason = scheduler.unwrappedConflictReason("appA");
	assert.ok(reason && reason.includes("refusing concurrent `append_file (a.txt)`"));

	// Independent edits on a.txt and b.txt must overlap (rendezvous proves true parallelism).
	let arrived = 0;
	let releaseBoth;
	const gate = new Promise((r) => {
		releaseBoth = r;
	});
	async function runEdit(id) {
		assert.equal(await scheduler.waitBeforeExecute(id), undefined);
		arrived += 1;
		if (arrived === 2) releaseBoth();
		await gate;
		scheduler.finish(id, true);
	}
	await Promise.all([runEdit("eA"), runEdit("eB")]);
	assert.equal(arrived, 2);
});

test("waiting on a barrier respects AbortSignal and nested calls never deadlock", async () => {
	const scheduler = new ToolOrderScheduler();
	const cwd = "/tmp/abort";
	scheduler.recordStart("e1", "edit", { path: "x.txt" }, cwd, true);
	scheduler.recordStart("b1", "bash", { command: "echo hi" }, cwd, true);

	// Nested call ID (not registered in top-level batch) never waits:
	assert.equal(await scheduler.waitBeforeExecute("b1/1"), undefined);

	// Aborting while waiting rejects causally and instantaneously on the next microtask:
	const ac = new AbortController();
	const waiting = scheduler.waitBeforeExecute("b1", ac.signal);
	queueMicrotask(() => ac.abort());
	await assert.rejects(() => waiting, /Operation aborted/);
	scheduler.reset();
});

test("causal race proof: latched writer + immediate bash fails without barrier and succeeds deterministically with tool-order", async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-causal-"));
	try {
		const target = path.join(tmp, "gen.txt");
		writeFileSync(target, "STALE");

		// Without barrier: reader proceeds while writer is still held on an explicit latch, reading STALE.
		let releaseRaw;
		const rawLatch = new Promise((r) => {
			releaseRaw = r;
		});
		const rawWriter = rawLatch.then(() => writeFileSync(target, "FRESH"));
		const rawRead = readFileSync(target, "utf8");
		releaseRaw();
		await rawWriter;
		assert.equal(rawRead, "STALE", "without barrier, concurrent reader observes STALE before writer finishes");

		// With tool-order barrier: bash cannot cross waitBeforeExecute until writer finishes, then reads FRESH.
		writeFileSync(target, "STALE");
		const scheduler = new ToolOrderScheduler();
		scheduler.recordStart("w1", "edit", { path: target }, tmp, true);
		scheduler.recordStart("b1", "bash", { command: `cat "${target}"` }, tmp, true);

		let releaseOrdered;
		const orderedLatch = new Promise((r) => {
			releaseOrdered = r;
		});
		let writerStarted;
		const writerReady = new Promise((r) => {
			writerStarted = r;
		});
		let bashEntered = false;

		const orderedWriter = (async () => {
			assert.equal(await scheduler.waitBeforeExecute("w1"), undefined);
			writerStarted();
			await orderedLatch;
			writeFileSync(target, "FRESH");
			scheduler.finish("w1", true);
		})();

		const orderedReader = (async () => {
			assert.equal(await scheduler.waitBeforeExecute("b1"), undefined);
			bashEntered = true;
			const got = readFileSync(target, "utf8");
			scheduler.finish("b1", true);
			return got;
		})();

		await writerReady;
		// Drain microtasks causally: bash must still be blocked at the barrier.
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(bashEntered, false, "bash must stay blocked at barrier until edit finishes");

		releaseOrdered();
		const [, orderedRead] = await Promise.all([orderedWriter, orderedReader]);
		assert.equal(bashEntered, true);
		assert.equal(orderedRead, "FRESH", "with tool-order barrier, bash reader deterministically observes FRESH");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("all overridden built-in tools preserve defaultActive: false and before_agent_start adds guideline once", async () => {
	const harness = createMockPi();
	for (const name of ["read", "edit", "write", "grep", "find", "ls", "bash", "powershell"]) {
		const def = harness.tools.get(name);
		assert.ok(def, `missing ${name}`);
		assert.equal(def.defaultActive, false, `${name} must set defaultActive: false so inactive tools stay inactive`);
		assert.ok(def.parameters, `${name} must preserve built-in schema`);
	}
	const guidelines = [];
	await harness.emit("before_agent_start", { systemPromptOptions: { promptGuidelines: guidelines } });
	await harness.emit("before_agent_start", { systemPromptOptions: { promptGuidelines: guidelines } });
	assert.equal(guidelines.length, 1);
	assert.match(guidelines[0], /tool-order/);
});

test("post-barrier before-execute hook sees real post-bash disk state and fails-fast downstream bash on refusal", async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-before-exec-"));
	const g = globalThis;
	const prevHooks = g[mod.TOOL_ORDER_BEFORE_EXECUTE_SYMBOL];
	try {
		const target = path.join(tmp, "main.rs");
		writeFileSync(target, "old\n", "utf8");

		const harness = createMockPi();
		const byTool = new Map();
		byTool.set(
			"write",
			new Map([
				[
					"overwrite-guard",
					(_id, params, ctx) => {
						const full = path.resolve(ctx.cwd, params.path);
						if (existsSync(full) && Buffer.byteLength(params.content, "utf8") > 100) {
							return "overwrite-guard: existing file > 100 B";
						}
						return undefined;
					},
				],
			]),
		);
		g[mod.TOOL_ORDER_BEFORE_EXECUTE_SYMBOL] = byTool;

		// Case 1: `[bash("rm -f main.rs"), write("main.rs", 200 B)]` — `rm` finishes BEFORE the
		// post-barrier `before-execute` hook checks `existsSync`, so the write succeeds!
		const ctx = {
			cwd: tmp,
			sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined },
		};
		const calls1 = [
			{ id: "c1", name: "bash", args: { command: "rm -f main.rs" } },
			{ id: "c2", name: "write", args: { path: "main.rs", content: "x".repeat(200) } },
		];
		for (const c of calls1) {
			await harness.emit("tool_execution_start", { toolCallId: c.id, toolName: c.name, args: c.args }, ctx);
			assert.equal(await harness.emit("tool_call", { toolCallId: c.id, toolName: c.name, input: c.args }, ctx), undefined);
		}
		const [r1, r2] = await Promise.all(
			calls1.map((c) => harness.tools.get(c.name).execute(c.id, c.args, undefined, undefined, ctx)),
		);
		assert.notEqual(r1.isError, true);
		assert.notEqual(r2.isError, true);
		assert.equal(readFileSync(target, "utf8"), "x".repeat(200));

		// Case 2: `[bash("true"), write("main.rs", 200 B), bash("echo SHOULD_NOT_RUN")]` — file
		// still exists after `true`, so `before-execute` refuses `write` AND skips downstream `bash`!
		await harness.emit("turn_end", {}, ctx);
		const calls2 = [
			{ id: "d1", name: "bash", args: { command: "true" } },
			{ id: "d2", name: "write", args: { path: "main.rs", content: "y".repeat(200) } },
			{ id: "d3", name: "bash", args: { command: "echo SHOULD_NOT_RUN" } },
		];
		for (const c of calls2) {
			await harness.emit("tool_execution_start", { toolCallId: c.id, toolName: c.name, args: c.args }, ctx);
			assert.equal(await harness.emit("tool_call", { toolCallId: c.id, toolName: c.name, input: c.args }, ctx), undefined);
		}
		const [s1, s2, s3] = await Promise.all(
			calls2.map((c) => harness.tools.get(c.name).execute(c.id, c.args, undefined, undefined, ctx)),
		);
		assert.notEqual(s1.isError, true);
		assert.equal(s2.isError, true);
		assert.match(s2.content[0].text, /overwrite-guard/);
		assert.equal(s3.isError, true);
		assert.match(s3.content[0].text, /skipped `bash`/);
		assert.equal(readFileSync(target, "utf8"), "x".repeat(200), "refused write must leave file untouched");
	} finally {
		if (prevHooks === undefined) delete g[mod.TOOL_ORDER_BEFORE_EXECUTE_SYMBOL];
		else g[mod.TOOL_ORDER_BEFORE_EXECUTE_SYMBOL] = prevHooks;
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("scheduler-aware custom tool serializes write -> append_file -> bash via symbol barrier", async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "tool-order-aware-"));
	const g = globalThis;
	const prevAware = g[mod.TOOL_ORDER_AWARE_SYMBOL];
	try {
		const aware = new Set(["append_file"]);
		g[mod.TOOL_ORDER_AWARE_SYMBOL] = aware;

		const harness = createMockPi();
		const barrier = g[mod.TOOL_ORDER_BARRIER_SYMBOL];
		assert.ok(barrier && typeof barrier.waitBeforeExecute === "function");

		const ctx = {
			cwd: tmp,
			sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined },
		};
		const calls = [
			{ id: "w1", name: "write", args: { path: "big.txt", content: "part1\n" } },
			{ id: "a1", name: "append_file", args: { path: "big.txt", content: "part2\n" } },
			{ id: "b1", name: "bash", args: { command: "cat big.txt" } },
		];
		for (const c of calls) {
			await harness.emit("tool_execution_start", { toolCallId: c.id, toolName: c.name, args: c.args }, ctx);
			assert.equal(await harness.emit("tool_call", { toolCallId: c.id, toolName: c.name, input: c.args }, ctx), undefined);
		}
		const execAppend = async (id, args) => {
			const skip = await barrier.waitBeforeExecute(id);
			assert.equal(skip, undefined);
			try {
				const full = path.join(tmp, args.path);
				writeFileSync(full, readFileSync(full, "utf8") + args.content, "utf8");
				barrier.finish(id, true);
				return { content: [{ type: "text", text: "appended" }] };
			} catch (e) {
				barrier.finish(id, false, String(e));
				throw e;
			}
		};
		const [rw, ra, rb] = await Promise.all([
			harness.tools.get("write").execute("w1", calls[0].args, undefined, undefined, ctx),
			execAppend("a1", calls[1].args),
			harness.tools.get("bash").execute("b1", calls[2].args, undefined, undefined, ctx),
		]);
		assert.notEqual(rw.isError, true);
		assert.notEqual(ra.isError, true);
		assert.notEqual(rb.isError, true);
		assert.match(rb.content[0].text, /part1\npart2/);
	} finally {
		if (prevAware === undefined) delete g[mod.TOOL_ORDER_AWARE_SYMBOL];
		else g[mod.TOOL_ORDER_AWARE_SYMBOL] = prevAware;
		rmSync(tmp, { recursive: true, force: true });
	}
});
