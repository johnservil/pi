// Compress large JSON POST request bodies sent to OpenRouter with `Content-Encoding: gzip`.
//
// Large agent contexts (300k-600k tokens = 1.5-3.2 MiB of raw JSON) take tens of
// seconds to upload over slow or lossy uplinks, triggering TCP RTO backoffs and
// `Connection error.: read ECONNRESET` before the upstream LLM responds.
// OpenRouter natively accepts `Content-Encoding: gzip` on both its OpenAI-compatible
// (`/api/v1/chat/completions`, `/api/v1/responses`) and Anthropic-compatible
// (`/api/v1/messages`) endpoints, typically shrinking JSON transcripts 3x-5x.
//
// Install into Pi's user extensions directory and run `/reload` (no restart needed):
//   mkdir -p ~/.pi/agent/extensions
//   cp openrouter-gzip.ts ~/.pi/agent/extensions/

import { gzip } from "node:zlib";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const gzipAsync = promisify(gzip);

export const MIN_COMPRESS_BYTES = 4096;
export const OPENROUTER_HOST = "openrouter.ai";
const INSTALL_SYMBOL = Symbol.for("ssf.pi.openrouterGzip.v1");

export interface OpenRouterGzipStats {
	compressedRequests: number;
	passthroughRequests: number;
	bytesRaw: number;
	bytesCompressed: number;
}

interface InstalledState {
	originalFetch: typeof globalThis.fetch;
	wrappedFetch: typeof globalThis.fetch;
	stats: OpenRouterGzipStats;
}

function resolveRequestUrl(input: RequestInfo | URL): URL | undefined {
	try {
		if (input instanceof URL) return input;
		if (typeof input === "string") return new URL(input);
		if (typeof Request !== "undefined" && input instanceof Request) return new URL(input.url);
	} catch {
		return undefined;
	}
	return undefined;
}

export function isCompressibleOpenRouterUrl(url: URL | undefined): boolean {
	if (!url) return false;
	return url.protocol === "https:" && url.hostname === OPENROUTER_HOST && url.pathname.startsWith("/api/");
}

function extractBodyBytes(body: BodyInit | null | undefined): Uint8Array | undefined {
	if (typeof body === "string") return Buffer.from(body, "utf8");
	if (body instanceof Uint8Array) return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	return undefined;
}

function isJsonContentType(contentType: string | null): boolean {
	if (!contentType) return true;
	const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
	return mime === "application/json" || mime.endsWith("+json");
}

export function createOpenRouterGzipFetch(
	baseFetch: typeof globalThis.fetch,
	options: { minBytes?: number; level?: number; stats?: OpenRouterGzipStats } = {},
): typeof globalThis.fetch {
	const minBytes = options.minBytes ?? MIN_COMPRESS_BYTES;
	const level = options.level ?? 6;
	const stats: OpenRouterGzipStats = options.stats ?? {
		compressedRequests: 0,
		passthroughRequests: 0,
		bytesRaw: 0,
		bytesCompressed: 0,
	};

	const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = resolveRequestUrl(input);
		if (!isCompressibleOpenRouterUrl(url)) {
			return baseFetch(input, init);
		}

		const isReqObj = typeof Request !== "undefined" && input instanceof Request;
		const method = (init?.method ?? (isReqObj ? input.method : "GET")).toUpperCase();
		if (method !== "POST") {
			stats.passthroughRequests++;
			return baseFetch(input, init);
		}

		// Both OpenAI and Anthropic SDKs pass `(urlString, { method, headers, body, signal })`.
		// Leave Request-object bodies untouched to avoid consuming or cloning streams.
		const rawBody = init?.body;
		const rawBytes = extractBodyBytes(rawBody);
		if (!rawBytes || rawBytes.byteLength < minBytes) {
			stats.passthroughRequests++;
			return baseFetch(input, init);
		}

		const headers = new Headers(init?.headers ?? (isReqObj ? input.headers : undefined));
		if (headers.has("content-encoding") || !isJsonContentType(headers.get("content-type"))) {
			stats.passthroughRequests++;
			return baseFetch(input, init);
		}

		const compressed = await gzipAsync(rawBytes, { level });
		if (compressed.byteLength >= rawBytes.byteLength) {
			stats.passthroughRequests++;
			return baseFetch(input, init);
		}

		headers.set("content-encoding", "gzip");
		headers.delete("content-length");

		stats.compressedRequests++;
		stats.bytesRaw += rawBytes.byteLength;
		stats.bytesCompressed += compressed.byteLength;

		return baseFetch(input, {
			...init,
			headers,
			body: compressed,
		});
	};

	return wrapped as typeof globalThis.fetch;
}

export function formatStats(stats: OpenRouterGzipStats): string {
	if (stats.compressedRequests === 0) {
		return `openrouter-gzip: active (0 compressed POSTs so far, ${stats.passthroughRequests} passthrough; threshold ${MIN_COMPRESS_BYTES} B)`;
	}
	const rawMiB = stats.bytesRaw / (1024 * 1024);
	const gzMiB = stats.bytesCompressed / (1024 * 1024);
	const savedMiB = (stats.bytesRaw - stats.bytesCompressed) / (1024 * 1024);
	const ratio = stats.bytesRaw / Math.max(stats.bytesCompressed, 1);
	return `openrouter-gzip: ${stats.compressedRequests} compressed POSTs, ${rawMiB.toFixed(2)} MiB -> ${gzMiB.toFixed(2)} MiB (${ratio.toFixed(2)}x, saved ${savedMiB.toFixed(2)} MiB)`;
}

export function installOpenRouterGzip(
	target: { fetch?: typeof globalThis.fetch } & Record<symbol, unknown> = globalThis as unknown as {
		fetch?: typeof globalThis.fetch;
	} & Record<symbol, unknown>,
	options: { minBytes?: number; level?: number } = {},
): InstalledState | undefined {
	if (typeof target.fetch !== "function") return undefined;
	const existing = target[INSTALL_SYMBOL] as InstalledState | undefined;
	const originalFetch = existing ? existing.originalFetch : target.fetch;
	const stats: OpenRouterGzipStats = existing?.stats ?? {
		compressedRequests: 0,
		passthroughRequests: 0,
		bytesRaw: 0,
		bytesCompressed: 0,
	};
	const wrappedFetch = createOpenRouterGzipFetch(originalFetch, { ...options, stats });
	const state: InstalledState = { originalFetch, wrappedFetch, stats };
	target[INSTALL_SYMBOL] = state;
	target.fetch = wrappedFetch;
	return state;
}

export function uninstallOpenRouterGzip(
	target: { fetch?: typeof globalThis.fetch } & Record<symbol, unknown> = globalThis as unknown as {
		fetch?: typeof globalThis.fetch;
	} & Record<symbol, unknown>,
): void {
	const existing = target[INSTALL_SYMBOL] as InstalledState | undefined;
	if (!existing) return;
	if (target.fetch === existing.wrappedFetch) {
		target.fetch = existing.originalFetch;
	}
	delete target[INSTALL_SYMBOL];
}

export default function openRouterGzip(pi: ExtensionAPI): void {
	const state = installOpenRouterGzip();

	pi.registerCommand("openrouter-gzip", {
		description: "Show OpenRouter request gzip compression stats",
		handler: async (_args, ctx) => {
			const msg = state ? formatStats(state.stats) : "openrouter-gzip: inactive (no global fetch)";
			if (ctx.hasUI) ctx.ui.notify(msg, "info");
		},
	});

	pi.on("session_shutdown", () => {
		uninstallOpenRouterGzip();
	});
}
