// image-budget: bound base64 image data carried in outgoing model requests.
//
// Reading several high-resolution PNGs in one session leaves their full base64
// payloads in the transcript and resends every image on every later turn until
// compaction. Because an image costs few tokens compared to its byte size,
// accumulated images can exceed upstream 8 MiB HTTP body limits (`413
// payload_too_large`) long before token-based compaction triggers.
//
// Two layers:
//   1. `context` (non-destructive): keeps the newest images within both
//      PI_IMAGE_BUDGET_COUNT (default 4) and PI_IMAGE_BUDGET_BYTES (default
//      3,000,000 base64 bytes, ~2.25 MB raw). Older images are replaced with a
//      short text placeholder in the outgoing request while the session JSONL
//      on disk stays intact. Returns `undefined` when already within budget so
//      mid-conversation system messages and prompt caches stay intact.
//   2. `tool_result`: replaces any single image larger than
//      PI_IMAGE_BUDGET_SINGLE_BYTES (default 4,000,000 base64 bytes, ~3 MB raw)
//      with a notice advising lower resolution or inspecting text source so one
//      giant image cannot wedge the next turn on HTTP 413.
//
// Install into Pi's user extensions directory and run `/reload`:
//   mkdir -p ~/.pi/agent/extensions
//   cp image-budget.ts ~/.pi/agent/extensions/
//
// Tests:
//   node --test test-image-budget.mjs
//   node test-image-budget-e2e.mjs

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_MAX_BYTES = 3_000_000;
export const DEFAULT_MAX_COUNT = 4;
export const DEFAULT_MAX_SINGLE_BYTES = 4_000_000;

export interface ImageBudgetConfig {
	maxBytes: number;
	maxCount: number;
	maxSingleBytes: number;
}

export interface ImageBudgetStats {
	requestsChecked: number;
	requestsTrimmed: number;
	imagesOmitted: number;
	bytesSaved: number;
	oversizedBlocked: number;
}

interface ImageBlock {
	type: "image";
	data: string;
	mimeType?: string;
}

interface ContentMessage {
	role?: string;
	content?: unknown;
	[key: string]: unknown;
}

function parseNonNegInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): ImageBudgetConfig {
	return {
		maxBytes: parseNonNegInt(env.PI_IMAGE_BUDGET_BYTES, DEFAULT_MAX_BYTES),
		maxCount: parseNonNegInt(env.PI_IMAGE_BUDGET_COUNT, DEFAULT_MAX_COUNT),
		maxSingleBytes: parseNonNegInt(env.PI_IMAGE_BUDGET_SINGLE_BYTES, DEFAULT_MAX_SINGLE_BYTES),
	};
}

function isImageBlock(block: unknown): block is ImageBlock {
	if (!block || typeof block !== "object") return false;
	const b = block as { type?: unknown; data?: unknown };
	return b.type === "image" && typeof b.data === "string";
}

function formatKiB(bytes: number): string {
	return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString("en-US")} KiB`;
}

function rawBytesOfBase64(b64Len: number): number {
	return Math.floor((b64Len * 3) / 4);
}

export function formatPlaceholder(mimeType: string | undefined, b64Bytes: number, oversized: boolean, limitBytes: number): string {
	const mime = mimeType || "image";
	const rawKiB = formatKiB(rawBytesOfBase64(b64Bytes));
	const b64KiB = formatKiB(b64Bytes);
	if (oversized) {
		return (
			`[image-budget: omitted oversized ${mime} (${rawKiB} raw, ${b64KiB} base64; ` +
			`single-image limit is ${formatKiB(limitBytes)} base64). ` +
			`Re-render at a lower resolution (for example 72-100 ppi) or inspect the text source instead.]`
		);
	}
	return (
		`[image-budget: omitted older ${mime} (${rawKiB} raw, ${b64KiB} base64) ` +
		`to stay within the request payload budget; re-read the file if needed.]`
	);
}

export interface TrimResult<T> {
	changed: boolean;
	messages: T[];
	omittedCount: number;
	bytesSaved: number;
}

/**
 * Keep the newest images that fit within `config.maxCount` and `config.maxBytes`,
 * omitting any image larger than `config.maxSingleBytes` and any older images
 * past the rolling budget. Returns `changed: false` when nothing is omitted.
 */
export function trimContextImages<T extends ContentMessage>(messages: T[], config: ImageBudgetConfig): TrimResult<T> {
	const refs: Array<{ msgIdx: number; blockIdx: number; bytes: number; mimeType?: string }> = [];
	for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
		const content = messages[msgIdx]?.content;
		if (!Array.isArray(content)) continue;
		for (let blockIdx = 0; blockIdx < content.length; blockIdx++) {
			const block = content[blockIdx];
			if (isImageBlock(block)) {
				refs.push({ msgIdx, blockIdx, bytes: block.data.length, mimeType: block.mimeType });
			}
		}
	}

	if (refs.length === 0) {
		return { changed: false, messages, omittedCount: 0, bytesSaved: 0 };
	}

	const keep = new Array<boolean>(refs.length).fill(false);
	const oversized = new Array<boolean>(refs.length).fill(false);
	let keptCount = 0;
	let keptBytes = 0;
	let omittedCount = 0;
	let bytesSaved = 0;

	for (let i = refs.length - 1; i >= 0; i--) {
		const ref = refs[i];
		if (config.maxSingleBytes > 0 && ref.bytes > config.maxSingleBytes) {
			oversized[i] = true;
			omittedCount += 1;
			bytesSaved += ref.bytes;
			continue;
		}
		const withinCount = config.maxCount === 0 || keptCount < config.maxCount;
		const withinBytes = config.maxBytes === 0 || keptBytes + ref.bytes <= config.maxBytes || keptCount === 0;
		if (withinCount && withinBytes) {
			keep[i] = true;
			keptCount += 1;
			keptBytes += ref.bytes;
		} else {
			omittedCount += 1;
			bytesSaved += ref.bytes;
		}
	}

	if (omittedCount === 0) {
		return { changed: false, messages, omittedCount: 0, bytesSaved: 0 };
	}

	const omitsByMsg = new Map<number, Map<number, { bytes: number; mimeType?: string; oversized: boolean }>>();
	for (let i = 0; i < refs.length; i++) {
		if (keep[i]) continue;
		const ref = refs[i];
		let byBlock = omitsByMsg.get(ref.msgIdx);
		if (!byBlock) {
			byBlock = new Map();
			omitsByMsg.set(ref.msgIdx, byBlock);
		}
		byBlock.set(ref.blockIdx, { bytes: ref.bytes, mimeType: ref.mimeType, oversized: oversized[i] });
	}

	const nextMessages = messages.map((msg, msgIdx) => {
		const byBlock = omitsByMsg.get(msgIdx);
		if (!byBlock || !Array.isArray(msg.content)) return msg;
		const nextContent = msg.content.map((block, blockIdx) => {
			const info = byBlock.get(blockIdx);
			if (!info) return block;
			return {
				type: "text",
				text: formatPlaceholder(info.mimeType, info.bytes, info.oversized, config.maxSingleBytes),
			};
		});
		return { ...msg, content: nextContent };
	});

	return { changed: true, messages: nextMessages, omittedCount, bytesSaved };
}

/**
 * Guard a single `tool_result` content array against an individual image larger
 * than `config.maxSingleBytes`. Returns `undefined` when all blocks fit.
 */
export function guardToolResultContent(
	content: unknown,
	config: ImageBudgetConfig,
): { content: unknown[]; blockedCount: number; bytesSaved: number } | undefined {
	if (config.maxSingleBytes <= 0 || !Array.isArray(content)) return undefined;
	let blockedCount = 0;
	let bytesSaved = 0;
	for (const block of content) {
		if (isImageBlock(block) && block.data.length > config.maxSingleBytes) {
			blockedCount += 1;
			bytesSaved += block.data.length;
		}
	}
	if (blockedCount === 0) return undefined;
	const nextContent = content.map((block) => {
		if (isImageBlock(block) && block.data.length > config.maxSingleBytes) {
			return {
				type: "text",
				text: formatPlaceholder(block.mimeType, block.data.length, true, config.maxSingleBytes),
			};
		}
		return block;
	});
	return { content: nextContent, blockedCount, bytesSaved };
}

export function formatStats(config: ImageBudgetConfig, stats: ImageBudgetStats): string {
	const countCap = config.maxCount === 0 ? "off" : String(config.maxCount);
	const byteCap = config.maxBytes === 0 ? "off" : formatKiB(config.maxBytes);
	const singleCap = config.maxSingleBytes === 0 ? "off" : formatKiB(config.maxSingleBytes);
	return (
		`image-budget: active (max ${countCap} images, ${byteCap} total base64, ${singleCap} per image; ` +
		`${stats.requestsTrimmed}/${stats.requestsChecked} requests trimmed, ` +
		`${stats.imagesOmitted} older omitted, ${stats.oversizedBlocked} oversized blocked, ` +
		`${formatKiB(stats.bytesSaved)} saved)`
	);
}

export default function imageBudget(pi: ExtensionAPI): void {
	const config = resolveConfig();
	const stats: ImageBudgetStats = {
		requestsChecked: 0,
		requestsTrimmed: 0,
		imagesOmitted: 0,
		bytesSaved: 0,
		oversizedBlocked: 0,
	};

	pi.on("tool_result", (event, ctx) => {
		const guarded = guardToolResultContent(event.content, config);
		if (!guarded) return undefined;
		stats.oversizedBlocked += guarded.blockedCount;
		stats.bytesSaved += guarded.bytesSaved;
		if (ctx.hasUI) {
			ctx.ui.notify(
				`image-budget: omitted ${guarded.blockedCount} oversized image(s) (${formatKiB(guarded.bytesSaved)} base64)`,
				"warning",
			);
		}
		return { content: guarded.content as typeof event.content };
	});

	pi.on("context", (event) => {
		stats.requestsChecked += 1;
		const res = trimContextImages(event.messages as ContentMessage[], config);
		if (!res.changed) return undefined;
		stats.requestsTrimmed += 1;
		stats.imagesOmitted += res.omittedCount;
		stats.bytesSaved += res.bytesSaved;
		return { messages: res.messages as typeof event.messages };
	});

	pi.registerCommand("image-budget", {
		description: "Show rolling image payload budget limits and savings",
		handler: async (_args, ctx) => {
			if (ctx.hasUI) ctx.ui.notify(formatStats(config, stats), "info");
		},
	});
}
