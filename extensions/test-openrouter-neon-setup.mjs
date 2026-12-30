import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "pi-openrouter-neon-setup.sh");

test("creates models.json from scratch with strict google-ai-studio routing", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-neon-setup-"));
	try {
		const out = execFileSync("sh", [script], {
			env: { ...process.env, PI_CODING_AGENT_DIR: dir },
			encoding: "utf8",
		});
		assert.match(out, /Restart pi/);
		const cfg = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
		assert.equal(cfg.$schema, "https://pi.dev/schemas/models.schema.json");
		for (const id of ["~google/gemini-neon-latest", "google/gemini-4-neon"]) {
			assert.deepEqual(cfg.providers.openrouter.modelOverrides[id].compat.openRouterRouting, {
				order: ["google-ai-studio"],
				allow_fallbacks: false,
			});
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("merges into existing models.json without clobbering unrelated providers or overrides and is idempotent", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-neon-merge-"));
	try {
		const existing = {
			$schema: "https://pi.dev/schemas/models.schema.json",
			providers: {
				custom: { baseUrl: "http://127.0.0.1:8080/v1" },
				openrouter: {
					modelOverrides: {
						"anthropic/claude-fable-5": { promptCache: { short: 300, long: 3600 } },
						"~google/gemini-neon-latest": {
							compat: {
								supportsStrictMode: true,
								openRouterRouting: { order: ["google-vertex/global"], allow_fallbacks: true },
							},
						},
					},
				},
			},
		};
		writeFileSync(join(dir, "models.json"), JSON.stringify(existing, null, 2));

		execFileSync("sh", [script], { env: { ...process.env, PI_CODING_AGENT_DIR: dir } });
		const first = readFileSync(join(dir, "models.json"), "utf8");
		execFileSync("sh", [script], { env: { ...process.env, PI_CODING_AGENT_DIR: dir } });
		const second = readFileSync(join(dir, "models.json"), "utf8");
		assert.equal(first, second, "script must be idempotent");

		const cfg = JSON.parse(second);
		assert.deepEqual(cfg.providers.custom, { baseUrl: "http://127.0.0.1:8080/v1" });
		assert.deepEqual(cfg.providers.openrouter.modelOverrides["anthropic/claude-fable-5"], {
			promptCache: { short: 300, long: 3600 },
		});
		assert.equal(cfg.providers.openrouter.modelOverrides["~google/gemini-neon-latest"].compat.supportsStrictMode, true);
		assert.deepEqual(
			cfg.providers.openrouter.modelOverrides["~google/gemini-neon-latest"].compat.openRouterRouting,
			{ order: ["google-ai-studio"], allow_fallbacks: false },
		);
		assert.deepEqual(
			cfg.providers.openrouter.modelOverrides["google/gemini-4-neon"].compat.openRouterRouting,
			{ order: ["google-ai-studio"], allow_fallbacks: false },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--fork-session strips assistant signatures, drops redacted thinking, preserves tool payloads, and writes mode 0600", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-neon-fork-"));
	try {
		const src = join(dir, "2026-12-23T00-00-00-000Z_old-session-id.jsonl");
		const original =
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "old-session-id",
					timestamp: "2026-12-23T00:00:00.000Z",
					cwd: "/home/agent",
				}),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-12-23T00:00:01.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "plan", thinkingSignature: "[{\"type\":\"reasoning.encrypted\"}]" },
							{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque-redacted" },
							{
								type: "toolCall",
								id: "tc1",
								name: "edit",
								arguments: { thinkingSignature: "keep-literal-in-tool-args" },
								thoughtSignature: "opaque-vertex-sig",
							},
							{ type: "text", text: "done", textSignature: "opaque-text-sig" },
						],
					},
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "2026-12-23T00:00:02.000Z",
					message: {
						role: "toolResult",
						toolCallId: "tc1",
						content: [{ type: "text", text: "{\"thinkingSignature\":\"keep-in-tool-result\"}" }],
						details: { thinkingSignature: "keep-in-tool-details" },
					},
				}),
			].join("\n") + "\n";
		writeFileSync(src, original, { mode: 0o600 });

		const out = execFileSync("sh", [script, "--fork-session", src], {
			env: { ...process.env, PI_CODING_AGENT_DIR: dir },
			encoding: "utf8",
		});
		assert.equal(readFileSync(src, "utf8"), original, "original session must stay untouched");
		const m = out.match(/created sanitized fork (.*\.jsonl)/);
		assert.ok(m, `expected fork path in output: ${out}`);
		assert.equal(statSync(m[1]).mode & 0o777, 0o600, "fork must be created with mode 0600");
		const forkLines = readFileSync(m[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.equal(forkLines.length, 3);
		assert.equal(forkLines[0].type, "session");
		assert.equal(forkLines[0].parentSession, realpathSync(src));
		assert.notEqual(forkLines[0].id, "old-session-id");

		const blocks = forkLines[1].message.content;
		assert.equal(blocks.length, 3, "redacted thinking block must be dropped");
		assert.equal(blocks[0].thinking, "plan");
		assert.equal("thinkingSignature" in blocks[0], false);
		assert.equal("thoughtSignature" in blocks[1], false);
		assert.deepEqual(blocks[1].arguments, { thinkingSignature: "keep-literal-in-tool-args" });
		assert.equal(blocks[2].text, "done");
		assert.equal("textSignature" in blocks[2], false);

		assert.deepEqual(forkLines[2].message.details, { thinkingSignature: "keep-in-tool-details" });
		assert.equal(forkLines[2].message.content[0].text, "{\"thinkingSignature\":\"keep-in-tool-result\"}");

		// Reject trailing CLI arguments loudly.
		const extra = spawnSync("sh", [script, "--fork-session", src, "unexpected-extra-arg"], {
			env: { ...process.env, PI_CODING_AGENT_DIR: dir },
			encoding: "utf8",
		});
		assert.equal(extra.status, 2);
		assert.match(extra.stderr, /usage:/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
