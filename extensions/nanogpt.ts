// NanoGPT provider for Pi (https://nano-gpt.com/):
//   - Live catalog refresh from GET https://api.nano-gpt.com/api/v1/models?detailed=true
//   - Native Anthropic Messages API (`https://api.nano-gpt.com/api`) for `anthropic/*`
//     Claude models (enabling native prompt caching incl. 1h TTL + adaptive thinking)
//   - OpenAI Chat Completions (`https://api.nano-gpt.com/api/v1`) for all other models
//     (`openai/*`, `google/*`, `deepseek/*`, `qwen/*`, etc.) with OpenRouter-style
//     reasoning effort mapping
//   - Transparent `Content-Encoding: gzip` compression on >= 4 KiB JSON POST bodies
//     sent to NanoGPT hosts (matching https://docs.nano-gpt.com/api-reference/miscellaneous/request-compression.md)
//
// Authentication: set `NANOGPT_API_KEY` in your environment (or add a `nanogpt`
// API key credential in `~/.pi/agent/auth.json`). Never logs or persists credentials.

import { gzip } from "node:zlib";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const gzipAsync = promisify(gzip);

export const DEFAULT_OPENAI_BASE_URL = "https://api.nano-gpt.com/api/v1";
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.nano-gpt.com/api";
export const NANOGPT_HOSTS = new Set(["api.nano-gpt.com", "nano-gpt.com"]);
export const MIN_COMPRESS_BYTES = 4096;
const FETCH_TIMEOUT_MS = 15_000;
const GZIP_INSTALL_SYMBOL = Symbol.for("ssf.pi.nanogptGzip.v1");

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export interface NanoGptPricing {
	prompt?: number | string;
	completion?: number | string;
	cacheReadInputPer1kTokens?: number | string;
	cacheWriteInputPer1kTokens?: number | string;
	cacheWriteInputPer1kTokens1h?: number | string;
	highContextThresholdTokens?: number;
	inputPer1kTokensAbove200k?: number | string;
	outputPer1kTokensAbove200k?: number | string;
	cacheReadInputPer1kTokensAbove200k?: number | string;
	cacheWriteInputPer1kTokensAbove200k?: number | string;
}

export interface NanoGptCatalogModel {
	id: string;
	name?: string;
	available?: boolean;
	context_length?: number;
	max_output_tokens?: number;
	architecture?: {
		input_modalities?: string[];
		output_modalities?: string[];
	};
	capabilities?: {
		vision?: boolean;
		reasoning?: boolean;
		tool_calling?: boolean;
	};
	reasoning_efforts?: string[];
	reasoning?: {
		supported_efforts?: string[];
		toggleable?: boolean;
		supports_budget?: boolean;
	};
	pricing?: NanoGptPricing;
}

export interface NanoGptModelConfig {
	type: "chat";
	id: string;
	name: string;
	api: "anthropic-messages" | "openai-completions";
	baseUrl: string;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	promptCache?: { short?: number; long?: number };
	input: Array<"text" | "image">;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		tiers?: Array<{
			inputTokensAbove: number;
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		}>;
	};
	contextWindow: number;
	maxTokens: number;
	compat?: Record<string, unknown>;
}

interface RefreshContext {
	allowNetwork: boolean;
	baseUrl?: string;
	signal: AbortSignal;
	stored?: { models?: readonly Partial<NanoGptModelConfig>[] };
}

type FetchLike = typeof globalThis.fetch;

/** Pre-seeded flagship models so Pi starts cleanly even offline or before first refresh. */
export const SEEDED_MODELS: readonly NanoGptModelConfig[] = [
	{
		type: "chat",
		id: "anthropic/claude-opus-5.6",
		name: "Claude Opus 5.6",
		api: "anthropic-messages",
		baseUrl: DEFAULT_ANTHROPIC_BASE_URL,
		reasoning: true,
		thinkingLevelMap: { low: "low", medium: "medium", high: "high", max: "max" },
		promptCache: { short: 300, long: 3600 },
		input: ["text", "image"],
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		compat: { forceAdaptiveThinking: true, supportsLongCacheRetention: true },
	},
	{
		type: "chat",
		id: "anthropic/claude-sonnet-5.6",
		name: "Claude Sonnet 5.6",
		api: "anthropic-messages",
		baseUrl: DEFAULT_ANTHROPIC_BASE_URL,
		reasoning: true,
		thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
		promptCache: { short: 300, long: 3600 },
		input: ["text", "image"],
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		compat: { forceAdaptiveThinking: true, supportsLongCacheRetention: true },
	},
	{
		type: "chat",
		id: "openai/gpt-6.3-astra",
		name: "GPT 6.3 Astra",
		api: "openai-completions",
		baseUrl: DEFAULT_OPENAI_BASE_URL,
		reasoning: true,
		thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		cost: {
			input: 8,
			output: 40,
			cacheRead: 0.4,
			cacheWrite: 10,
			tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
		},
		contextWindow: 922_000,
		maxTokens: 128_000,
		compat: {
			thinkingFormat: "openrouter",
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsLongCacheRetention: false,
			promptCacheKeyMode: "disabled",
		},
	},
	{
		type: "chat",
		id: "google/gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "openai-completions",
		baseUrl: DEFAULT_OPENAI_BASE_URL,
		reasoning: true,
		thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
		contextWindow: 983_040,
		maxTokens: 65_536,
		compat: {
			thinkingFormat: "openrouter",
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsLongCacheRetention: false,
			promptCacheKeyMode: "disabled",
		},
	},
];

function toNum(v: unknown, fallback = 0): number {
	if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		if (Number.isFinite(n) && n >= 0) return n;
	}
	return fallback;
}

export function deriveAnthropicBaseUrl(openAiBaseUrl: string): string {
	const trimmed = openAiBaseUrl.replace(/\/+$/, "");
	return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

export function buildThinkingLevelMap(entry: NanoGptCatalogModel): ThinkingLevelMap | undefined {
	const efforts = entry.reasoning?.supported_efforts ?? entry.reasoning_efforts;
	const toggleable = entry.reasoning?.toggleable;
	if ((!efforts || efforts.length === 0) && toggleable !== false) return undefined;
	const map: ThinkingLevelMap = {};
	if (toggleable === false) map.off = null;
	if (efforts) {
		for (const e of efforts) {
			const lower = e.toLowerCase();
			if (
				lower === "minimal" ||
				lower === "low" ||
				lower === "medium" ||
				lower === "high" ||
				lower === "xhigh" ||
				lower === "max"
			) {
				map[lower] = lower;
			}
		}
	}
	return Object.keys(map).length > 0 ? map : undefined;
}

export function mapCatalogEntry(
	entry: NanoGptCatalogModel,
	openAiBaseUrl: string = DEFAULT_OPENAI_BASE_URL,
): NanoGptModelConfig | undefined {
	if (!entry.id || entry.available === false) return undefined;
	if (entry.capabilities?.tool_calling !== true) return undefined;
	const outMods = entry.architecture?.output_modalities;
	if (Array.isArray(outMods) && !outMods.includes("text")) return undefined;

	const isAnthropic = entry.id.startsWith("anthropic/");
	const hasVision =
		entry.capabilities?.vision === true ||
		(Array.isArray(entry.architecture?.input_modalities) && entry.architecture.input_modalities.includes("image"));
	const reasoning = entry.capabilities?.reasoning === true;
	const pricing = entry.pricing ?? {};

	// NanoGPT `prompt` and `completion` are USD per million tokens;
	// `*Per1kTokens*` fields are USD per 1,000 tokens (* 1000 => USD per million).
	const inputCost = toNum(pricing.prompt);
	const outputCost = toNum(pricing.completion);
	const cacheRead = toNum(pricing.cacheReadInputPer1kTokens) * 1000;
	const cacheWrite = toNum(pricing.cacheWriteInputPer1kTokens) * 1000;
	const cost: NanoGptModelConfig["cost"] = { input: inputCost, output: outputCost, cacheRead, cacheWrite };

	if (
		typeof pricing.highContextThresholdTokens === "number" &&
		pricing.highContextThresholdTokens > 0 &&
		(pricing.inputPer1kTokensAbove200k !== undefined || pricing.outputPer1kTokensAbove200k !== undefined)
	) {
		cost.tiers = [
			{
				inputTokensAbove: pricing.highContextThresholdTokens,
				input:
					pricing.inputPer1kTokensAbove200k !== undefined
						? toNum(pricing.inputPer1kTokensAbove200k) * 1000
						: inputCost,
				output:
					pricing.outputPer1kTokensAbove200k !== undefined
						? toNum(pricing.outputPer1kTokensAbove200k) * 1000
						: outputCost,
				cacheRead:
					pricing.cacheReadInputPer1kTokensAbove200k !== undefined
						? toNum(pricing.cacheReadInputPer1kTokensAbove200k) * 1000
						: cacheRead,
				cacheWrite:
					pricing.cacheWriteInputPer1kTokensAbove200k !== undefined
						? toNum(pricing.cacheWriteInputPer1kTokensAbove200k) * 1000
						: cacheWrite,
			},
		];
	}

	const contextWindow =
		typeof entry.context_length === "number" && entry.context_length > 0 ? Math.floor(entry.context_length) : 128_000;
	const maxTokens =
		typeof entry.max_output_tokens === "number" && entry.max_output_tokens > 0
			? Math.min(Math.floor(entry.max_output_tokens), contextWindow)
			: 16_384;

	const thinkingLevelMap = reasoning ? buildThinkingLevelMap(entry) : undefined;
	const api: NanoGptModelConfig["api"] = isAnthropic ? "anthropic-messages" : "openai-completions";
	const baseUrl = isAnthropic ? deriveAnthropicBaseUrl(openAiBaseUrl) : openAiBaseUrl.replace(/\/+$/, "");

	const compat: Record<string, unknown> = {};
	let promptCache: NanoGptModelConfig["promptCache"];
	if (isAnthropic) {
		if (reasoning && entry.reasoning?.supports_budget === false) {
			compat.forceAdaptiveThinking = true;
		}
		const has1h = toNum(pricing.cacheWriteInputPer1kTokens1h) > 0;
		compat.supportsLongCacheRetention = has1h;
		if (cacheRead > 0 || cacheWrite > 0 || has1h) {
			promptCache = { short: 300, ...(has1h ? { long: 3600 } : {}) };
		}
	} else {
		// NanoGPT's OpenAI-compatible chat completions endpoint rejects OpenAI-specific
		// prompt_cache_key / prompt_cache_retention / store parameters on models whose
		// upstream routes do not advertise them (e.g. google/gemini-4-neon returns 400
		// unsupported_parameter for prompt_cache_key when PI_CACHE_RETENTION=long).
		compat.supportsStore = false;
		compat.supportsDeveloperRole = false;
		compat.supportsLongCacheRetention = false;
		compat.promptCacheKeyMode = "disabled";
		if (reasoning) {
			compat.thinkingFormat = "openrouter";
		}
	}

	return {
		type: "chat",
		id: entry.id,
		name: entry.name?.trim() || entry.id,
		api,
		baseUrl,
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(promptCache ? { promptCache } : {}),
		input: hasVision ? ["text", "image"] : ["text"],
		cost,
		contextWindow,
		maxTokens,
		...(Object.keys(compat).length > 0 ? { compat } : {}),
	};
}

let lastModels: NanoGptModelConfig[] | undefined;

export async function fetchNanoGptModels(
	context: RefreshContext,
	fetchImpl: FetchLike = fetch,
): Promise<NanoGptModelConfig[]> {
	if (!context.allowNetwork) {
		const stored = (context.stored?.models ?? []).filter(
			(m): m is NanoGptModelConfig => typeof m?.id === "string" && typeof m?.api === "string",
		);
		if (stored.length > 0) {
			lastModels = stored;
			return stored;
		}
		return lastModels ?? [...SEEDED_MODELS];
	}

	const openAiBaseUrl = (context.baseUrl ?? DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
	const response = await fetchImpl(`${openAiBaseUrl}/models?detailed=true`, {
		headers: { accept: "application/json" },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
	});
	if (!response.ok) throw new Error(`NanoGPT model list request failed: ${response.status}`);
	const body = (await response.json()) as { data?: unknown };
	if (!Array.isArray(body.data)) throw new Error("Invalid NanoGPT model list response");

	const models: NanoGptModelConfig[] = [];
	const seen = new Set<string>();
	for (const raw of body.data) {
		if (typeof raw !== "object" || raw === null) continue;
		const mapped = mapCatalogEntry(raw as NanoGptCatalogModel, openAiBaseUrl);
		if (!mapped || seen.has(mapped.id)) continue;
		seen.add(mapped.id);
		models.push(mapped);
	}
	if (models.length === 0) throw new Error("NanoGPT catalog returned no tool-capable chat models");
	lastModels = models;
	return models;
}

// --- Transparent gzip upload compression for NanoGPT POST JSON bodies >= 4 KiB ---

export function isCompressibleNanoGptUrl(url: URL | undefined): boolean {
	if (!url) return false;
	return url.protocol === "https:" && NANOGPT_HOSTS.has(url.hostname) && url.pathname.startsWith("/api/");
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

export function createNanoGptGzipFetch(
	baseFetch: FetchLike,
	options: { minBytes?: number; level?: number } = {},
): FetchLike {
	const minBytes = options.minBytes ?? MIN_COMPRESS_BYTES;
	const level = options.level ?? 6;

	return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = resolveRequestUrl(input);
		if (!isCompressibleNanoGptUrl(url)) return baseFetch(input, init);

		const isReqObj = typeof Request !== "undefined" && input instanceof Request;
		const method = (init?.method ?? (isReqObj ? input.method : "GET")).toUpperCase();
		if (method !== "POST") return baseFetch(input, init);

		const rawBytes = extractBodyBytes(init?.body);
		if (!rawBytes || rawBytes.byteLength < minBytes) return baseFetch(input, init);

		const headers = new Headers(init?.headers ?? (isReqObj ? input.headers : undefined));
		if (headers.has("content-encoding") || !isJsonContentType(headers.get("content-type"))) {
			return baseFetch(input, init);
		}

		const compressed = await gzipAsync(rawBytes, { level });
		if (compressed.byteLength >= rawBytes.byteLength) return baseFetch(input, init);

		headers.set("content-encoding", "gzip");
		headers.delete("content-length");
		return baseFetch(input, { ...init, headers, body: new Uint8Array(compressed) });
	}) as FetchLike;
}

function installNanoGptGzip(): void {
	const g = globalThis as Record<PropertyKey, unknown>;
	if (g[GZIP_INSTALL_SYMBOL]) return;
	if (typeof globalThis.fetch !== "function") return;
	const wrapped = createNanoGptGzipFetch(globalThis.fetch);
	globalThis.fetch = wrapped;
	g[GZIP_INSTALL_SYMBOL] = wrapped;
}

export default function nanogptProvider(pi: ExtensionAPI) {
	installNanoGptGzip();
	pi.registerProvider("nanogpt", {
		name: "NanoGPT",
		baseUrl: DEFAULT_OPENAI_BASE_URL,
		apiKey: "$NANOGPT_API_KEY",
		api: "openai-completions",
		models: [...SEEDED_MODELS],
		refreshModels: async (context) => fetchNanoGptModels(context),
	});
}
