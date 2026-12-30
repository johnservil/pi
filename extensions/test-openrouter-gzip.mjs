import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
	createOpenRouterGzipFetch,
	formatStats,
	installOpenRouterGzip,
	uninstallOpenRouterGzip,
} from "./openrouter-gzip.ts";

test("compresses large JSON POSTs to OpenRouter chat/completions and messages endpoints", async () => {
	const seen = [];
	const fakeFetch = async (input, init) => {
		seen.push({ input, init });
		return new Response("{}", { status: 200 });
	};
	const stats = { compressedRequests: 0, passthroughRequests: 0, bytesRaw: 0, bytesCompressed: 0 };
	const wrapped = createOpenRouterGzipFetch(fakeFetch, { stats });

	const payload = JSON.stringify({
		model: "~google/gemini-neon-latest",
		messages: [{ role: "user", content: "hello world ".repeat(1000) }],
	});
	assert.ok(Buffer.byteLength(payload, "utf8") > 4096);

	for (const url of [
		"https://openrouter.ai/api/v1/chat/completions",
		"https://openrouter.ai/api/v1/messages",
		"https://openrouter.ai/api/v1/responses",
	]) {
		await wrapped(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Content-Length": String(Buffer.byteLength(payload, "utf8")),
				Authorization: "Bearer test-token",
			},
			body: payload,
		});
	}

	assert.equal(seen.length, 3);
	assert.equal(stats.compressedRequests, 3);
	assert.equal(stats.passthroughRequests, 0);
	for (const call of seen) {
		const hdrs = new Headers(call.init.headers);
		assert.equal(hdrs.get("content-encoding"), "gzip");
		assert.equal(hdrs.has("content-length"), false);
		assert.equal(hdrs.get("authorization"), "Bearer test-token");
		assert.ok(call.init.body instanceof Uint8Array);
		assert.ok(call.init.body.byteLength < Buffer.byteLength(payload, "utf8"));
		assert.equal(gunzipSync(call.init.body).toString("utf8"), payload);
	}
	assert.match(formatStats(stats), /3 compressed POSTs/);
});

test("passes through small POSTs, GETs, non-OpenRouter hosts, pre-encoded bodies, and incompressible payloads", async () => {
	const seen = [];
	const fakeFetch = async (input, init) => {
		seen.push({ input, init });
		return new Response("{}", { status: 200 });
	};
	const stats = { compressedRequests: 0, passthroughRequests: 0, bytesRaw: 0, bytesCompressed: 0 };
	const wrapped = createOpenRouterGzipFetch(fakeFetch, { stats });

	const bigJson = JSON.stringify({ text: "x".repeat(8000) });

	// 1. Small POST (< 4 KiB)
	await wrapped("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: "tiny" }),
	});
	// 2. GET to OpenRouter
	await wrapped("https://openrouter.ai/api/v1/models", { method: "GET" });
	// 3. Large POST to another host
	await wrapped("https://api.openai.com/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: bigJson,
	});
	// 4. Already has content-encoding
	await wrapped("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json", "content-encoding": "zstd" },
		body: bigJson,
	});
	// 5. Non-JSON content-type
	await wrapped("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body: bigJson,
	});
	// 6. Incompressible random bytes (gzip would be larger)
	const rnd = randomBytes(5000);
	await wrapped("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: rnd,
	});

	assert.equal(seen.length, 6);
	assert.equal(stats.compressedRequests, 0);
	// All non-OpenRouter calls skip stats; the 5 OpenRouter calls increment passthroughRequests
	assert.equal(stats.passthroughRequests, 5);
	assert.equal(seen[0].init.body, JSON.stringify({ text: "tiny" }));
	assert.equal(seen[2].init.body, bigJson);
	assert.equal(seen[3].init.body, bigJson);
	assert.equal(seen[4].init.body, bigJson);
	assert.equal(seen[5].init.body, rnd);
});

test("installOpenRouterGzip is reload-idempotent (no stacked wrappers) and uninstall restores original fetch", async () => {
	let baseCalls = 0;
	const origFetch = async (_input, init) => {
		baseCalls++;
		return new Response(JSON.stringify({ ce: new Headers(init?.headers).get("content-encoding") }), { status: 200 });
	};
	const host = { fetch: origFetch };

	const s1 = installOpenRouterGzip(host);
	const s2 = installOpenRouterGzip(host);
	assert.ok(s1 && s2);
	assert.equal(s2.originalFetch, origFetch, "reload must not stack wrappers");

	const big = JSON.stringify({ msg: "abc ".repeat(2000) });
	const res = await host.fetch("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: big,
	});
	assert.equal(baseCalls, 1);
	assert.deepEqual(await res.json(), { ce: "gzip" });
	assert.equal(s2.stats.compressedRequests, 1);

	uninstallOpenRouterGzip(host);
	assert.equal(host.fetch, origFetch, "uninstall must restore exact original fetch");
});
