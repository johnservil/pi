// Asynchronous event-driven wake extension for Pi.
//
// Zero blocking bash calls, zero idle token spend:
// - Local events (kernel inotify via fs.watch, ~1 ms latency):
//     1. ~/.pi/agent/wake-trigger.txt (any local script or webhook can write a line)
//     2. Optional fleet delivery file (`donePath` in ~/.pi/agent/event-wake.json,
//        e.g. ~/bench-hashes-validation/inbox/DONE.txt)
// - Remote GitHub events (ETag If-None-Match conditional requests; 304 uses zero
//   GitHub rate limit and zero LLM tokens): new comments, new threads, and
//   new assignments on configured repositories (`repos` in event-wake.json)
//   that ask something of `me`: my move, my name, a thread assigned to me,
//   a thread I opened that is now closed, or a newly opened unassigned issue
//   without a Next move for someone else. Also what a colleague does to an open
//   pull request that `me` opened: a review of it (an approval, a request for
//   changes, or comments), its merge, or its close.
//   Unseen: reviews and diff comments on pull requests that others opened, and
//   later edits and dismissals.
//
// A notice that arrives while the agent works joins the run at its next step
// (Pi's "steer" delivery) and costs its own words. Only a notice that finds the
// agent idle starts a turn.
//
// Which comments are new is decided by GitHub's comment IDs alone, which only rise:
// a repository's cursor is the greatest ID seen there. New threads go by their
// numbers in the same way. A review is new when its ID is not among those seen
// on its pull request. No time GitHub reports is compared with a clock, sent back to it, or
// shown. A pull request's `updated_at` is kept only to tell whether the pull
// request has changed since its reviews were last read: it is compared with its
// own earlier value, for equality. This program's own clock times its own polls.
//
// Configuration: ~/.pi/agent/event-wake.json (or PI_EVENT_WAKE_* env vars).
// Commands: /watch [on|off|status|now|test]

import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	watch,
	writeFileSync,
	type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HOME = homedir();
const AGENT_DIR = join(HOME, ".pi", "agent");
const CONFIG_PATH = join(AGENT_DIR, "event-wake.json");
const TRIGGER_NAME = "wake-trigger.txt";
const TRIGGER_PATH = join(AGENT_DIR, TRIGGER_NAME);
const STATE_PATH = join(AGENT_DIR, "event-wake-state.json");
const CODE = "needs-me filter over comments, new threads (incl. unassigned new issues), assignments, and reviews, merges and closes of my pull requests; notices join the run";
const DEFAULT_INTERVAL_MS = 30_000;
const PAGE = 30;
const MAX_PAGES = 10;

export interface WakeConfig {
	/** GitHub login for this agent (e.g. "your-github-login"). Empty disables GitHub polling. */
	me: string;
	/** Short display/first name recognized after "Next move:" (defaults to `me`). */
	myName: string;
	/** Watched repositories as "owner/repo". */
	repos: string[];
	/** Candidate file paths holding a GitHub token (first readable non-empty file wins). */
	tokenPaths: string[];
	/** Optional append-only local completion log to watch (e.g. inbox/DONE.txt). */
	donePath: string | null;
	/** Logins whose own threads/comments never wake this agent (always includes `me`). */
	ignoreAuthors: string[];
	/** GitHub poll interval in milliseconds (minimum 5000). */
	intervalMs: number;
}

export function expandHome(p: string, home = HOME): string {
	if (p === "~") return home;
	if (p.startsWith("~/")) return join(home, p.slice(2));
	return p;
}

export function parseConfig(
	raw: Partial<WakeConfig> | null,
	env: Record<string, string | undefined> = process.env,
	home = HOME,
): WakeConfig {
	const me = (env.PI_EVENT_WAKE_ME ?? raw?.me ?? "").trim();
	const myName = (env.PI_EVENT_WAKE_NAME ?? raw?.myName ?? me).trim();
	const envRepos = env.PI_EVENT_WAKE_REPOS
		? env.PI_EVENT_WAKE_REPOS.split(",").map((s) => s.trim()).filter(Boolean)
		: null;
	const repos = (envRepos ?? (Array.isArray(raw?.repos) ? raw.repos : []))
		.map((s) => String(s).trim())
		.filter(Boolean);
	const envToken = env.PI_EVENT_WAKE_TOKEN_PATH?.trim();
	const rawTokens = envToken
		? [envToken]
		: Array.isArray(raw?.tokenPaths)
			? raw.tokenPaths.map((s) => String(s).trim()).filter(Boolean)
			: [];
	const tokenPaths = rawTokens.map((p) => expandHome(p, home));
	const rawDone = (env.PI_EVENT_WAKE_DONE_PATH ?? raw?.donePath ?? "").trim();
	const donePath = rawDone ? expandHome(rawDone, home) : null;
	const rawIgnore = Array.isArray(raw?.ignoreAuthors)
		? raw.ignoreAuthors.map((s) => String(s).trim()).filter(Boolean)
		: ["github-actions[bot]"];
	const ignoreSet = new Set(rawIgnore);
	if (me) ignoreSet.add(me);
	const rawInterval = Number(env.PI_EVENT_WAKE_INTERVAL_MS ?? raw?.intervalMs ?? DEFAULT_INTERVAL_MS);
	const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 5_000 ? Math.floor(rawInterval) : DEFAULT_INTERVAL_MS;
	return {
		me,
		myName,
		repos,
		tokenPaths,
		donePath,
		ignoreAuthors: [...ignoreSet],
		intervalMs,
	};
}

export function loadConfig(configPath = CONFIG_PATH, env: Record<string, string | undefined> = process.env, home = HOME): WakeConfig {
	let raw: Partial<WakeConfig> | null = null;
	try {
		if (existsSync(configPath)) {
			raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<WakeConfig>;
		}
	} catch {
		raw = null;
	}
	return parseConfig(raw, env, home);
}

export interface Comment {
	id: number;
	body?: string;
	html_url?: string;
	issue_url?: string;
	user?: { login?: string };
}

/**
 * The items of a listing (a repository's comments, or its threads) newer than `cursor` (the
 * greatest ID seen so far; undefined before the first look), oldest first, and the new cursor.
 * `page(n)` gives the listing's n-th page, newest first, or null when it could not be read.
 * Returns null when a page could not be read: the cursor stays, and the look is made again.
 *
 * The first look reports nothing and takes the newest item's ID as the cursor.
 */
export async function newItems<T extends { id: number }>(
	cursor: number | undefined,
	page: (n: number) => Promise<T[] | null>,
): Promise<{ fresh: T[]; cursor: number; more: boolean } | null> {
	const fresh: T[] = [];
	let more = false;
	for (let n = 1; ; n++) {
		const items = await page(n);
		if (items === null) return null;
		const newer = items.filter((c) => cursor === undefined || c.id > cursor);
		fresh.push(...newer);
		if (cursor === undefined || newer.length < items.length || items.length < PAGE) break;
		if (n === MAX_PAGES) {
			more = true;
			break;
		}
	}
	const greatest = fresh.reduce((max, c) => Math.max(max, c.id), cursor ?? 0);
	return { fresh: cursor === undefined ? [] : fresh.sort((a, b) => a.id - b.id), cursor: greatest, more };
}

/** What a look reads of the issue or PR a comment belongs to. */
export interface Thread {
	state?: string;
	user?: { login?: string };
	assignees?: { login?: string }[];
}

export interface Identity {
	me: string;
	myName: string;
	ignoreAuthors?: Set<string>;
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lastNextMove(body: string): string | null {
	const moves = [...body.matchAll(/^\W*Next move:(.*)$/gim)];
	return moves.length > 0 ? moves[moves.length - 1][1] : null;
}

/**
 * Why a colleague's comment asks something of `id`, or null when it asks nothing.
 */
export function needsMe(body: string, thread: Thread | null, id: Identity): string | null {
	if (!id.me) return null;
	if (new RegExp(`@${escapeRe(id.me)}\\b`, "i").test(body)) return "names you";
	const next = lastNextMove(body);
	const names = id.myName && id.myName.toLowerCase() !== id.me.toLowerCase()
		? `${escapeRe(id.myName)}|${escapeRe(id.me)}`
		: escapeRe(id.me);
	if (next !== null && new RegExp(`\\b(?:${names})\\b`, "i").test(next)) return "your move";
	if (thread === null) return "thread unread";
	if (thread.user?.login === id.me && thread.state === "closed") return "your thread, closed";
	if (next === null && (thread.assignees ?? []).some((a) => a.login === id.me)) return "assigned to you";
	return null;
}

/** A thread as a repository's listing of issues and pull requests gives it. */
export interface Opened extends Thread {
	number: number;
	title?: string;
	body?: string | null;
	html_url?: string;
	/** Present on pull requests in GitHub's `/issues` listing; absent on plain issues. */
	pull_request?: unknown;
	/** Kept only to tell whether a pull request has changed; never compared with a clock. */
	updated_at?: string;
	/** Who closed or merged it, as `/issues/N` gives it. */
	closed_by?: { login?: string } | null;
}

/**
 * Why a newly opened thread warrants a wake, or null when it does not.
 */
export function newThreadReason(t: Opened, id: Identity): string | null {
	const body = String(t.body ?? "");
	const why = needsMe(body, t, id);
	if (why !== null) return why;
	if (!t.pull_request && t.state !== "closed" && (t.assignees ?? []).length === 0 && lastNextMove(body) === null) {
		return "new unassigned issue";
	}
	return null;
}

/**
 * The notices that newly opened threads ask of `id`, by `newThreadReason`. `muted` holds threads
 * as "owner/repo#N".
 */
export function threadEvents(repo: string, opened: Opened[], muted: string[], id: Identity): string[] {
	const ignore = id.ignoreAuthors ?? new Set([id.me, "github-actions[bot]"]);
	const events: string[] = [];
	for (const t of opened) {
		const author = t.user?.login ?? "";
		if (ignore.has(author) || muted.includes(`${repo}#${t.number}`)) continue;
		const why = newThreadReason(t, id);
		if (why === null) continue;
		const snippet = String(t.body ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
		events.push(`- **${repo} #${t.number}** (new thread, ${why}) — ${author}: "${t.title ?? ""}": ${snippet}\n  ${t.html_url}`);
	}
	return events;
}

/**
 * The notices for open threads newly assigned to `id.me` (not in `previous`, where `previous` is
 * undefined on the first look, which records current assignments silently).
 */
export function assignedEvents(
	repo: string,
	assigned: Opened[],
	previous: number[] | undefined,
	prevLastThread: number | undefined,
	muted: string[],
	alreadyReported: Set<number>,
	id: Identity,
): string[] {
	if (previous === undefined) return [];
	const ignore = id.ignoreAuthors ?? new Set([id.me, "github-actions[bot]"]);
	const seenBefore = new Set(previous);
	const events: string[] = [];
	for (const t of [...assigned].sort((a, b) => a.number - b.number)) {
		if (seenBefore.has(t.number) || alreadyReported.has(t.number) || muted.includes(`${repo}#${t.number}`)) continue;
		const author = t.user?.login ?? "";
		if (ignore.has(author) && prevLastThread !== undefined && t.number > prevLastThread) continue;
		const snippet = String(t.body ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
		events.push(`- **${repo} #${t.number}** (assigned to you) — ${author}: "${t.title ?? ""}": ${snippet}\n  ${t.html_url}`);
	}
	return events;
}

/** A review as `/pulls/N/reviews` gives it. */
export interface Review {
	id: number;
	/** APPROVED, CHANGES_REQUESTED, COMMENTED or DISMISSED. */
	state?: string;
	body?: string | null;
	html_url?: string;
	user?: { login?: string };
}

/** What is kept of an open pull request that `me` opened. */
export interface PullSeen {
	/** Its `updated_at` when its reviews were last read. */
	updated: string;
	/** The IDs of the reviews seen on it. A set and not a greatest ID: a review gets its ID when it is begun, and may be submitted after a later one. */
	reviews: number[];
}

/** How a look reads what the listing of open threads does not hold. */
export interface PullReader {
	/** Every review of pull request #n, or null when they could not be read. */
	reviews: (n: number) => Promise<Review[] | null>;
	/** Thread #n itself, or null when it could not be read. One that no longer exists reads as `{ state: "gone" }`. */
	thread: (n: number) => Promise<Opened | null>;
}

/**
 * One look at the open pull requests that `id.me` opened in `repo`. `mine` is the listing of the
 * open threads `id.me` opened there. `seen` is what the last look kept: undefined on the first
 * look, which reports nothing.
 *
 * The notices are for reviews that a colleague has submitted since, and for pull requests of
 * `seen` that a colleague has merged or closed since. Reviews are read only for a pull request
 * that is new or whose `updated_at` differs from the kept one.
 *
 * A pull request whose read fails keeps what was kept of it, and the look is not `complete`:
 * the caller is to make it again, and each notice still comes once. A first look that is not
 * complete gives no `seen`, so that the next look is again the first.
 */
export async function pullLook(
	repo: string,
	mine: Opened[],
	seen: Record<string, PullSeen> | undefined,
	read: PullReader,
	muted: string[],
	id: Identity,
): Promise<{ events: string[]; seen: Record<string, PullSeen> | undefined; complete: boolean }> {
	const ignore = id.ignoreAuthors ?? new Set([id.me, "github-actions[bot]"]);
	const events: string[] = [];
	const kept: Record<string, PullSeen> = {};
	let complete = true;
	/** The reviews of #num not seen before, oldest first; their notices are added unless the look is the first or the thread is muted. */
	const unseen = (num: number | string, old: PullSeen | undefined, reviews: Review[], url: string | undefined): number[] => {
		const before = new Set(old?.reviews ?? []);
		const fresh = reviews.filter((r) => !before.has(r.id)).sort((a, b) => a.id - b.id);
		if (seen !== undefined && !muted.includes(`${repo}#${num}`)) {
			for (const r of fresh) {
				const author = r.user?.login ?? "";
				if (ignore.has(author)) continue;
				const verdict = String(r.state ?? "").toLowerCase().replace(/_/g, " ") || "submitted";
				const snippet = String(r.body ?? "").replace(/\s+/g, " ").trim().slice(0, 260);
				events.push(`- **${repo} #${num}** (review of your pull request: ${verdict}) — ${author}${snippet ? `: ${snippet}` : ""}\n  ${r.html_url ?? url}`);
			}
		}
		return reviews.map((r) => r.id).sort((a, b) => a - b);
	};
	const open = mine.filter((t) => t.pull_request);
	for (const t of open) {
		const old = seen?.[t.number];
		if (old && t.updated_at && old.updated === t.updated_at) {
			kept[t.number] = old;
			continue;
		}
		const reviews = await read.reviews(t.number);
		if (reviews === null) {
			complete = false;
			// A new one is kept with no review seen, so that its close is not missed while its reviews are unread.
			kept[t.number] = old ?? { updated: "", reviews: [] };
			continue;
		}
		kept[t.number] = { updated: t.updated_at ?? "", reviews: unseen(t.number, old, reviews, t.html_url) };
	}
	for (const [num, old] of Object.entries(seen ?? {})) {
		if (open.some((t) => String(t.number) === num)) continue;
		const t = await read.thread(Number(num));
		if (t === null) {
			complete = false;
			kept[num] = old;
			continue;
		}
		if (t.state === "open") {
			// Still open: it is only past the listing's first page.
			kept[num] = old;
			continue;
		}
		if (t.state !== "closed") continue;
		// A review is often submitted just before the merge: read the reviews once more before letting go.
		const reviews = await read.reviews(Number(num));
		if (reviews === null) {
			complete = false;
			kept[num] = old;
			continue;
		}
		unseen(num, old, reviews, t.html_url);
		const actor = t.closed_by?.login ?? "";
		if (ignore.has(actor) || muted.includes(`${repo}#${num}`)) continue;
		const merged = Boolean((t.pull_request as { merged_at?: string | null } | undefined)?.merged_at);
		events.push(`- **${repo} #${num}** (your pull request, ${merged ? "merged" : "closed"}) — ${actor || "someone"}: "${t.title ?? ""}"\n  ${t.html_url}`);
	}
	return { events, seen: seen === undefined && !complete ? undefined : kept, complete };
}

interface State {
	enabled: boolean;
	code?: string;
	doneOffset: number;
	lastCommentId: Record<string, number>;
	lastThreadNumber: Record<string, number>;
	assignedThreads: Record<string, number[]>;
	/** For each repository, what is kept of each open pull request that `me` opened, by number. */
	pulls: Record<string, Record<string, PullSeen>>;
	etags: Record<string, string>;
	lastRemoteCheck: string | null;
	lastWake: string | null;
}

function readToken(cfg: WakeConfig): string | null {
	const envTok = (process.env.PI_EVENT_WAKE_TOKEN ?? process.env.GITHUB_TOKEN ?? "").trim();
	if (envTok) return envTok;
	for (const p of cfg.tokenPaths) {
		try {
			const t = readFileSync(p, "utf8").trim();
			if (t) return t;
		} catch {
			// try next
		}
	}
	return null;
}

function currentFileSize(path: string | null): number {
	if (!path) return 0;
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

function loadState(cfg: WakeConfig): State {
	const defaults: State = {
		enabled: true,
		doneOffset: currentFileSize(cfg.donePath),
		lastCommentId: {},
		lastThreadNumber: {},
		assignedThreads: {},
		pulls: {},
		etags: {},
		lastRemoteCheck: null,
		lastWake: null,
	};
	try {
		if (!existsSync(STATE_PATH)) return defaults;
		const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Partial<State>;
		if (!parsed.lastCommentId) return { ...defaults, enabled: parsed.enabled ?? true, doneOffset: parsed.doneOffset ?? defaults.doneOffset };
		return {
			enabled: parsed.enabled ?? true,
			doneOffset: parsed.doneOffset ?? defaults.doneOffset,
			lastCommentId: { ...parsed.lastCommentId },
			lastThreadNumber: { ...(parsed.lastThreadNumber ?? {}) },
			assignedThreads: { ...(parsed.assignedThreads ?? {}) },
			pulls: { ...(parsed.pulls ?? {}) },
			etags: { ...(parsed.etags ?? {}) },
			lastRemoteCheck: parsed.lastRemoteCheck ?? null,
			lastWake: parsed.lastWake ?? null,
		};
	} catch {
		return defaults;
	}
}

function saveState(state: State): void {
	try {
		mkdirSync(AGENT_DIR, { recursive: true });
		const tmp = `${STATE_PATH}.tmp`;
		writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
		renameSync(tmp, STATE_PATH);
	} catch {
		// ignore transient write errors
	}
}

export default function (pi: ExtensionAPI) {
	let cfg = loadConfig();
	let id: Identity = { me: cfg.me, myName: cfg.myName, ignoreAuthors: new Set(cfg.ignoreAuthors) };
	let state = loadState(cfg);
	let disposed = false;
	let activeCtx: ExtensionContext | null = null;
	const watchers: FSWatcher[] = [];
	let githubTimer: ReturnType<typeof setTimeout> | null = null;
	let triggerDebounce: ReturnType<typeof setTimeout> | null = null;
	let doneDebounce: ReturnType<typeof setTimeout> | null = null;
	let remoteInFlight = false;

	function refreshConfig(): void {
		cfg = loadConfig();
		id = { me: cfg.me, myName: cfg.myName, ignoreAuthors: new Set(cfg.ignoreAuthors) };
	}

	function wake(summary: string, details: string): void {
		if (disposed || !activeCtx) return;
		state.lastWake = `${new Date().toISOString()} — ${summary}`;
		saveState(state);
		if (activeCtx.hasUI) {
			activeCtx.ui.notify(`event-wake: ${summary}`, "info");
		}
		const msg = {
			customType: "event-wake",
			content: `[event-wake] ${summary}\n\n${details}`,
			display: true,
		};
		pi.sendMessage(msg, { triggerTurn: true, deliverAs: "steer" });
	}

	function checkTriggerFile(): void {
		if (disposed || !state.enabled) return;
		try {
			if (!existsSync(TRIGGER_PATH)) return;
			const text = readFileSync(TRIGGER_PATH, "utf8").trim();
			if (!text) return;
			writeFileSync(TRIGGER_PATH, "");
			wake("local wake trigger", text);
		} catch {
			// file may be mid-write
		}
	}

	function checkDoneFile(): void {
		if (disposed || !state.enabled || !cfg.donePath) return;
		try {
			if (!existsSync(cfg.donePath)) return;
			const size = statSync(cfg.donePath).size;
			if (size < state.doneOffset) {
				state.doneOffset = 0;
			}
			if (size === state.doneOffset) return;
			const buf = readFileSync(cfg.donePath);
			const added = buf.subarray(state.doneOffset).toString("utf8").trim();
			state.doneOffset = buf.length;
			saveState(state);
			if (!added) return;
			const lines = added.split("\n").filter(Boolean);
			wake(
				`fleet delivery (${lines.length} job${lines.length === 1 ? "" : "s"})`,
				lines.map((l) => `- ${l}`).join("\n"),
			);
		} catch {
			// ignore transient read errors
		}
	}

	async function ghGet(url: string, ifNoneMatch?: string): Promise<{ status: number; data: any; etag: string | null }> {
		const token = readToken(cfg);
		const headers: Record<string, string> = {
			Accept: "application/vnd.github+json",
			"User-Agent": "pi-event-wake",
		};
		if (token) headers.Authorization = `Bearer ${token}`;
		if (ifNoneMatch) headers["If-None-Match"] = ifNoneMatch;
		let resp: Response;
		try {
			resp = await fetch(url, { headers });
		} catch {
			// An unreachable GitHub is one unread answer, not the end of the look: what was found before it is still reported.
			return { status: 0, data: null, etag: null };
		}
		const etag = resp.headers.get("etag");
		if (resp.status === 304 || !resp.ok) return { status: resp.status, data: null, etag };
		return { status: resp.status, data: await resp.json(), etag };
	}

	async function readThread(repo: string, num: string): Promise<Thread | null> {
		try {
			const res = await ghGet(`https://api.github.com/repos/${repo}/issues/${num}`);
			return res.status === 200 ? (res.data as Thread) : null;
		} catch {
			return null;
		}
	}

	function mutedThreads(): string[] {
		try {
			return readFileSync(join(AGENT_DIR, "event-wake-muted.txt"), "utf8").split(/\s+/);
		} catch {
			return [];
		}
	}

	async function listed<T extends { id: number }>(repo: string, listing: "comments" | "threads"): Promise<{ fresh: T[]; more: boolean } | null> {
		const key = `${listing}:${repo}`;
		const cursors = listing === "comments" ? state.lastCommentId : state.lastThreadNumber;
		const path = listing === "comments" ? "issues/comments?sort=created" : "issues?state=all&sort=created";
		let unchanged = false;
		let firstEtag: string | null = null;
		const found = await newItems<T>(cursors[repo], async (n) => {
			const url = `https://api.github.com/repos/${repo}/${path}&direction=desc&per_page=${PAGE}&page=${n}`;
			const res = await ghGet(url, n === 1 ? state.etags[key] : undefined);
			if (n === 1 && res.status === 304) {
				unchanged = true;
				return [];
			}
			if (res.status !== 200 || !Array.isArray(res.data)) return null;
			if (n === 1) firstEtag = res.etag;
			return listing === "comments" ? res.data : res.data.map((thread: Opened) => ({ ...thread, id: thread.number }));
		});
		if (found === null || unchanged) return null;
		if (firstEtag) state.etags[key] = firstEtag;
		cursors[repo] = found.cursor;
		return found;
	}

	async function assignedListing(repo: string): Promise<Opened[] | null> {
		const key = `assigned:${repo}`;
		const url = `https://api.github.com/repos/${repo}/issues?state=open&assignee=${encodeURIComponent(cfg.me)}&sort=updated&direction=desc&per_page=100`;
		const res = await ghGet(url, state.etags[key]);
		if (res.status === 304 || res.status !== 200 || !Array.isArray(res.data)) return null;
		if (res.etag) state.etags[key] = res.etag;
		return res.data as Opened[];
	}

	/** The open threads `me` opened in `repo`, or null when the listing is unchanged or unread. The caller keeps the ETag once its look is complete. */
	async function mineListing(repo: string): Promise<{ items: Opened[]; etag: string | null } | null> {
		const url = `https://api.github.com/repos/${repo}/issues?state=open&creator=${encodeURIComponent(cfg.me)}&sort=updated&direction=desc&per_page=100`;
		const res = await ghGet(url, state.etags[`mine:${repo}`]);
		if (res.status !== 200 || !Array.isArray(res.data)) return null;
		return { items: res.data as Opened[], etag: res.etag };
	}

	function pullReader(repo: string): PullReader {
		return {
			reviews: async (num) => {
				const all: Review[] = [];
				try {
					for (let n = 1; n <= MAX_PAGES; n++) {
						const res = await ghGet(`https://api.github.com/repos/${repo}/pulls/${num}/reviews?per_page=100&page=${n}`);
						if (res.status !== 200 || !Array.isArray(res.data)) return null;
						all.push(...(res.data as Review[]));
						if (res.data.length < 100) break;
					}
				} catch {
					return null;
				}
				return all;
			},
			thread: async (num) => {
				try {
					const res = await ghGet(`https://api.github.com/repos/${repo}/issues/${num}`);
					if (res.status === 200) return res.data as Opened;
					if (res.status === 404 || res.status === 410) return { number: num, state: "gone" };
					return null;
				} catch {
					return null;
				}
			},
		};
	}

	async function checkGitHub(): Promise<string[]> {
		if (disposed || !state.enabled || remoteInFlight || !cfg.me || cfg.repos.length === 0) return [];
		remoteInFlight = true;
		const events: string[] = [];
		try {
			const muted = mutedThreads();
			const ignore = id.ignoreAuthors ?? new Set([cfg.me, "github-actions[bot]"]);
			for (const repo of cfg.repos) {
				const prevLastThread = state.lastThreadNumber[repo];
				const opened = await listed<Opened & { id: number }>(repo, "threads");
				const reportedThreads = new Set<number>();
				if (opened !== null) {
					for (const t of opened.fresh) {
						const author = t.user?.login ?? "";
						if (ignore.has(author) || muted.includes(`${repo}#${t.number}`)) continue;
						if (newThreadReason(t, id) !== null) reportedThreads.add(t.number);
					}
					events.push(...threadEvents(repo, opened.fresh, muted, id));
				}
				const assigned = await assignedListing(repo);
				if (assigned !== null) {
					events.push(...assignedEvents(repo, assigned, state.assignedThreads[repo], prevLastThread, muted, reportedThreads, id));
					state.assignedThreads[repo] = assigned.map((t) => t.number).sort((a, b) => a - b);
				}
				const mine = await mineListing(repo);
				if (mine !== null) {
					const look = await pullLook(repo, mine.items, state.pulls[repo], pullReader(repo), muted, id);
					events.push(...look.events);
					if (look.seen !== undefined) state.pulls[repo] = look.seen;
					// The ETag is kept only once the look is complete, so that an incomplete one is made again.
					if (look.complete && mine.etag) state.etags[`mine:${repo}`] = mine.etag;
					else delete state.etags[`mine:${repo}`];
				}
				const found = await listed<Comment>(repo, "comments");
				if (found === null) continue;
				const threads = new Map<string, Thread | null>();
				for (const c of found.fresh) {
					const author = c.user?.login ?? "";
					if (ignore.has(author)) continue;
					const num = String(c.issue_url ?? "").split("/").pop() ?? "";
					if (muted.includes(`${repo}#${num}`)) continue;
					if (!threads.has(num)) threads.set(num, await readThread(repo, num));
					const why = needsMe(String(c.body ?? ""), threads.get(num) ?? null, id);
					if (why === null) continue;
					const snippet = String(c.body ?? "").replace(/\s+/g, " ").trim().slice(0, 260);
					events.push(`- **${repo} #${num}** (${why}) — ${author}: ${snippet}\n  ${c.html_url}`);
				}
				if (found.more) events.push(`- **${repo}**: more than ${PAGE * MAX_PAGES} new comments; the older of them are not listed`);
			}

			state.lastRemoteCheck = new Date().toISOString();
			saveState(state);

			if (events.length > 0 && !disposed) {
				wake(`GitHub update (${events.length} event${events.length === 1 ? "" : "s"})`, events.join("\n"));
			}
		} catch {
			// network hiccup; retry on next cycle
		} finally {
			remoteInFlight = false;
		}
		return events;
	}

	function scheduleGitHub(): void {
		if (githubTimer) {
			clearTimeout(githubTimer);
			githubTimer = null;
		}
		if (disposed || !state.enabled || !cfg.me || cfg.repos.length === 0) return;
		githubTimer = setTimeout(async () => {
			await checkGitHub();
			scheduleGitHub();
		}, cfg.intervalMs);
		githubTimer.unref?.();
	}

	function stopWatchers(): void {
		for (const w of watchers.splice(0)) {
			try {
				w.close();
			} catch {
				// ignore
			}
		}
		if (githubTimer) {
			clearTimeout(githubTimer);
			githubTimer = null;
		}
		if (triggerDebounce) {
			clearTimeout(triggerDebounce);
			triggerDebounce = null;
		}
		if (doneDebounce) {
			clearTimeout(doneDebounce);
			doneDebounce = null;
		}
	}

	function startWatchers(): void {
		stopWatchers();
		if (disposed || !state.enabled) return;

		mkdirSync(AGENT_DIR, { recursive: true });
		if (!existsSync(TRIGGER_PATH)) {
			writeFileSync(TRIGGER_PATH, "");
		}
		const wTrigger = watch(AGENT_DIR, (_evt, filename) => {
			if (filename && String(filename) !== TRIGGER_NAME) return;
			if (triggerDebounce) clearTimeout(triggerDebounce);
			triggerDebounce = setTimeout(checkTriggerFile, 120);
		});
		wTrigger.on("error", () => {
			// Swallow OS watcher errors so a directory hiccup never crashes Pi.
		});
		wTrigger.unref?.();
		watchers.push(wTrigger);

		if (cfg.donePath) {
			const doneDir = dirname(cfg.donePath);
			const doneName = basename(cfg.donePath);
			if (existsSync(doneDir)) {
				const wDone = watch(doneDir, (_evt, filename) => {
					if (filename && String(filename) !== doneName) return;
					if (doneDebounce) clearTimeout(doneDebounce);
					doneDebounce = setTimeout(checkDoneFile, 150);
				});
				wDone.on("error", () => {
					// Swallow OS watcher errors so a directory hiccup never crashes Pi.
				});
				wDone.unref?.();
				watchers.push(wDone);
			}
		}

		scheduleGitHub();
	}

	pi.on("session_start", async (_event, ctx) => {
		disposed = false;
		activeCtx = ctx;
		refreshConfig();
		state = loadState(cfg);
		state.code = CODE;
		saveState(state);
		startWatchers();
		if (ctx.hasUI) {
			const ghStatus = cfg.me && cfg.repos.length > 0
				? `GitHub (${cfg.me}, ${cfg.repos.length} repos, ETag)`
				: `GitHub unconfigured (create ${CONFIG_PATH})`;
			ctx.ui.notify(
				`event-wake: ${state.enabled ? `watching wake-trigger.txt${cfg.donePath ? `, ${cfg.donePath}` : ""}, and ${ghStatus}` : "paused (/watch on)"}`,
				"info",
			);
		}
	});

	pi.on("session_shutdown", () => {
		disposed = true;
		stopWatchers();
		activeCtx = null;
	});

	pi.registerCommand("watch", {
		description: "Control async event-wake watchers: /watch [on|off|status|now|test]",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			refreshConfig();
			const cmd = (args ?? "").trim().toLowerCase() || "status";
			if (cmd === "on") {
				state.enabled = true;
				state.doneOffset = currentFileSize(cfg.donePath);
				saveState(state);
				startWatchers();
				ctx.ui.notify("event-wake: ON (local inotify + GitHub ETag)", "info");
				return;
			}
			if (cmd === "off") {
				state.enabled = false;
				saveState(state);
				stopWatchers();
				ctx.ui.notify("event-wake: OFF", "info");
				return;
			}
			if (cmd === "now") {
				const found = await checkGitHub();
				checkDoneFile();
				checkTriggerFile();
				ctx.ui.notify(`event-wake: checked now (${found.length} new GitHub event(s))`, "info");
				return;
			}
			if (cmd === "test") {
				writeFileSync(TRIGGER_PATH, `Async wake smoke test at ${new Date().toISOString()}\n`);
				ctx.ui.notify("event-wake: wrote wake-trigger.txt", "info");
				return;
			}
			const info = [
				`event-wake: ${state.enabled ? "ON" : "OFF"} (${CODE})`,
				`local: ${TRIGGER_PATH}${cfg.donePath ? `, ${cfg.donePath} (offset ${state.doneOffset})` : ""}`,
				`github (${cfg.me || "unconfigured"}): ${cfg.repos.map((r) => `${r} (comment ${state.lastCommentId[r] ?? "none yet"}, thread ${state.lastThreadNumber[r] ?? "none yet"}, assigned ${(state.assignedThreads[r] ?? []).length}, my open pulls ${Object.keys(state.pulls[r] ?? {}).length})`).join(", ")}`,
				`last check: ${state.lastRemoteCheck ?? "none"} | last wake: ${state.lastWake ?? "none"}`,
			].join(" | ");
			ctx.ui.notify(info, "info");
		},
	});
}
