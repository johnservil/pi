// Load the live OpenRouter catalog into Pi's model picker.
//
// Pi's built-in OpenRouter provider starts from Pi's bundled/pi.dev catalog.
// That catalog can lag OpenRouter when a model has just been released. This
// extension keeps the built-in provider, authentication, streaming APIs, and
// models.json overrides, but replaces the provider's model list during Pi's
// normal model refresh with the models OpenRouter currently reports:
//
//   GET /models                         (tool-capable, text-output chat models)
//   GET /models?output_modalities=image
//   GET /models?output_modalities=decisions
//
// When Pi supplies an effective OpenRouter credential, chat models are also
// intersected with GET /models/user, matching Pi's built-in personalization:
// models the key may not use are not offered, and the key-specific context,
// output, and pricing values win. A 401/403/404 from /models/user (for example
// behind a proxy) falls back to the public catalog, again matching Pi.
//
// The extension never writes models.json and never logs or persists a
// credential. A failed refresh throws, so Pi keeps its previous model list
// instead of replacing it with a partial or empty catalog.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const FETCH_TIMEOUT_MS = 15_000;
const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

type ThinkingLevel = (typeof THINKING_LEVELS)[number] | "off";
type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export interface OpenRouterPricing {
	prompt?: string;
	completion?: string;
	input_cache_read?: string;
	input_cache_write?: string;
	overrides?: Array<{
		min_prompt_tokens?: number;
		utc_start?: unknown;
		utc_end?: unknown;
		utc_days?: unknown;
		prompt?: string;
		completion?: string;
		input_cache_read?: string;
		input_cache_write?: string;
	}>;
}

export interface OpenRouterCatalogModel {
	id: string;
	name?: string;
	context_length?: number;
	top_provider?: {
		context_length?: number;
		max_completion_tokens?: number;
	};
	architecture?: {
		input_modalities?: string[];
		output_modalities?: string[];
	};
	supported_parameters?: string[];
	pricing?: OpenRouterPricing;
	reasoning?: {
		mandatory?: boolean;
		supported_efforts?: string[];
	};
}

interface ModelCostTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

interface ModelCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tiers?: ModelCostTier[];
}

interface BaseModelConfig {
	type: "chat" | "image" | "classifier";
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	input: Array<"text" | "image">;
	cost: ModelCost;
}

export interface ChatModelConfig extends BaseModelConfig {
	type: "chat";
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	contextWindow: number;
	maxTokens: number;
	compat?: Record<string, unknown>;
}

export interface ImageModelConfig extends BaseModelConfig {
	type: "image";
	output: Array<"text" | "image">;
}

export interface ClassifierModelConfig extends BaseModelConfig {
	type: "classifier";
	contextWindow: number;
	compat: { imageInput: string; sendImageOptInHeader: boolean };
}

export type OpenRouterModelConfig = ChatModelConfig | ImageModelConfig | ClassifierModelConfig;

interface StoredModel {
	type?: string;
	id: string;
	name?: string;
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input?: Array<"text" | "image">;
	output?: Array<"text" | "image">;
	cost?: ModelCost;
	contextWindow?: number;
	maxTokens?: number;
	compat?: Record<string, unknown>;
	inputLimits?: unknown;
	promptCache?: unknown;
	samplingParams?: Record<string, unknown>;
}

interface RefreshContext {
	credential?: { type?: string; key?: string; access?: string };
	stored?: { models?: readonly StoredModel[] };
	allowNetwork: boolean;
	signal: AbortSignal;
	baseUrl?: string;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function perMillion(value: string | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed * 1_000_000 : fallback;
}

export function openRouterCost(pricing: OpenRouterPricing | undefined): ModelCost {
	const base: ModelCost = {
		input: perMillion(pricing?.prompt, 0),
		output: perMillion(pricing?.completion, 0),
		cacheRead: perMillion(pricing?.input_cache_read, 0),
		cacheWrite: perMillion(pricing?.input_cache_write, 0),
	};
	const tiers = (pricing?.overrides ?? []).flatMap((override): ModelCostTier[] => {
		if (
			override.min_prompt_tokens === undefined ||
			override.utc_start !== undefined ||
			override.utc_end !== undefined ||
			override.utc_days !== undefined
		) {
			return [];
		}
		return [
			{
				inputTokensAbove: override.min_prompt_tokens,
				input: perMillion(override.prompt, base.input),
				output: perMillion(override.completion, base.output),
				cacheRead: perMillion(override.input_cache_read, base.cacheRead),
				cacheWrite: perMillion(override.input_cache_write, base.cacheWrite),
			},
		];
	});
	return tiers.length > 0 ? { ...base, tiers } : base;
}

export function thinkingLevelMap(reasoning: OpenRouterCatalogModel["reasoning"]): ThinkingLevelMap | undefined {
	if (!reasoning) return undefined;
	const supported = new Set(reasoning.supported_efforts ?? []);
	if (supported.size === 0) return reasoning.mandatory === true ? { off: null } : undefined;
	if (!THINKING_LEVELS.some((level) => supported.has(level)) && !supported.has("none")) {
		return reasoning.mandatory === true ? { off: null } : undefined;
	}
	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of THINKING_LEVELS) map[level] = supported.has(level) ? level : null;
	return map;
}

function modalities(values: string[] | undefined): Array<"text" | "image"> {
	return Array.from(new Set((values ?? []).filter((value): value is "text" | "image" => value === "text" || value === "image")));
}

function modelName(model: OpenRouterCatalogModel): string {
	return model.name?.trim() || model.id;
}

export function catalogToModelConfigs(
	listed: readonly OpenRouterCatalogModel[],
	imageListed: readonly OpenRouterCatalogModel[],
	decisionListed: readonly OpenRouterCatalogModel[],
	allowedChat?: ReadonlyMap<string, OpenRouterCatalogModel>,
	baseUrl = DEFAULT_BASE_URL,
	previousModels: readonly StoredModel[] = [],
): OpenRouterModelConfig[] {
	const root = baseUrl.replace(/\/+$/, "");
	const previousCompat = new Map(
		previousModels.filter((model) => model.compat).map((model) => [`${model.type ?? "chat"}\0${model.id}`, model.compat]),
	);
	const models: OpenRouterModelConfig[] = [];
	const seen = new Set<string>();
	const add = (model: OpenRouterModelConfig) => {
		const key = `${model.type}\0${model.id}`;
		if (seen.has(key)) return;
		seen.add(key);
		models.push(model);
	};

	for (const listedModel of listed) {
		const model = allowedChat?.get(listedModel.id) ?? listedModel;
		if (allowedChat && !allowedChat.has(listedModel.id)) continue;
		if (!model.supported_parameters?.includes("tools")) continue;
		if (!(model.architecture?.output_modalities ?? ["text"]).includes("text")) continue;

		// OpenRouter accepts Anthropic's Messages API for Anthropic models.
		// Everything else uses its OpenAI-compatible Chat Completions API.
		const useAnthropicMessages = /^~?anthropic\//.test(model.id) && !model.id.endsWith(":batch");
		const input = modalities(model.architecture?.input_modalities);
		if (!input.includes("text")) input.unshift("text");
		const map = thinkingLevelMap(model.reasoning);
		const compat =
			previousCompat.get(`chat\0${model.id}`) ??
			(useAnthropicMessages
				? // Pi's own catalog forces adaptive thinking for exactly the Claude models that list effort levels.
					model.reasoning?.supported_efforts?.length
					? { forceAdaptiveThinking: true }
					: undefined
				: {
						thinkingFormat: "openrouter",
						supportsStrictMode: true,
						sendSessionAffinityHeaders: true,
					});
		add({
			type: "chat",
			id: model.id,
			name: modelName(model),
			api: useAnthropicMessages ? "anthropic-messages" : "openai-completions",
			baseUrl: useAnthropicMessages ? root.replace(/\/v1$/, "") : root,
			reasoning: model.supported_parameters?.includes("reasoning") ?? false,
			...(map && { thinkingLevelMap: map }),
			input,
			cost: openRouterCost(model.pricing),
			contextWindow: model.top_provider?.context_length || model.context_length || 4096,
			maxTokens: model.top_provider?.max_completion_tokens || 4096,
			...(compat && { compat }),
		});
	}

	for (const model of imageListed) {
		const output = modalities(model.architecture?.output_modalities);
		if (!output.includes("image")) continue;
		const input = modalities(model.architecture?.input_modalities);
		add({
			type: "image",
			id: model.id,
			name: modelName(model),
			api: "openrouter-images",
			baseUrl: root,
			input: input.length > 0 ? input : ["text"],
			output,
			cost: openRouterCost(model.pricing),
		});
	}

	for (const model of decisionListed) {
		if (!(model.architecture?.output_modalities ?? []).includes("decisions")) continue;
		const input = modalities(model.architecture?.input_modalities);
		add({
			type: "classifier",
			id: model.id,
			name: modelName(model),
			api: "typesafe-system-one",
			baseUrl: root,
			input: input.length > 0 ? input : ["text"],
			cost: openRouterCost(model.pricing),
			contextWindow: model.top_provider?.context_length || model.context_length || 4096,
			// OpenRouter answers TypeSafe image assets without using them.
			compat: { imageInput: "state-image-urls", sendImageOptInHeader: false },
		});
	}

	return models;
}

async function fetchModelList(
	fetchImpl: FetchLike,
	baseUrl: string,
	query: string,
	signal: AbortSignal,
	credentialKey?: string,
): Promise<OpenRouterCatalogModel[]> {
	const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models${query}`, {
		headers: {
			accept: "application/json",
			...(credentialKey ? { authorization: `Bearer ${credentialKey}` } : {}),
		},
		signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
	});
	if (!response.ok) throw new Error(`OpenRouter model list request failed: ${response.status}`);
	const body = (await response.json()) as { data?: unknown };
	if (!Array.isArray(body.data)) throw new Error("Invalid OpenRouter model list response");
	return body.data.filter(
		(entry): entry is OpenRouterCatalogModel =>
			typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string",
	);
}

async function fetchAllowedChatModels(
	fetchImpl: FetchLike,
	baseUrl: string,
	context: RefreshContext,
): Promise<ReadonlyMap<string, OpenRouterCatalogModel> | undefined> {
	const credential = context.credential;
	const key = credential?.type === "oauth" ? credential.access : credential?.key;
	if (!key) return undefined;

	const root = baseUrl.replace(/\/+$/, "");
	const response = await fetchImpl(`${root}/models/user`, {
		headers: { accept: "application/json", authorization: `Bearer ${key}` },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
	});
	// Pi's built-in personalization likewise keeps the public catalog when a
	// proxy or rejected key makes the account-specific endpoint unavailable.
	if (response.status === 401 || response.status === 403 || response.status === 404) return undefined;
	if (!response.ok) throw new Error(`OpenRouter model list request failed: ${response.status}`);
	const body = (await response.json()) as { data?: unknown };
	if (!Array.isArray(body.data)) throw new Error("Invalid OpenRouter model list response");
	const allowed = new Map<string, OpenRouterCatalogModel>();
	for (const entry of body.data) {
		if (typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string") {
			allowed.set(entry.id, entry as OpenRouterCatalogModel);
		}
	}
	return allowed;
}

let lastModels: OpenRouterModelConfig[] | undefined;

export function storedModelConfigs(models: readonly StoredModel[] | undefined): OpenRouterModelConfig[] {
	if (!models) return [];
	const configs: OpenRouterModelConfig[] = [];
	for (const model of models) {
		if (!model.id || !model.api) continue;
		const base = {
			id: model.id,
			name: model.name?.trim() || model.id,
			api: model.api,
			baseUrl: model.baseUrl ?? DEFAULT_BASE_URL,
			input: model.input?.length ? [...model.input] : (["text"] as Array<"text" | "image">),
			cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		if (model.type === "image") {
			configs.push({ ...base, type: "image", output: model.output?.length ? [...model.output] : ["image"] });
		} else if (model.type === "classifier") {
			configs.push({
				...base,
				type: "classifier",
				contextWindow: model.contextWindow ?? 4096,
				compat: {
					imageInput: typeof model.compat?.imageInput === "string" ? model.compat.imageInput : "state-image-urls",
					sendImageOptInHeader: model.compat?.sendImageOptInHeader === true,
				},
			});
		} else {
			configs.push({
				...base,
				type: "chat",
				reasoning: model.reasoning ?? false,
				...(model.thinkingLevelMap && { thinkingLevelMap: model.thinkingLevelMap }),
				contextWindow: model.contextWindow ?? 4096,
				maxTokens: model.maxTokens ?? 4096,
				...(model.compat && { compat: model.compat }),
			});
		}
	}
	return configs;
}

export async function fetchOpenRouterLatest(
	context: RefreshContext,
	fetchImpl: FetchLike = fetch,
): Promise<OpenRouterModelConfig[] | undefined> {
	// Pi calls refreshModels first with allowNetwork=false to restore the
	// cached catalog, then again with network access. Returning the stored
	// snapshot in the first phase is essential: throwing there would stop the
	// refresh before the network phase, and returning an empty list would
	// replace Pi's catalog until the next successful refresh. With neither a
	// stored snapshot nor a list from this process, return undefined: Pi's
	// provider composer treats that as "no replacement" and keeps the
	// built-in catalog untouched.
	if (!context.allowNetwork) {
		const stored = storedModelConfigs(context.stored?.models);
		if (stored.length > 0) lastModels = stored;
		return lastModels;
	}
	const baseUrl = (context.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
	const [listed, imageListed, decisionListed, allowedChat] = await Promise.all([
		fetchModelList(fetchImpl, baseUrl, "", context.signal),
		fetchModelList(fetchImpl, baseUrl, "?output_modalities=image", context.signal),
		fetchModelList(fetchImpl, baseUrl, "?output_modalities=decisions", context.signal),
		fetchAllowedChatModels(fetchImpl, baseUrl, context),
	]);
	const models = catalogToModelConfigs(listed, imageListed, decisionListed, allowedChat, baseUrl, context.stored?.models ?? []);
	if (!models.some((model) => model.type === "chat")) throw new Error("OpenRouter catalog returned no chat models");
	lastModels = models;
	return models;
}

export default function openRouterLatest(pi: ExtensionAPI) {
	pi.registerProvider("openrouter", {
		refreshModels: async (context) => fetchOpenRouterLatest(context),
	});
}
