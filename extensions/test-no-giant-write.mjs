// Unit tests for pi/no-giant-write.ts (run with `node --test pi/test-no-giant-write.mjs`).
// Loads the TypeScript extension through Pi's jiti runtime, resolving @earendil-works/pi-coding-agent
// and typebox from PI_PACKAGE_DIR, `which pi`, or standard install paths.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const alias = {
	"@earendil-works/pi-coding-agent": path.join(codingAgentDir, "dist", "index.js"),
};
for (const pkg of ["typebox", "@sinclair/typebox"]) {
	try {
		alias[pkg] = require.resolve(pkg);
	} catch {}
}
const jiti = createJiti(import.meta.url, { alias });
const mod = await jiti.import(path.join(here, "no-giant-write.ts"));

const {
	MAX_NEW_WRITE_BYTES,
	MAX_OVERWRITE_BYTES,
	MAX_APPEND_BYTES,
	MAX_EDIT_NEW_BYTES,
	TOOL_ORDER_BARRIER_SYMBOL,
	TOOL_ORDER_AWARE_SYMBOL,
	TOOL_ORDER_BEFORE_EXECUTE_SYMBOL,
	resolvePath,
	checkWriteRefusal,
	checkEditRefusal,
} = mod;

function setupExtension() {
	const tools = new Map();
	const handlers = new Map();
	mod.default({
		registerTool(def) {
			tools.set(def.name, def);
		},
		on(name, handler) {
			handlers.set(name, handler);
		},
	});
	return { tools, handlers };
}

test("checkWriteRefusal enforces <= 24 KiB on new files and <= 16 KiB on overwrites", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "no-giant-write-"));
	try {
		assert.equal(checkWriteRefusal("fresh.txt", "a".repeat(MAX_NEW_WRITE_BYTES), dir), undefined);
		const newTooBig = checkWriteRefusal("fresh.txt", "a".repeat(MAX_NEW_WRITE_BYTES + 1), dir);
		assert.match(newTooBig, /single-shot `write`/);

		// UTF-8 multi-byte characters are counted in bytes, not code units.
		const multibyteOver = "é".repeat(MAX_NEW_WRITE_BYTES / 2 + 1);
		assert.match(checkWriteRefusal("utf8.txt", multibyteOver, dir), /single-shot `write`/);

		// Existing file uses the tighter 12 KiB overwrite cap.
		writeFileSync(path.join(dir, "existing.txt"), "seed\n", "utf8");
		assert.equal(checkWriteRefusal("existing.txt", "b".repeat(MAX_OVERWRITE_BYTES), dir), undefined);
		const overTooBig = checkWriteRefusal("existing.txt", "b".repeat(MAX_OVERWRITE_BYTES + 1), dir);
		assert.match(overTooBig, /overwrite of existing file/);

		// Escape hatch allows intentional large writes when explicitly marked.
		const escaped = "// giant-write: ok\n" + "c".repeat(MAX_NEW_WRITE_BYTES + 100);
		assert.equal(checkWriteRefusal("existing.txt", escaped, dir), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("checkEditRefusal enforces <= 32 KiB combined newText across edits", () => {
	assert.equal(
		checkEditRefusal([{ newText: "x".repeat(16_000) }, { newText: "y".repeat(16_768) }], "doc.tex"),
		undefined,
	);
	const blocked = checkEditRefusal(
		[{ newText: "x".repeat(16_000) }, { newText: "y".repeat(16_769) }],
		"doc.tex",
	);
	assert.match(blocked, /combined newText/);
	assert.equal(
		checkEditRefusal([{ newText: "/* giant-write: ok */\n" + "z".repeat(MAX_EDIT_NEW_BYTES + 500) }], "doc.tex"),
		undefined,
	);
});

test("append_file tool appends <= 24 KiB chunks, rejects missing files and oversized chunks", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "no-giant-append-"));
	try {
		const { tools } = setupExtension();
		const appendTool = tools.get("append_file");
		assert.ok(appendTool, "append_file tool must be registered");

		const missing = await appendTool.execute("1", { path: "missing.txt", content: "hi" }, undefined, undefined, {
			cwd: dir,
		});
		assert.equal(missing.isError, true);
		assert.match(missing.content[0].text, /does not exist/);

		writeFileSync(path.join(dir, "big.txt"), "chunk1\n", "utf8");
		const ok = await appendTool.execute("2", { path: "big.txt", content: "chunk2\n" }, undefined, undefined, {
			cwd: dir,
		});
		assert.equal(ok.isError, undefined);
		assert.equal(readFileSync(path.join(dir, "big.txt"), "utf8"), "chunk1\nchunk2\n");

		const tooBig = await appendTool.execute(
			"3",
			{ path: "big.txt", content: "q".repeat(MAX_APPEND_BYTES + 1) },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(tooBig.isError, true);
		assert.match(tooBig.content[0].text, /Split into smaller chunks/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("before_agent_start injects guideline once and tool_call blocks oversized write/edit/append_file", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "no-giant-hooks-"));
	try {
		const { handlers } = setupExtension();
		const beforeStart = handlers.get("before_agent_start");
		const onToolCall = handlers.get("tool_call");
		assert.ok(beforeStart && onToolCall);

		const guidelines = [];
		await beforeStart({ systemPromptOptions: { promptGuidelines: guidelines } });
		await beforeStart({ systemPromptOptions: { promptGuidelines: guidelines } });
		assert.equal(guidelines.length, 1);
		assert.match(guidelines[0], /giant single-shot/);

		const ctx = { cwd: dir };
		assert.equal(
			await onToolCall({ toolName: "write", input: { path: "small.txt", content: "ok" } }, ctx),
			undefined,
		);
		const wBlocked = await onToolCall(
			{ toolName: "write", input: { path: "huge.txt", content: "a".repeat(MAX_NEW_WRITE_BYTES + 1) } },
			ctx,
		);
		assert.equal(wBlocked.block, true);

		const eBlocked = await onToolCall(
			{ toolName: "edit", input: { path: "doc.tex", edits: [{ newText: "b".repeat(MAX_EDIT_NEW_BYTES + 1) }] } },
			ctx,
		);
		assert.equal(eBlocked.block, true);

		const aBlocked = await onToolCall(
			{ toolName: "append_file", input: { path: "doc.tex", content: "c".repeat(MAX_APPEND_BYTES + 1) } },
			ctx,
		);
		assert.equal(aBlocked.block, true);

		assert.equal(
			await onToolCall(
				{ toolName: "append_file", input: { path: "doc.tex", content: "c".repeat(MAX_APPEND_BYTES) } },
				ctx,
			),
			undefined,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolvePath strips leading @ and expands ~/ identically to Pi built-in file tools", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "no-giant-path-"));
	try {
		assert.equal(resolvePath("@sub/a.txt", dir), path.resolve(dir, "sub/a.txt"));
		assert.equal(resolvePath("~/foo.txt", dir), path.resolve(os.homedir(), "foo.txt"));
		assert.equal(resolvePath("@~/foo.txt", dir), path.resolve(os.homedir(), "foo.txt"));

		writeFileSync(path.join(dir, "at.txt"), "one\n", "utf8");
		assert.match(checkWriteRefusal("@at.txt", "x".repeat(MAX_OVERWRITE_BYTES + 1), dir), /overwrite of existing file/);

		const { tools } = setupExtension();
		const res = await tools.get("append_file").execute("a1", { path: "@at.txt", content: "two\n" }, undefined, undefined, {
			cwd: dir,
		});
		assert.equal(res.isError, undefined);
		assert.equal(readFileSync(path.join(dir, "at.txt"), "utf8"), "one\ntwo\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preflight avoids stale existsSync overwrite refusal after same-turn bash(rm) and defers accurately via tool-order before-execute", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "no-giant-preflight-"));
	const g = globalThis;
	const prevBarrier = g[TOOL_ORDER_BARRIER_SYMBOL];
	try {
		const target = path.join(dir, "main.rs");
		writeFileSync(target, "old\n", "utf8");
		const midPayload = "x".repeat(MAX_OVERWRITE_BYTES + 2048); // > 16 KiB overwrite cap, <= 24 KiB new-file cap
		const ctx = { cwd: dir };

		// 1. Standalone (no tool-order barrier):
		delete g[TOOL_ORDER_BARRIER_SYMBOL];
		const { handlers } = setupExtension();
		const onToolCall = handlers.get("tool_call");
		const onTurnEnd = handlers.get("turn_end");

		// Without prior shell call, existing file is blocked as overwrite (> 16 KiB).
		const directBlock = await onToolCall({ toolName: "write", input: { path: "main.rs", content: midPayload } }, ctx);
		assert.equal(directBlock?.block, true);
		assert.match(directBlock.reason, /overwrite of existing file/);

		// After an earlier sibling `bash` in the same turn (e.g. `rm -f main.rs`), preflight does NOT falsely reject 18 KiB write.
		assert.equal(await onToolCall({ toolName: "bash", input: { command: "rm -f main.rs" } }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "write", input: { path: "main.rs", content: midPayload } }, ctx), undefined);

		// Repeated `write` to a new file in the same turn still catches the second write as an overwrite.
		assert.equal(await onToolCall({ toolName: "write", input: { path: "fresh.rs", content: "seed\n" } }, ctx), undefined);
		const secondWrite = await onToolCall({ toolName: "write", input: { path: "fresh.rs", content: midPayload } }, ctx);
		assert.equal(secondWrite?.block, true);
		assert.match(secondWrite.reason, /overwrite of existing file/);

		// `turn_end` resets turn tracking so a subsequent turn sees existing files again.
		onTurnEnd();
		const afterReset = await onToolCall({ toolName: "write", input: { path: "main.rs", content: midPayload } }, ctx);
		assert.equal(afterReset?.block, true);

		// 2. With tool-order barrier active: preflight enforces only pure new-file cap, and post-barrier
		//    `before-execute` checks real disk state after earlier sibling tools settle.
		g[TOOL_ORDER_BARRIER_SYMBOL] = {
			waitBeforeExecute: async () => undefined,
			finish: () => {},
		};
		setupExtension(); // second call also verifies `/reload` idempotency!
		const aware = g[TOOL_ORDER_AWARE_SYMBOL];
		assert.ok(aware instanceof Set && aware.has("append_file"));
		const writeHooks = g[TOOL_ORDER_BEFORE_EXECUTE_SYMBOL]?.get("write");
		assert.equal(writeHooks?.size, 1, "reloading no-giant-write must replace hook in place, not duplicate");

		// Preflight allows 18 KiB (`<= 24 KiB`) even while `main.rs` still exists pre-`rm`, but still blocks > 24 KiB.
		assert.equal(await onToolCall({ toolName: "write", input: { path: "main.rs", content: midPayload } }, ctx), undefined);
		const hugeBlock = await onToolCall(
			{ toolName: "write", input: { path: "main.rs", content: "y".repeat(MAX_NEW_WRITE_BYTES + 1) } },
			ctx,
		);
		assert.equal(hugeBlock?.block, true);

		// Post-barrier hook still refuses while `main.rs` exists (e.g. after `bash("echo hi")`)...
		const hook = writeHooks.get("no-giant-write");
		assert.match(await hook("w1", { path: "main.rs", content: midPayload }, ctx), /overwrite of existing file/);
		// ...and ALLOWS once `rm` actually removed `main.rs`!
		rmSync(target);
		assert.equal(await hook("w2", { path: "main.rs", content: midPayload }, ctx), undefined);
	} finally {
		if (prevBarrier === undefined) delete g[TOOL_ORDER_BARRIER_SYMBOL];
		else g[TOOL_ORDER_BARRIER_SYMBOL] = prevBarrier;
		rmSync(dir, { recursive: true, force: true });
	}
});
