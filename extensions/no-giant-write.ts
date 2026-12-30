/**
 * no-giant-write: prevents 300-second provider SSE stream timeouts
 * ("Error: Network connection lost.") caused by oversized single-shot
 * `write` or `edit` tool-call payloads.
 *
 * Defense in depth:
 *   1. Adds a permanent prompt guideline via `before_agent_start` (mutating
 *      `systemPromptOptions.promptGuidelines`, preserving prompt caching) so
 *      the model splits large writes before starting generation.
 *   2. Registers `append_file` so large new files can be written safely in
 *      <= 24 KiB chunks (`write` for chunk 1, `append_file` for the rest).
 *   3. Refuses oversized `write` (> 24 KiB new, > 16 KiB overwrite),
 *      `append_file` (> 24 KiB), and `edit` (> 32 KiB combined `newText`)
 *      in `tool_call`.
 *
 * Escape hatch (only if strictly necessary): include `giant-write: ok`
 * in a comment inside the content.
 */
import { appendFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const MAX_NEW_WRITE_BYTES = 24_576;
export const MAX_OVERWRITE_BYTES = 16_384;
export const MAX_APPEND_BYTES = 24_576;
export const MAX_EDIT_NEW_BYTES = 32_768;

export const TOOL_ORDER_BARRIER_SYMBOL = Symbol.for("ssf.pi.tool-order.barrier.v1");
export const TOOL_ORDER_AWARE_SYMBOL = Symbol.for("ssf.pi.tool-order.aware.v1");
export const TOOL_ORDER_BEFORE_EXECUTE_SYMBOL = Symbol.for("ssf.pi.tool-order.before-execute.v1");

interface ToolOrderBarrier {
	waitBeforeExecute: (id: string, signal?: AbortSignal) => Promise<string | undefined>;
	finish: (id: string, ok: boolean, error?: string) => void;
}

type ToolOrderBeforeExecute = (
	toolCallId: string,
	params: unknown,
	ctx: { cwd: string },
) => string | undefined | Promise<string | undefined>;

const GUIDELINE =
	"Never emit giant single-shot `write`, `append_file`, or `edit` payloads " +
	"(caps: <= 24 KiB for new `write`/`append_file`, <= 16 KiB for overwriting an existing file with `write`, " +
	"<= 32 KiB combined `newText` per `edit`): oversized tool calls stall SSE streams past 300s " +
	"(`Network connection lost.`). Update existing files with targeted `edit` batches; " +
	"create large new files with `write` for chunk 1 plus `append_file` for subsequent chunks.";

/**
 * Resolve a tool path argument identically to Pi's built-in file tools and `tool-order`:
 * strip leading `@`, expand `~` / `~/` against `homedir()`, and resolve relative paths against `cwd`.
 */
export function resolvePath(pathArg: string, cwd: string): string {
	const cleaned = pathArg.startsWith("@") ? pathArg.slice(1) : pathArg;
	let expanded = cleaned;
	if (cleaned === "~") {
		expanded = homedir();
	} else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
		expanded = resolve(homedir(), cleaned.slice(2));
	}
	return isAbsolute(expanded) ? normalize(expanded) : resolve(cwd, expanded);
}

export function checkWriteRefusalWithExistence(
	pathArg: string,
	content: string,
	overwriting: boolean,
): string | undefined {
	if (content.includes("giant-write: ok")) return undefined;
	const bytes = Buffer.byteLength(content, "utf8");
	const limit = overwriting ? MAX_OVERWRITE_BYTES : MAX_NEW_WRITE_BYTES;
	if (bytes <= limit) return undefined;
	if (overwriting) {
		return (
			`no-giant-write: refusing ${bytes.toLocaleString()} B overwrite of existing file \`${pathArg}\` ` +
			`(limit ${limit.toLocaleString()} B). Use small targeted \`edit\` batches instead so tool calls stay fast ` +
			"and never trigger 300s SSE stream timeouts (`Network connection lost.`)."
		);
	}
	return (
		`no-giant-write: refusing ${bytes.toLocaleString()} B single-shot \`write\` to \`${pathArg}\` ` +
		`(limit ${limit.toLocaleString()} B). Write the first <= 24 KiB chunk with \`write\`, then append remaining ` +
		"chunks with `append_file`."
	);
}

export function checkWriteRefusal(pathArg: string, content: string, cwd: string): string | undefined {
	const full = resolvePath(pathArg, cwd);
	return checkWriteRefusalWithExistence(pathArg, content, existsSync(full));
}

export function checkEditRefusal(edits: Array<{ newText?: string }>, pathArg: string): string | undefined {
	let total = 0;
	for (const e of edits) {
		const txt = e.newText ?? "";
		if (txt.includes("giant-write: ok")) return undefined;
		total += Buffer.byteLength(txt, "utf8");
	}
	if (total <= MAX_EDIT_NEW_BYTES) return undefined;
	return (
		`no-giant-write: refusing \`edit\` on \`${pathArg}\` with ${total.toLocaleString()} B combined newText ` +
		`(limit ${MAX_EDIT_NEW_BYTES.toLocaleString()} B). Split into smaller section-by-section \`edit\` calls.`
	);
}

function registerBeforeExecute(toolName: string, ownerKey: string, hook: ToolOrderBeforeExecute): void {
	const g = globalThis as Record<symbol, unknown>;
	if (!(g[TOOL_ORDER_BEFORE_EXECUTE_SYMBOL] instanceof Map)) {
		g[TOOL_ORDER_BEFORE_EXECUTE_SYMBOL] = new Map<string, Map<string, ToolOrderBeforeExecute>>();
	}
	const byTool = g[TOOL_ORDER_BEFORE_EXECUTE_SYMBOL] as Map<string, Map<string, ToolOrderBeforeExecute>>;
	let hooks = byTool.get(toolName);
	if (!hooks) {
		hooks = new Map<string, ToolOrderBeforeExecute>();
		byTool.set(toolName, hooks);
	}
	// Keyed by ownerKey so `/reload` replaces in place instead of leaking duplicate hooks.
	hooks.set(ownerKey, hook);
}

export default function (pi: ExtensionAPI) {
	const g = globalThis as Record<symbol, unknown>;
	if (!(g[TOOL_ORDER_AWARE_SYMBOL] instanceof Set)) {
		g[TOOL_ORDER_AWARE_SYMBOL] = new Set<string>();
	}
	(g[TOOL_ORDER_AWARE_SYMBOL] as Set<string>).add("append_file");

	// Post-barrier `write` overwrite check: when `tool-order` is loaded, runs *after* any earlier
	// sibling `bash` (e.g. `rm foo`) or earlier `write` on the same path finishes, eliminating
	// stale preflight `existsSync` misclassifications.
	registerBeforeExecute("write", "no-giant-write", (_toolCallId, params, ctx) => {
		if (!params || typeof params !== "object") return undefined;
		const p = params as { path?: unknown; content?: unknown };
		if (typeof p.path !== "string" || typeof p.content !== "string") return undefined;
		return checkWriteRefusal(p.path, p.content, ctx.cwd);
	});

	// Standalone fallback state (when `tool-order` is not active): tracks earlier sibling
	// shell calls and same-turn writes within the current assistant turn.
	let sawShellInTurn = false;
	const writtenPathsInTurn = new Set<string>();
	const resetTurnState = () => {
		sawShellInTurn = false;
		writtenPathsInTurn.clear();
	};

	pi.registerTool({
		name: "append_file",
		label: "Append File",
		description:
			"Append a UTF-8 text chunk (<= 24 KiB) to an existing file. Use after `write` when creating large new files in chunks.",
		promptSnippet: "Append a <= 24 KiB UTF-8 chunk to an existing file (for chunked creation of large new files)",
		promptGuidelines: [
			"When creating a new file larger than 24 KiB, use `write` for the first chunk and `append_file` for each subsequent <= 24 KiB chunk.",
		],
		parameters: Type.Object({
			path: Type.String({ description: "Path to the existing file to append to (relative or absolute)" }),
			content: Type.String({ description: "UTF-8 chunk to append (<= 24 KiB)" }),
		}),
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const barrier = (globalThis as Record<symbol, unknown>)[TOOL_ORDER_BARRIER_SYMBOL] as
				| ToolOrderBarrier
				| undefined;
			if (barrier) {
				const skipReason = await barrier.waitBeforeExecute(toolCallId, signal);
				if (skipReason) {
					barrier.finish(toolCallId, false, skipReason);
					return {
						isError: true,
						content: [{ type: "text", text: skipReason }],
						details: { path: params.path },
					};
				}
			}
			let ok = false;
			let errMsg: string | undefined;
			try {
				const bytes = Buffer.byteLength(params.content, "utf8");
				if (bytes > MAX_APPEND_BYTES && !params.content.includes("giant-write: ok")) {
					errMsg = `no-giant-write: append_file chunk is ${bytes.toLocaleString()} B (limit ${MAX_APPEND_BYTES.toLocaleString()} B). Split into smaller chunks.`;
					return {
						isError: true,
						content: [{ type: "text", text: errMsg }],
						details: { path: params.path, bytes, limit: MAX_APPEND_BYTES },
					};
				}
				const full = resolvePath(params.path, ctx.cwd);
				if (!existsSync(full)) {
					errMsg = `append_file: file does not exist: ${params.path}. Create it first with \`write\`.`;
					return {
						isError: true,
						content: [{ type: "text", text: errMsg }],
						details: { path: params.path },
					};
				}
				appendFileSync(full, params.content, "utf8");
				const newSize = statSync(full).size;
				ok = true;
				return {
					content: [
						{
							type: "text",
							text: `Appended ${bytes.toLocaleString()} B to ${params.path} (total ${newSize.toLocaleString()} B).`,
						},
					],
					details: { path: params.path, appendedBytes: bytes, totalBytes: newSize },
				};
			} catch (err) {
				errMsg = err instanceof Error ? err.message : String(err);
				throw err;
			} finally {
				barrier?.finish(toolCallId, ok, errMsg);
			}
		},
	});

	pi.on("before_agent_start", async (event) => {
		const guidelines = event.systemPromptOptions?.promptGuidelines;
		if (Array.isArray(guidelines) && !guidelines.includes(GUIDELINE)) {
			guidelines.push(GUIDELINE);
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash" || event.toolName === "powershell") {
			sawShellInTurn = true;
			return undefined;
		}
		if (isToolCallEventType("write", event)) {
			const hasBarrier = Boolean((globalThis as Record<symbol, unknown>)[TOOL_ORDER_BARRIER_SYMBOL]);
			if (hasBarrier) {
				// Preflight checks only the pure race-free new-file ceiling; the `existsSync`-dependent
				// overwrite cap runs post-barrier via `before-execute` after earlier sibling calls settle.
				const reason = checkWriteRefusalWithExistence(event.input.path, event.input.content, false);
				return reason ? { block: true, reason } : undefined;
			}
			// Standalone (no `tool-order`): avoid stale `existsSync` overwrite refusals when an earlier
			// shell call (e.g. `rm foo`) is pending in the same turn, while still catching repeated
			// writes to the same path in the same turn.
			const full = resolvePath(event.input.path, ctx.cwd);
			const overwriting = writtenPathsInTurn.has(full) || (!sawShellInTurn && existsSync(full));
			const reason = checkWriteRefusalWithExistence(event.input.path, event.input.content, overwriting);
			if (reason) return { block: true, reason };
			writtenPathsInTurn.add(full);
			return undefined;
		}
		if (isToolCallEventType("edit", event)) {
			const reason = checkEditRefusal(event.input.edits ?? [], event.input.path);
			return reason ? { block: true, reason } : undefined;
		}
		if (event.toolName === "append_file") {
			const input = event.input as { content?: string; path?: string };
			const content = input.content ?? "";
			const bytes = Buffer.byteLength(content, "utf8");
			if (bytes > MAX_APPEND_BYTES && !content.includes("giant-write: ok")) {
				return {
					block: true,
					reason: `no-giant-write: refusing ${bytes.toLocaleString()} B \`append_file\` chunk on \`${input.path ?? ""}\` (limit ${MAX_APPEND_BYTES.toLocaleString()} B). Split into smaller chunks.`,
				};
			}
		}
		return undefined;
	});

	pi.on("message_end", (event) => {
		if ((event.message as { role?: string } | undefined)?.role === "assistant") resetTurnState();
	});
	pi.on("turn_end", () => resetTurnState());
	pi.on("agent_end", () => resetTurnState());
	pi.on("session_start", () => resetTurnState());
}
