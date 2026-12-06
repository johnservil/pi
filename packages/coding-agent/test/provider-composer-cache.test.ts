import { createProvider, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { ModelConfig } from "../src/core/model-config.js";
import { composeModelProvider } from "../src/core/provider-composer.js";

function makeModel(id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
	};
}

describe("composeModelProvider memoization", () => {
	it("memoizes getAllModels and getModels across lookups and invalidates on refresh", async () => {
		const baseModels = Array.from({ length: 200 }, (_, i) => makeModel(`vendor/model-${i}`));
		const base = createProvider<"openai-completions">({
			id: "openrouter",
			name: "OpenRouter",
			baseUrl: "https://openrouter.ai/api/v1",
			auth: {
				apiKey: {
					name: "key",
					login: async () => ({ type: "api_key", key: "k" }),
					check: async () => undefined,
					resolve: async () => ({ auth: { apiKey: "k" }, source: "env" }),
				},
			},
			models: baseModels,
			api: {
				"openai-completions": {
					stream: () => {
						throw new Error("unused");
					},
					streamSimple: () => {
						throw new Error("unused");
					},
				},
			},
		});
		let refreshList = Array.from({ length: 200 }, (_, i) => ({
			id: `vendor/model-${i}`,
			name: `Model ${i}`,
			reasoning: true,
			input: ["text"] as ("text" | "image")[],
			cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
			contextWindow: 200000,
			maxTokens: 32000,
		}));
		const composed = composeModelProvider("openrouter", base, await ModelConfig.load(undefined), {
			refreshModels: async () => refreshList,
		});

		const firstAll = composed.getAllModels!();
		const secondAll = composed.getAllModels!();
		expect(secondAll).toBe(firstAll);

		const firstChat = composed.getModels();
		const secondChat = composed.getModels();
		expect(secondChat).toBe(firstChat);

		// Publishing refreshed extension models must invalidate both caches.
		await composed.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
		});
		const afterRefreshAll = composed.getAllModels!();
		expect(afterRefreshAll).not.toBe(firstAll);
		expect(afterRefreshAll[0]?.contextWindow).toBe(200000);
		expect(composed.getAllModels!()).toBe(afterRefreshAll);

		const afterRefreshChat = composed.getModels();
		expect(afterRefreshChat).not.toBe(firstChat);
		expect(composed.getModels()).toBe(afterRefreshChat);

		// Second refresh with different model data invalidates again.
		refreshList = [{ ...refreshList[0]!, contextWindow: 500000 }];
		await composed.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async (pub) => {
				pub.update?.();
				return true;
			},
		});
		expect(composed.getAllModels!()).toHaveLength(1);
		expect(composed.getAllModels!()[0]?.contextWindow).toBe(500000);
	});
});
