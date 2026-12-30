import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { describe, it } from "node:test";
import {
	SEEDED_MODELS,
	createNanoGptGzipFetch,
	deriveAnthropicBaseUrl,
	fetchNanoGptModels,
	isCompressibleNanoGptUrl,
	mapCatalogEntry,
} from "./nanogpt.ts";

describe("nanogpt provider extension", () => {
	it("maps Anthropic Claude models to native anthropic-messages with 1h cache and adaptive thinking", () => {
		const m = mapCatalogEntry({
			id: "anthropic/claude-opus-5.6",
			name: "Claude Opus 5.6",
			context_length: 1_000_000,
			max_output_tokens: 128_000,
			architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
			capabilities: { vision: true, reasoning: true, tool_calling: true },
			reasoning: { supported_efforts: ["low", "medium", "high", "max"], supports_budget: false },
			pricing: {
				prompt: 4,
				completion: 20,
				cacheReadInputPer1kTokens: 0.0002,
				cacheWriteInputPer1kTokens: 0.005,
				cacheWriteInputPer1kTokens1h: 0.008,
			},
		});
		assert.ok(m);
		assert.equal(m.api, "anthropic-messages");
		assert.equal(m.baseUrl, "https://api.nano-gpt.com/api");
		assert.equal(m.contextWindow, 1_000_000);
		assert.equal(m.maxTokens, 128_000);
		assert.deepEqual(m.input, ["text", "image"]);
		assert.deepEqual(m.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		assert.deepEqual(m.promptCache, { short: 300, long: 3600 });
		assert.deepEqual(m.compat, { forceAdaptiveThinking: true, supportsLongCacheRetention: true });
		assert.deepEqual(m.thinkingLevelMap, { low: "low", medium: "medium", high: "high", max: "max" });
	});

	it("maps mandatory-reasoning Gemini 4 Neon to openai-completions with off: null", () => {
		const m = mapCatalogEntry({
			id: "google/gemini-4-neon",
			name: "Gemini 4 Neon",
			context_length: 983_040,
			max_output_tokens: 65_536,
			architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
			capabilities: { vision: true, reasoning: true, tool_calling: true },
			reasoning: { supported_efforts: ["low", "medium", "high", "xhigh"], toggleable: false, supports_budget: false },
			pricing: { prompt: 3, completion: 15, cacheReadInputPer1kTokens: 0.00015, cacheWriteInputPer1kTokens: 0 },
		});
		assert.ok(m);
		assert.equal(m.api, "openai-completions");
		assert.equal(m.baseUrl, "https://api.nano-gpt.com/api/v1");
		assert.deepEqual(m.thinkingLevelMap, { off: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" });
		assert.deepEqual(m.compat, {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsLongCacheRetention: false,
			promptCacheKeyMode: "disabled",
			thinkingFormat: "openrouter",
		});
		assert.equal(m.cost.cacheRead, 0.15);
	});

	it("disables OpenAI-only prompt_cache_key/store/long-retention on all seeded and mapped openai-completions models", () => {
		for (const m of SEEDED_MODELS) {
			if (m.api === "openai-completions") {
				assert.equal(m.compat?.promptCacheKeyMode, "disabled", m.id);
				assert.equal(m.compat?.supportsLongCacheRetention, false, m.id);
				assert.equal(m.compat?.supportsStore, false, m.id);
				assert.equal(m.compat?.supportsDeveloperRole, false, m.id);
			}
		}
		const plain = mapCatalogEntry({
			id: "deepseek/deepseek-chat",
			capabilities: { reasoning: false, tool_calling: true },
		});
		assert.ok(plain);
		assert.equal(plain.compat?.promptCacheKeyMode, "disabled");
		assert.equal(plain.compat?.supportsLongCacheRetention, false);
		assert.equal(plain.compat?.supportsStore, false);
		assert.equal(plain.compat?.supportsDeveloperRole, false);
		assert.equal(plain.compat?.thinkingFormat, undefined);
	});

	it("maps tiered high-context pricing accurately for GPT 6.3 Astra", () => {
		const m = mapCatalogEntry({
			id: "openai/gpt-6.3-astra",
			name: "GPT 6.3 Astra",
			context_length: 922_000,
			max_output_tokens: 128_000,
			capabilities: { vision: true, reasoning: true, tool_calling: true },
			pricing: {
				prompt: 8,
				completion: 40,
				cacheReadInputPer1kTokens: 0.0004,
				cacheWriteInputPer1kTokens: 0.01,
				highContextThresholdTokens: 272_000,
				inputPer1kTokensAbove200k: 0.016,
				outputPer1kTokensAbove200k: 0.06,
				cacheReadInputPer1kTokensAbove200k: 0.0008,
				cacheWriteInputPer1kTokensAbove200k: 0.02,
			},
		});
		assert.ok(m);
		assert.deepEqual(m.cost.tiers, [
			{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
		]);
	});

	it("filters out paused (available: false), non-tool, and image-only models", () => {
		assert.equal(
			mapCatalogEntry({ id: "x/paused", available: false, capabilities: { tool_calling: true } }),
			undefined,
		);
		assert.equal(mapCatalogEntry({ id: "x/no-tools", capabilities: { tool_calling: false } }), undefined);
		assert.equal(
			mapCatalogEntry({
				id: "x/image-gen",
				capabilities: { tool_calling: true },
				architecture: { output_modalities: ["image"] },
			}),
			undefined,
		);
	});

	it("derives anthropic baseUrl cleanly from custom OpenAI baseUrl", () => {
		assert.equal(deriveAnthropicBaseUrl("https://api.nano-gpt.com/api/v1"), "https://api.nano-gpt.com/api");
		assert.equal(deriveAnthropicBaseUrl("https://nano-gpt.com/api/v1/"), "https://nano-gpt.com/api");
	});

	it("returns seeded models offline and refreshes live from /models?detailed=true", async () => {
		const ac = new AbortController();
		const offline = await fetchNanoGptModels({ allowNetwork: false, signal: ac.signal });
		assert.equal(offline.length, SEEDED_MODELS.length);

		let seenUrl = "";
		const mockFetch = async (url) => {
			seenUrl = String(url);
			return new Response(
				JSON.stringify({
					data: [
						{
							id: "anthropic/claude-opus-5.6",
							name: "Claude Opus 5.6",
							context_length: 1_000_000,
							max_output_tokens: 128_000,
							capabilities: { vision: true, reasoning: true, tool_calling: true },
							reasoning: { supported_efforts: ["low", "high"], supports_budget: false },
							pricing: { prompt: 4, completion: 20, cacheReadInputPer1kTokens: 0.0002, cacheWriteInputPer1kTokens1h: 0.008 },
						},
						{ id: "not-a-tool-model", capabilities: { tool_calling: false } },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const live = await fetchNanoGptModels({ allowNetwork: true, signal: ac.signal }, mockFetch);
		assert.equal(seenUrl, "https://api.nano-gpt.com/api/v1/models?detailed=true");
		assert.equal(live.length, 1);
		assert.equal(live[0].id, "anthropic/claude-opus-5.6");
	});

	it("gzips large JSON POST requests to NanoGPT API hosts and passes through small or non-NanoGPT requests", async () => {
		assert.equal(isCompressibleNanoGptUrl(new URL("https://api.nano-gpt.com/api/v1/messages")), true);
		assert.equal(isCompressibleNanoGptUrl(new URL("https://nano-gpt.com/api/v1/chat/completions")), true);
		assert.equal(isCompressibleNanoGptUrl(new URL("https://openrouter.ai/api/v1/chat/completions")), false);

		const seen = [];
		const mockFetch = async (input, init) => {
			const h = new Headers(init?.headers);
			seen.push({ url: String(input), encoding: h.get("content-encoding"), body: init?.body });
			return new Response("{}", { status: 200 });
		};

		const wrapped = createNanoGptGzipFetch(mockFetch);
		const bigPayload = JSON.stringify({ model: "anthropic/claude-opus-5.6", content: "hello world ".repeat(800) });
		await wrapped("https://api.nano-gpt.com/api/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: bigPayload,
		});
		assert.equal(seen.length, 1);
		assert.equal(seen[0].encoding, "gzip");
		assert.equal(gunzipSync(seen[0].body).toString("utf8"), bigPayload);

		await wrapped("https://api.nano-gpt.com/api/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: '{"small":true}',
		});
		assert.equal(seen[1].encoding, null);

		await wrapped("https://example.com/api/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: bigPayload,
		});
		assert.equal(seen[2].encoding, null);
	});
});
