import assert from "node:assert/strict";
import test from "node:test";
import {
	catalogToModelConfigs,
	fetchOpenRouterLatest,
	openRouterCost,
	thinkingLevelMap,
} from "./openrouter-latest.ts";

const ergo = {
	id: "amazon/ergo-1.0",
	name: "Amazon Ergo",
	context_length: 1_048_576,
	top_provider: { context_length: 1_048_568, max_completion_tokens: 131_072 },
	architecture: { input_modalities: ["text"], output_modalities: ["text"] },
	supported_parameters: ["tools", "reasoning", "include_reasoning"],
	pricing: { prompt: "0.000001", completion: "0.000003", input_cache_read: "0.00000003" },
	reasoning: { mandatory: true, supported_efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
};

test("fetchOpenRouterLatest leaves Pi's built-in catalog untouched on a first offline load", async () => {
	const models = await fetchOpenRouterLatest(
		{ allowNetwork: false, signal: new AbortController().signal },
		async () => {
			throw new Error("must not be called");
		},
	);
	assert.equal(models, undefined);
});

const claude = {
	id: "anthropic/claude-test",
	name: "Anthropic: Claude Test",
	context_length: 200_000,
	top_provider: { context_length: 200_000, max_completion_tokens: 64_000 },
	architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
	supported_parameters: ["tools"],
	pricing: { prompt: "0.00001", completion: "0.00002" },
};

test("catalogToModelConfigs maps live chat models, including models missing from Pi's catalog", () => {
	const models = catalogToModelConfigs(
		[
			ergo,
			claude,
			{
				id: "example/no-tools",
				name: "No Tools",
				architecture: { input_modalities: ["text"], output_modalities: ["text"] },
				supported_parameters: [],
			},
			{
				id: "example/image-only",
				name: "Image Only",
				architecture: { input_modalities: ["text"], output_modalities: ["image"] },
				supported_parameters: ["tools"],
			},
		],
		[],
		[],
		undefined,
		"https://openrouter.ai/api/v1",
	);

	assert.equal(models.length, 2);
	const ergoModel = models.find((model) => model.id === "amazon/ergo-1.0");
	assert.equal(ergoModel.type, "chat");
	assert.equal(ergoModel.api, "openai-completions");
	assert.equal(ergoModel.baseUrl, "https://openrouter.ai/api/v1");
	assert.equal(ergoModel.contextWindow, 1_048_568);
	assert.equal(ergoModel.maxTokens, 131_072);
	assert.equal(ergoModel.reasoning, true);
	assert.deepEqual(ergoModel.cost, { input: 1, output: 3, cacheRead: 0.03, cacheWrite: 0 });
	assert.equal(ergoModel.thinkingLevelMap.off, null);
	assert.equal(ergoModel.thinkingLevelMap.max, "max");

	const claudeModel = models.find((model) => model.id === "anthropic/claude-test");
	assert.equal(claudeModel.api, "anthropic-messages");
	assert.equal(claudeModel.baseUrl, "https://openrouter.ai/api");
	assert.deepEqual(claudeModel.input, ["text", "image"]);
});

test("catalogToModelConfigs forces adaptive thinking for the Anthropic models that list effort levels", () => {
	const efforts = ["max", "xhigh", "high", "medium", "low"];
	const mandatory = { ...claude, id: "anthropic/claude-mandatory", reasoning: { mandatory: true, supported_efforts: efforts } };
	const optional = { ...claude, id: "anthropic/claude-optional", reasoning: { mandatory: false, supported_efforts: [...efforts, "none"] } };
	const budgetOnly = { ...claude, id: "anthropic/claude-budget-only", reasoning: { mandatory: false } };
	const models = catalogToModelConfigs([mandatory, optional, budgetOnly], [], []);
	const compat = (id) => models.find((model) => model.id === id).compat;
	assert.deepEqual(compat("anthropic/claude-mandatory"), { forceAdaptiveThinking: true });
	assert.deepEqual(compat("anthropic/claude-optional"), { forceAdaptiveThinking: true });
	assert.equal(compat("anthropic/claude-budget-only"), undefined);
});

test("catalogToModelConfigs personalizes chat models and preserves image/classifier models", () => {
	const allowed = new Map([
		[
			"amazon/ergo-1.0",
			{
				...ergo,
				top_provider: { context_length: 999_999, max_completion_tokens: 12_345 },
				pricing: { prompt: "0.000002", completion: "0.000004" },
			},
		],
	]);
	const models = catalogToModelConfigs(
		[ergo, claude],
		[
			{
				id: "example/painter",
				name: "Painter",
				architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
				pricing: { prompt: "0.00001", completion: "0" },
			},
		],
		[
			{
				id: "example/judge",
				name: "Judge",
				context_length: 64_000,
				architecture: { input_modalities: ["text"], output_modalities: ["decisions"] },
				pricing: { prompt: "0.000001", completion: "0.000002" },
			},
		],
		allowed,
	);

	assert.deepEqual(
		models.filter((model) => model.type === "chat").map((model) => model.id),
		["amazon/ergo-1.0"],
	);
	const personalized = models.find((model) => model.id === "amazon/ergo-1.0");
	assert.equal(personalized.contextWindow, 999_999);
	assert.equal(personalized.maxTokens, 12_345);
	assert.deepEqual(personalized.cost, { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 });
	assert.equal(models.find((model) => model.id === "example/painter")?.type, "image");
	assert.equal(models.find((model) => model.id === "example/judge")?.type, "classifier");
});

test("openRouterCost converts per-token prices and eligible pricing tiers", () => {
	assert.deepEqual(
		openRouterCost({
			prompt: "0.0000025",
			completion: "0.000015",
			input_cache_read: "0.00000025",
			overrides: [
				{
					min_prompt_tokens: 272_000,
					prompt: "0.000005",
					completion: "0.0000225",
					input_cache_read: "0.0000005",
				},
				{ min_prompt_tokens: 500_000, utc_start: "2027-01-01", prompt: "1" },
			],
		}),
		{
			input: 2.5,
			output: 15,
			cacheRead: 0.25,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }],
		},
	);
	assert.deepEqual(thinkingLevelMap({ mandatory: true }), { off: null });
	assert.equal(thinkingLevelMap(undefined), undefined);
});

function jsonResponse(status, body) {
	return {
		ok: status >= 200 && status < 300,
		status,
		async json() {
			return body;
		},
	};
}

test("fetchOpenRouterLatest uses the account list without exposing the key on public requests", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, authorization: init?.headers?.authorization });
		if (url.endsWith("/models/user")) return jsonResponse(200, { data: [ergo] });
		if (url.endsWith("/models")) return jsonResponse(200, { data: [ergo, claude] });
		return jsonResponse(200, { data: [] });
	};

	const models = await fetchOpenRouterLatest(
		{
			credential: { type: "api_key", key: "secret-test-key" },
			allowNetwork: true,
			signal: new AbortController().signal,
			baseUrl: "https://openrouter.ai/api/v1",
		},
		fetchImpl,
	);

	assert.deepEqual(
		models.filter((model) => model.type === "chat").map((model) => model.id),
		["amazon/ergo-1.0"],
	);
	assert.equal(calls.find((call) => call.url.endsWith("/models/user"))?.authorization, "Bearer secret-test-key");
	assert.equal(calls.find((call) => call.url.endsWith("/models"))?.authorization, undefined);
});

test("fetchOpenRouterLatest falls back to the public catalog when /models/user rejects the key", async () => {
	const fetchImpl = async (url) => {
		if (url.endsWith("/models/user")) return jsonResponse(401, {});
		if (url.endsWith("/models")) return jsonResponse(200, { data: [ergo] });
		return jsonResponse(200, { data: [] });
	};
	const models = await fetchOpenRouterLatest(
		{
			credential: { type: "api_key", key: "bad-test-key" },
			allowNetwork: true,
			signal: new AbortController().signal,
		},
		fetchImpl,
	);
	assert.equal(models[0]?.id, "amazon/ergo-1.0");
});

test("fetchOpenRouterLatest restores the stored catalog in Pi's offline phase", async () => {
	let called = false;
	const models = await fetchOpenRouterLatest(
		{
			allowNetwork: false,
			signal: new AbortController().signal,
			stored: {
				models: [
					{
						type: "chat",
						id: "example/cached",
						name: "Cached",
						api: "openai-completions",
						baseUrl: "https://openrouter.ai/api/v1",
						input: ["text"],
						cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000,
						maxTokens: 100,
					},
				],
			},
		},
		async () => {
			called = true;
			throw new Error("must not be called");
		},
	);
	assert.equal(called, false);
	assert.equal(models[0]?.id, "example/cached");
});
