import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

describe("current model after an asynchronous provider refresh", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	// As after /reload: the extension registers its provider again, and the settings of the
	// current model arrive only when its refreshModels() resolves.
	async function refreshedHarness(callersModel = false, beforeRefresh?: (harness: Harness) => void) {
		const harness = await createHarness();
		harnesses.push(harness);
		const runtime = harness.session.modelRuntime;
		const { id, provider, contextWindow } = harness.getModel();
		await runtime.refresh({ allowNetwork: false });
		const registered = runtime.getModel(provider, id)!;
		if (!callersModel) await harness.session.setModel(registered);

		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		runtime.registerProvider(provider, {
			refreshModels: async () => {
				await released;
				return [{ ...registered, type: "chat", contextWindow: contextWindow + 1 }];
			},
		});
		beforeRefresh?.(harness);
		release();
		await runtime.refresh({ allowNetwork: false });
		expect(runtime.getModel(provider, id)?.contextWindow).toBe(contextWindow + 1);
		return { harness, contextWindow };
	}

	it("gives the session the refreshed model", async () => {
		const { harness, contextWindow } = await refreshedHarness();
		expect(harness.session.model?.contextWindow).toBe(contextWindow + 1);
	});

	it("keeps a model that the caller made", async () => {
		const { harness } = await refreshedHarness(true);
		expect(harness.session.model).toBe(harness.getModel());
	});

	it("leaves a disposed session alone", async () => {
		const { harness, contextWindow } = await refreshedHarness(false, (h) => h.session.dispose());
		expect(harness.session.model?.contextWindow).toBe(contextWindow);
	});
});
