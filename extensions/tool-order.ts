/**
 * tool-order: prevents concurrent data races between sibling tool calls emitted in the same
 * assistant turn (such as `edit` + `bash` racing on the same file), replacing races with
 * automatic dependency-ordered execution inside the same turn.
 *
 * How it works:
 *   Pi's default parallel tool mode preflights every sibling call in assistant source order
 *   (`tool_execution_start` -> `tool_call`) and then executes them together under `Promise.all`.
 *   Without ordering, `[edit("foo.py"), bash("python3 foo.py")]` runs `bash` before `edit`
 *   finishes writing `foo.py`.
 *
 *   This extension wraps the built-in filesystem and shell tools (`edit`, `write`, `read`,
 *   `grep`, `find`, `ls`, `bash`, and `powershell`) while keeping their exact built-in schemas,
 *   prompt text, renderers, settings, and active-tool membership (`defaultActive: false`).
 *   Within each assistant batch, calls execute as a dependency DAG:
 *     - Independent edits and reads on different files still run in full parallel.
 *     - Same-file hazards (`edit`/`write` <-> `edit`/`write`/`read`) serialize in source order.
 *     - Tree scans (`grep`/`find`/`ls`) serialize with writes inside their target subtree.
 *     - Shell calls (`bash`/`powershell`) act as barriers against earlier file tools and earlier
 *       shell calls (opt out of `shell <-> shell` serialization with `# tool-order: parallel-ok`;
 *       `write_file <-> shell` ordering is never bypassed).
 *     - Fail-fast propagation: if an upstream `edit`/`write`/`shell` fails or is blocked,
 *       dependent `edit`/`write`/`shell` calls skip execution with a clear error instead of
 *       building, syncing, or committing stale files.
 *     - Unwrapped external tools that touch a conflicting path (e.g. `append_file` after `write`
 *       on the same path) are blocked in `tool_call` so no race can slip around the scheduler.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
	type ExtensionAPI,
	SettingsManager,
	type ToolDefinition,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";

export const PARALLEL_OK_MARKER = "# tool-order: parallel-ok";
export const TOOL_ORDER_BARRIER_SYMBOL = Symbol.for("ssf.pi.tool-order.barrier.v1");
export const TOOL_ORDER_AWARE_SYMBOL = Symbol.for("ssf.pi.tool-order.aware.v1");
export const TOOL_ORDER_BEFORE_EXECUTE_SYMBOL = Symbol.for("ssf.pi.tool-order.before-execute.v1");
const BG_JOBS_BASH_EXECUTOR_SYMBOL = Symbol.for("ssf.pi.bg-jobs.bash-executor.v1");

export interface ToolOrderBarrier {
	waitBeforeExecute: (id: string, signal?: AbortSignal) => Promise<string | undefined>;
	finish: (id: string, ok: boolean, error?: string) => void;
}

export type ToolOrderBeforeExecute = (
	toolCallId: string,
	params: unknown,
	ctx: { cwd: string },
) => string | undefined | Promise<string | undefined>;

const GUIDELINE =
	"Tool calls in one turn are dependency-ordered by `tool-order`: independent `edit`/`write`/`read` calls on " +
	"different files run in parallel, while same-file hazards (`write` -> `append_file` -> `edit` -> `read`) and " +
	"`edit`/`write`/`append_file` -> `bash` chains automatically execute in source order within the same turn " +
	"(skipping downstream mutations/shell calls if an upstream write fails). Include `# tool-order: parallel-ok` " +
	"in a `bash` command only to allow independent read-only shell calls to overlap with each other.";

export type ToolClass =
	| { kind: "write_file"; path: string; rawPath: string; label: string }
	| { kind: "read_file"; path: string; rawPath: string; label: string }
	| { kind: "read_tree"; path: string; rawPath: string; label: string }
	| { kind: "shell"; parallelOk: boolean; label: string }
	| { kind: "other"; label: string };

export interface BatchCallRecord {
	id: string;
	toolName: string;
	wrapped: boolean;
	cls: ToolClass;
}

export interface Dependency {
	id: string;
	label: string;
	failFast: boolean;
}

export interface StepOutcome {
	ok: boolean;
	error?: string;
}

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(homedir(), p.slice(2));
	return p;
}

/**
 * Canonicalize a filesystem path for hazard comparison: resolves `~` and relative paths against
 * `cwd`, and resolves symlinks on the target or its deepest existing ancestor so aliases like
 * `/var/...` vs `/private/var/...` or `./a` vs `a` always compare equal.
 */
export function canonicalPath(rawPath: string, cwd: string): string {
	const cleaned = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
	const expanded = expandHome(cleaned);
	const abs = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(cwd, expanded);
	try {
		return realpathSync(abs);
	} catch {
		const tail: string[] = [];
		let cur = abs;
		while (true) {
			const parent = path.dirname(cur);
			if (parent === cur) return abs;
			tail.push(path.basename(cur));
			cur = parent;
			if (existsSync(cur)) {
				try {
					return path.join(realpathSync(cur), ...tail.reverse());
				} catch {
					return abs;
				}
			}
		}
	}
}

/** True when `candidate` equals `root` or lies inside directory `root`. */
export function isPathInside(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
	return candidate.startsWith(prefix);
}

export function hasParallelOkMarker(command: unknown): boolean {
	return typeof command === "string" && command.includes(PARALLEL_OK_MARKER);
}

function stringArg(args: unknown, key: string): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const v = (args as Record<string, unknown>)[key];
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function classifyToolCall(toolName: string, args: unknown, cwd: string): ToolClass {
	if (toolName === "edit" || toolName === "write" || toolName === "append_file") {
		const rawPath = stringArg(args, "path") ?? "";
		return rawPath
			? { kind: "write_file", path: canonicalPath(rawPath, cwd), rawPath, label: `${toolName} (${rawPath})` }
			: { kind: "shell", parallelOk: false, label: toolName };
	}
	if (toolName === "read") {
		const rawPath = stringArg(args, "path") ?? "";
		return rawPath
			? { kind: "read_file", path: canonicalPath(rawPath, cwd), rawPath, label: `read (${rawPath})` }
			: { kind: "other", label: "read" };
	}
	if (toolName === "grep" || toolName === "find" || toolName === "ls") {
		const rawPath = stringArg(args, "path") ?? ".";
		return { kind: "read_tree", path: canonicalPath(rawPath, cwd), rawPath, label: `${toolName} (${rawPath})` };
	}
	if (toolName === "bash" || toolName === "powershell") {
		return { kind: "shell", parallelOk: hasParallelOkMarker(stringArg(args, "command")), label: toolName };
	}
	const maybePath = stringArg(args, "path");
	if (maybePath) {
		return { kind: "write_file", path: canonicalPath(maybePath, cwd), rawPath: maybePath, label: `${toolName} (${maybePath})` };
	}
	return { kind: "other", label: toolName };
}

/** Pure hazard graph edge computation between earlier sibling calls and `current`. */
export function computeDependencies(earlier: readonly BatchCallRecord[], current: ToolClass): Dependency[] {
	const deps: Dependency[] = [];
	for (const prev of earlier) {
		const p = prev.cls;
		if (current.kind === "write_file") {
			if (p.kind === "write_file" && p.path === current.path) {
				deps.push({ id: prev.id, label: p.label, failFast: true });
			} else if (p.kind === "read_file" && p.path === current.path) {
				deps.push({ id: prev.id, label: p.label, failFast: false });
			} else if (p.kind === "read_tree" && isPathInside(current.path, p.path)) {
				deps.push({ id: prev.id, label: p.label, failFast: false });
			} else if (p.kind === "shell") {
				deps.push({ id: prev.id, label: p.label, failFast: true });
			}
		} else if (current.kind === "read_file") {
			if (p.kind === "write_file" && p.path === current.path) {
				deps.push({ id: prev.id, label: p.label, failFast: false });
			} else if (p.kind === "shell") {
				deps.push({ id: prev.id, label: p.label, failFast: false });
			}
		} else if (current.kind === "read_tree") {
			if (p.kind === "write_file" && isPathInside(p.path, current.path)) {
				deps.push({ id: prev.id, label: p.label, failFast: false });
			} else if (p.kind === "shell") {
				deps.push({ id: prev.id, label: p.label, failFast: false });
			}
		} else if (current.kind === "shell") {
			if (p.kind === "write_file") {
				deps.push({ id: prev.id, label: p.label, failFast: true });
			} else if (p.kind === "read_file" || p.kind === "read_tree") {
				deps.push({ id: prev.id, label: p.label, failFast: false });
			} else if (p.kind === "shell" && !current.parallelOk) {
				deps.push({ id: prev.id, label: p.label, failFast: true });
			}
		}
	}
	return deps;
}

interface InternalEntry extends BatchCallRecord {
	settled: boolean;
	outcome?: StepOutcome;
	promise: Promise<StepOutcome>;
	resolve: (outcome: StepOutcome) => void;
	deps: Dependency[];
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("Operation aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("Operation aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(val) => {
				signal.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

export class ToolOrderScheduler {
	private order: InternalEntry[] = [];
	private byId = new Map<string, InternalEntry>();

	recordStart(id: string, toolName: string, args: unknown, cwd: string, wrapped: boolean): void {
		if (this.byId.has(id)) return;
		const cls = classifyToolCall(toolName, args, cwd);
		const deps = computeDependencies(this.order, cls);
		let resolveFn!: (outcome: StepOutcome) => void;
		const promise = new Promise<StepOutcome>((resolve) => {
			resolveFn = resolve;
		});
		const entry: InternalEntry = { id, toolName, wrapped, cls, settled: false, promise, resolve: resolveFn, deps };
		this.order.push(entry);
		this.byId.set(id, entry);
	}

	updateInput(id: string, toolName: string, input: unknown, cwd: string): void {
		const entry = this.byId.get(id);
		if (!entry) return;
		const idx = this.order.indexOf(entry);
		entry.cls = classifyToolCall(toolName, input, cwd);
		entry.deps = computeDependencies(this.order.slice(0, idx), entry.cls);
	}

	/**
	 * For unwrapped tools (such as custom or extension-registered tools like `append_file`), check
	 * whether an unsettled earlier sibling conflicts with `id`. Returns a refusal message if so.
	 */
	unwrappedConflictReason(id: string): string | undefined {
		const entry = this.byId.get(id);
		if (!entry || entry.wrapped) return undefined;
		for (const dep of entry.deps) {
			const prev = this.byId.get(dep.id);
			if (prev && !prev.settled) {
				return (
					`tool-order: refusing concurrent \`${entry.cls.label}\` while earlier \`${dep.label}\` ` +
					"is still pending in the same turn. Wait for it to finish and re-issue in the next turn."
				);
			}
			if (prev && prev.settled && dep.failFast && prev.outcome && !prev.outcome.ok) {
				return `tool-order: skipped \`${entry.cls.label}\` because earlier \`${dep.label}\` failed.`;
			}
		}
		return undefined;
	}

	/**
	 * Wait for all upstream dependencies of `id`. Returns a skip reason if any `failFast`
	 * predecessor failed or was blocked; returns `undefined` when it is safe to run.
	 */
	async waitBeforeExecute(id: string, signal?: AbortSignal): Promise<string | undefined> {
		const entry = this.byId.get(id);
		if (!entry || entry.deps.length === 0) return undefined;
		const waitPromises = entry.deps.map((dep) => {
			const prev = this.byId.get(dep.id);
			return prev ? prev.promise.then((outcome) => ({ dep, outcome })) : Promise.resolve({ dep, outcome: { ok: true } });
		});
		const results = await awaitWithSignal(Promise.all(waitPromises), signal);
		for (const { dep, outcome } of results) {
			if (dep.failFast && !outcome.ok) {
				const detail = outcome.error ? ` (${outcome.error.slice(0, 160)})` : "";
				return `tool-order: skipped \`${entry.cls.label}\` because earlier \`${dep.label}\` failed${detail}. Fix the earlier failure and retry.`;
			}
		}
		return undefined;
	}

	finish(id: string, ok: boolean, error?: string): void {
		const entry = this.byId.get(id);
		if (!entry || entry.settled) return;
		entry.settled = true;
		entry.outcome = { ok, error };
		entry.resolve(entry.outcome);
	}

	reset(): void {
		for (const entry of this.order) {
			if (!entry.settled) {
				entry.settled = true;
				entry.outcome = { ok: false, error: "turn ended before completion" };
				entry.resolve(entry.outcome);
			}
		}
		this.order = [];
		this.byId.clear();
	}

	getDependencies(id: string): readonly Dependency[] {
		return this.byId.get(id)?.deps ?? [];
	}
}

function extractText(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	for (const part of content) {
		if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
			const t = (part as { text?: unknown }).text;
			if (typeof t === "string" && t.trim().length > 0) return t.trim();
		}
	}
	return undefined;
}

const WRAPPED_TOOL_NAMES = new Set(["edit", "write", "read", "grep", "find", "ls", "bash", "powershell"]);

export function isSchedulerAwareTool(toolName: string): boolean {
	if (WRAPPED_TOOL_NAMES.has(toolName)) return true;
	const aware = (globalThis as Record<symbol, unknown>)[TOOL_ORDER_AWARE_SYMBOL];
	return aware instanceof Set && aware.has(toolName);
}

export async function runBeforeExecuteHooks(
	toolName: string,
	toolCallId: string,
	params: unknown,
	ctx: { cwd: string },
): Promise<string | undefined> {
	const registry = (globalThis as Record<symbol, unknown>)[TOOL_ORDER_BEFORE_EXECUTE_SYMBOL];
	if (!(registry instanceof Map)) return undefined;
	const byOwner = registry.get(toolName);
	if (!(byOwner instanceof Map)) return undefined;
	for (const hook of byOwner.values()) {
		if (typeof hook !== "function") continue;
		const err = await hook(toolCallId, params, ctx);
		if (typeof err === "string" && err.length > 0) return err;
	}
	return undefined;
}

function loadBuiltinOptions(cwd: string): {
	autoResizeImages?: boolean;
	commandPrefix?: string;
	shellPath?: string;
} {
	try {
		const sm = SettingsManager.create(cwd);
		return {
			autoResizeImages: sm.getImageAutoResize(),
			commandPrefix: sm.getShellCommandPrefix(),
			shellPath: sm.getShellPath(),
		};
	} catch {
		return {};
	}
}

function wrapToolDefinition(def: ToolDefinition<any, any, any>, scheduler: ToolOrderScheduler): ToolDefinition<any, any, any> {
	return {
		...def,
		defaultActive: false,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const skipReason = await scheduler.waitBeforeExecute(toolCallId, signal);
			if (skipReason) {
				scheduler.finish(toolCallId, false, skipReason);
				return {
					isError: true,
					content: [{ type: "text", text: skipReason }],
					details: undefined,
				};
			}
			let ok = false;
			let errMsg: string | undefined;
			try {
				const beforeErr = await runBeforeExecuteHooks(def.name, toolCallId, params, ctx);
				if (beforeErr) {
					errMsg = beforeErr;
					return {
						isError: true,
						content: [{ type: "text", text: beforeErr }],
						details: undefined,
					};
				}
				const bgBash =
					def.name === "bash"
						? (globalThis as Record<symbol, unknown>)[BG_JOBS_BASH_EXECUTOR_SYMBOL]
						: undefined;
				const res =
					typeof bgBash === "function"
						? await (bgBash as typeof def.execute)(toolCallId, params, signal, onUpdate, ctx)
						: await def.execute(toolCallId, params, signal, onUpdate, ctx);
				ok = (res as { isError?: boolean } | undefined)?.isError !== true;
				if (!ok) errMsg = extractText(res);
				return res;
			} catch (err) {
				ok = false;
				errMsg = err instanceof Error ? err.message : String(err);
				throw err;
			} finally {
				scheduler.finish(toolCallId, ok, errMsg);
			}
		},
	};
}

export default function (pi: ExtensionAPI) {
	const scheduler = new ToolOrderScheduler();
	const barrier: ToolOrderBarrier = {
		waitBeforeExecute: (id, signal) => scheduler.waitBeforeExecute(id, signal),
		finish: (id, ok, err) => scheduler.finish(id, ok, err),
	};
	(globalThis as Record<symbol, unknown>)[TOOL_ORDER_BARRIER_SYMBOL] = barrier;

	const initCwd = process.cwd();
	const opts = loadBuiltinOptions(initCwd);

	const baseDefs: ToolDefinition<any, any, any>[] = [
		createReadToolDefinition(initCwd, { autoResizeImages: opts.autoResizeImages }),
		createEditToolDefinition(initCwd),
		createWriteToolDefinition(initCwd),
		createGrepToolDefinition(initCwd),
		createFindToolDefinition(initCwd),
		createLsToolDefinition(initCwd),
		createBashToolDefinition(initCwd, { commandPrefix: opts.commandPrefix, shellPath: opts.shellPath }),
		createPowerShellToolDefinition(initCwd),
	];

	for (const def of baseDefs) {
		pi.registerTool(wrapToolDefinition(def, scheduler));
	}

	pi.on("before_agent_start", async (event) => {
		const guidelines = event.systemPromptOptions?.promptGuidelines;
		if (Array.isArray(guidelines) && !guidelines.includes(GUIDELINE)) {
			guidelines.push(GUIDELINE);
		}
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.parentToolCallId) return;
		scheduler.recordStart(event.toolCallId, event.toolName, event.args, ctx.cwd, isSchedulerAwareTool(event.toolName));
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.parentToolCallId) return undefined;
		scheduler.updateInput(event.toolCallId, event.toolName, event.input, ctx.cwd);
		const blockReason = scheduler.unwrappedConflictReason(event.toolCallId);
		return blockReason ? { block: true, reason: blockReason } : undefined;
	});

	pi.on("tool_execution_end", (event) => {
		if (event.parentToolCallId) return;
		const errMsg = event.isError ? extractText(event.result) : undefined;
		scheduler.finish(event.toolCallId, !event.isError, errMsg);
	});

	pi.on("message_end", (event) => {
		if ((event.message as { role?: string } | undefined)?.role === "assistant") {
			scheduler.reset();
		}
	});
	pi.on("turn_end", () => scheduler.reset());
	pi.on("agent_end", () => scheduler.reset());
	pi.on("session_start", () => scheduler.reset());
}
