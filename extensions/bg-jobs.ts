// Parallel, event-driven, restart-safe background job orchestration for Pi.
//
// Replaces polling/sleep loops in `bash` with first-class parallel background
// execution (`bg_spawn`, `bg_status`, `bg_cancel`) that wakes the agent
// automatically via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })`
// when a job or whole batch completes — zero polling turns, zero idle token
// spend, and zero arbitrary timeouts.
//
// Restart-safe durable catcher:
// - Batch/job manifests persist atomically under ~/tmp/pi-bg-jobs/manifests/.
// - Each detached job runs inside a lightweight EXIT-trapped bash wrapper that
//   atomically writes ~/tmp/pi-bg-jobs/done/<jobId>.json and appends a JSONL
//   record to ~/tmp/pi-bg-jobs/events.jsonl even if Pi exited while it ran.
// - Detached jobs survive Pi shutdown (unless `killOnShutdown: true` is passed).
// - On `session_start`, Pi reconciles persisted manifests + done files, replays
//   any missed completion notifications exactly once (tracked in acked.json),
//   and watches done/ for any still-running jobs from before the restart.
//
// Cancellation ends the job's whole process tree and says what it found:
// - `process.kill(-pid)` reaches only the wrapper's process group. A command run
//   under GNU `timeout` (or anything else that calls setpgid or setsid) is in a
//   group of its own, and bash runs the wrapper's TERM trap only after its
//   foreground child has ended. So a cancel that signals one group can leave the
//   job running to completion while reporting it cancelled.
// - `bg_cancel` therefore reads the process table, signals every descendant of
//   the wrapper and every process group one of them leads, waits, sends SIGKILL
//   to what is left, and reports any survivor by PID as an error.
//
// Escape hatch for a rare legitimate sleep in `bash`: put `# bg-jobs: sleep-ok`
// in a shell comment in the command.

import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	watch,
	writeFileSync,
	type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_BASH_SLEEP_SECONDS = 10;
const DEFAULT_AUTO_BG_SILENCE_S = 150;
export const STAY_FG_MARKER = "# bg-jobs: stay-fg";
export const BG_JOBS_BASH_EXECUTOR_SYMBOL = Symbol.for("ssf.pi.bg-jobs.bash-executor.v1");
const LOG_DIR = join(homedir(), "tmp", "pi-bg-jobs");
const MANIFEST_DIR = join(LOG_DIR, "manifests");
const DONE_DIR = join(LOG_DIR, "done");
const EVENTS_PATH = join(LOG_DIR, "events.jsonl");
const ACKED_PATH = join(LOG_DIR, "acked.json");
const TAIL_BYTES = 4096;
const MANIFEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_SWEEP_MS = 4000;

interface JobRecord {
	id: string;
	batchId: string;
	name: string;
	command: string;
	cwd: string;
	logPath: string;
	pid: number | null;
	status: "running" | "done" | "failed" | "cancelled";
	exitCode: number | null;
	signal: string | null;
	startedAt: number;
	finishedAt: number | null;
	killOnShutdown?: boolean;
	stallAfterMs?: number;
	stallNotices?: number;
	lastLogSize?: number;
	lastActivityAt?: number;
	lastStallNoticeAt?: number;
}

interface BatchRecord {
	id: string;
	notify: "batch" | "each";
	jobIds: string[];
	notifiedComplete: boolean;
	createdAt: number;
}

interface PersistedBatch {
	id: string;
	notify: "batch" | "each";
	createdAt: number;
	jobs: JobRecord[];
}

interface DoneMarker {
	jobId: string;
	batchId: string;
	exitCode: number;
	finishedAt: number;
}

interface AckState {
	ackedJobs: string[];
	ackedBatches: string[];
	cancelledJobs: string[];
}

const WRAPPER_SCRIPT = [
	"_pi_bg_done=0",
	"_pi_bg_finish() {",
	'  local ec="$1"',
	'  if [ "$_pi_bg_done" -eq 1 ]; then return; fi',
	"  _pi_bg_done=1",
	"  trap - EXIT TERM INT HUP",
	'  local ts_s ts_ms line tmp',
	'  ts_s=$(date +%s 2>/dev/null || echo 0)',
	'  ts_ms=$(( ts_s * 1000 ))',
	'  line=$(printf \'{"jobId":"%s","batchId":"%s","exitCode":%d,"finishedAt":%d}\' "$PI_BG_JOB_ID" "$PI_BG_BATCH_ID" "$ec" "$ts_ms")',
	'  tmp="$PI_BG_DONE_DIR/${PI_BG_JOB_ID}.json.tmp.$$"',
	'  printf \'%s\\n\' "$line" > "$tmp" 2>/dev/null && mv -f "$tmp" "$PI_BG_DONE_DIR/${PI_BG_JOB_ID}.json" 2>/dev/null || true',
	'  printf \'%s\\n\' "$line" >> "$PI_BG_EVENTS_FILE" 2>/dev/null || true',
	'  exit "$ec"',
	"}",
	'trap \'_pi_bg_finish "$?"\' EXIT',
	'trap \'_pi_bg_finish 143\' TERM',
	'trap \'_pi_bg_finish 130\' INT',
	'trap \'_pi_bg_finish 129\' HUP',
	'bash -c "$PI_BG_CMD"',
	'ec=$?',
	'_pi_bg_finish "$ec"',
].join("\n");

// ---- Ending a job's process tree ----

export interface ProcRow {
	pid: number;
	ppid: number;
	pgid: number;
	/** Instantaneous %CPU reported by `ps` (optional for synthetic test rows). */
	cpu?: number;
	/** `ps` state; a zombie's starts with Z. */
	stat: string;
	/** Start time as `ps` prints it: with the PID, the identity of a process. */
	started: string;
	args: string;
}

/** Every process `ps` shows, by PID. Throws if `ps` cannot be run: a cancel must not pass for done unseen. */
export function processTable(): Map<number, ProcRow> {
	const out = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,pcpu=,stat=,lstart=,args="], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (out.status !== 0 || typeof out.stdout !== "string") {
		throw new Error(`bg-jobs: cannot read the process table (ps exit ${out.status}): ${out.stderr ?? out.error}`);
	}
	const table = new Map<number, ProcRow>();
	for (const line of out.stdout.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([0-9.]+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s*(.*)$/.exec(line);
		if (!m) continue;
		const pid = Number(m[1]);
		table.set(pid, {
			pid,
			ppid: Number(m[2]),
			pgid: Number(m[3]),
			cpu: Number(m[4]),
			stat: m[5],
			started: m[6],
			args: m[7],
		});
	}
	return table;
}

export interface JobHealthSnapshot {
	live: ProcRow[];
	totalCpu: number;
	silentMs: number | null;
	summary: string;
}

/** Lightweight non-destructive health snapshot of a running job's process tree and log activity. */
export function inspectJobHealth(rootPid: number | null, logPath?: string): JobHealthSnapshot {
	let silentMs: number | null = null;
	if (logPath && existsSync(logPath)) {
		try {
			silentMs = Math.max(0, Date.now() - statSync(logPath).mtimeMs);
		} catch {
			silentMs = null;
		}
	}
	if (!rootPid || rootPid <= 0) {
		return { live: [], totalCpu: 0, silentMs, summary: "0 live processes (no PID)" };
	}
	try {
		const table = processTable();
		const { live } = jobTree(rootPid, table, new Map(), protectedPids(table));
		const totalCpu = live.reduce((acc, r) => acc + (typeof r.cpu === "number" && Number.isFinite(r.cpu) ? r.cpu : 0), 0);
		const lines = [
			`${live.length} live process${live.length === 1 ? "" : "es"}, total CPU ${totalCpu.toFixed(1)}%` +
				(silentMs !== null ? `, log silent ${formatDuration(silentMs)}` : ""),
		];
		for (const row of live.slice(0, 8)) {
			const cpuStr = typeof row.cpu === "number" ? `${row.cpu.toFixed(1)}%` : "?";
			lines.push(`  - pid=${row.pid} ppid=${row.ppid} stat=${row.stat} cpu=${cpuStr} ${row.args.slice(0, 120)}`);
		}
		if (live.length > 8) {
			lines.push(`  - ... (+${live.length - 8} more processes)`);
		}
		return { live, totalCpu, silentMs, summary: lines.join("\n") };
	} catch (err: unknown) {
		return {
			live: [],
			totalCpu: 0,
			silentMs,
			summary: `(health snapshot unavailable: ${(err as Error)?.message ?? err})`,
		};
	}
}

export function resolveAutoBgSilenceMs(): number {
	const raw = process.env.PI_BG_AUTO_SILENCE_S;
	if (raw === undefined || raw.trim() === "") return DEFAULT_AUTO_BG_SILENCE_S * 1000;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return 0;
	return Math.round(n * 1000);
}

/** PIDs a cancel must never signal: this process and its ancestors, and PID 0 and 1. */
export function protectedPids(table: Map<number, ProcRow>, self: number = process.pid): Set<number> {
	const keep = new Set<number>([0, 1]);
	for (let pid = self, hops = 0; pid > 1 && hops < 64 && !keep.has(pid); hops++) {
		keep.add(pid);
		pid = table.get(pid)?.ppid ?? 0;
	}
	return keep;
}

/**
 * The live processes of a job in `table`: `root` (the wrapper) and its descendants, every process seen in
 * the job before (`known`: PID to start time, so that a reused PID is not taken for it), and every process
 * in a group that one of those leads. Also returns the groups the job owns. Zombies are not live.
 */
export function jobTree(
	root: number,
	table: Map<number, ProcRow>,
	known: Map<number, string> = new Map(),
	keep: Set<number> = protectedPids(table),
): { live: ProcRow[]; groups: Set<number> } {
	const children = new Map<number, number[]>();
	for (const row of table.values()) {
		const list = children.get(row.ppid);
		if (list) list.push(row.pid);
		else children.set(row.ppid, [row.pid]);
	}
	const members = new Set<number>();
	const queue: number[] = [root];
	for (const [pid, started] of known) if (table.get(pid)?.started === started) queue.push(pid);
	while (queue.length > 0) {
		const pid = queue.pop()!;
		if (members.has(pid) || keep.has(pid) || !table.has(pid)) continue;
		members.add(pid);
		for (const child of children.get(pid) ?? []) queue.push(child);
	}
	// A group belongs to the job if a member leads it. The wrapper is spawned detached, so it leads one;
	// `timeout`, `setsid` and job-control shells make more.
	const groups = new Set<number>();
	for (const pid of members) {
		const pgid = table.get(pid)!.pgid;
		if (pgid > 1 && (pgid === pid || members.has(pgid) || known.has(pgid))) groups.add(pgid);
	}
	for (const pid of keep) groups.delete(table.get(pid)?.pgid ?? -1);
	// A process whose parent has gone is a child of PID 1, and only its group still ties it to the job.
	for (const row of table.values()) if (groups.has(row.pgid) && !keep.has(row.pid)) members.add(row.pid);
	const live = [...members].map((pid) => table.get(pid)!).filter((row) => !row.stat.startsWith("Z"));
	return { live, groups };
}

export interface TerminateResult {
	/** Distinct live processes found in the job, over all the looks taken. */
	found: number;
	/** How many of them were still there when SIGKILL was sent. */
	killed: number;
	/** What is still alive at the end. Empty means the tree is gone. */
	survivors: ProcRow[];
	/** Set when `root` is alive but is not a bg-jobs wrapper: the PID was reused, and nothing was signalled. */
	notOurs?: ProcRow;
	/**
	 * Set when the wrapper was not running at the first look. Processes it left behind are children of PID 1
	 * and cannot be traced from here, so "none found" then does not mean "none running".
	 */
	wrapperGone?: boolean;
}

const sleepMs = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * End the job whose wrapper is `root`: SIGTERM to its tree and groups, then SIGKILL to what is left after
 * `graceMs`, and a last look after at most `killWaitMs`. `isWrapper` guards against a reused PID.
 */
export async function terminateTree(
	root: number,
	opts: { graceMs?: number; killWaitMs?: number; pollMs?: number; isWrapper?: (row: ProcRow) => boolean } = {},
): Promise<TerminateResult> {
	const graceMs = opts.graceMs ?? 5000;
	const killWaitMs = opts.killWaitMs ?? 3000;
	const pollMs = opts.pollMs ?? 100;
	const isWrapper = opts.isWrapper ?? ((row: ProcRow) => row.args.includes("_pi_bg_finish"));
	const known = new Map<number, string>();
	const groups = new Set<number>();
	const first = processTable().get(root);
	if (first && !first.stat.startsWith("Z") && !isWrapper(first)) {
		return { found: 0, killed: 0, survivors: [], notOurs: first };
	}
	const look = (): ProcRow[] => {
		const table = processTable();
		const tree = jobTree(root, table, known, protectedPids(table));
		for (const row of tree.live) known.set(row.pid, row.started);
		for (const pgid of tree.groups) groups.add(pgid);
		return tree.live;
	};
	const signal = (rows: ProcRow[], name: "SIGTERM" | "SIGKILL") => {
		const liveGroups = new Set(rows.map((row) => row.pgid));
		for (const pgid of groups) {
			if (!liveGroups.has(pgid)) continue;
			try {
				process.kill(-pgid, name);
			} catch {
				// The group emptied between the look and the signal.
			}
		}
		for (const row of rows) {
			try {
				process.kill(row.pid, name);
			} catch {
				// Already gone.
			}
		}
	};
	const waitGone = async (ms: number, again: "SIGTERM" | "SIGKILL"): Promise<ProcRow[]> => {
		const deadline = Date.now() + ms;
		let seen = known.size;
		for (;;) {
			const live = look();
			if (live.length === 0 || Date.now() >= deadline) return live;
			// A process that appeared after the first signal gets it too.
			if (known.size > seen) {
				signal(live, again);
				seen = known.size;
			}
			await sleepMs(pollMs);
		}
	};
	const wrapperGone = !first || first.stat.startsWith("Z");
	let live = look();
	if (live.length === 0) return { found: 0, killed: 0, survivors: [], ...(wrapperGone ? { wrapperGone } : {}) };
	signal(live, "SIGTERM");
	live = await waitGone(graceMs, "SIGTERM");
	let killed = 0;
	if (live.length > 0) {
		killed = live.length;
		signal(live, "SIGKILL");
		live = await waitGone(killWaitMs, "SIGKILL");
	}
	return { found: known.size, killed, survivors: live, ...(wrapperGone ? { wrapperGone } : {}) };
}

function ensureDirs(): void {
	mkdirSync(LOG_DIR, { recursive: true });
	mkdirSync(MANIFEST_DIR, { recursive: true });
	mkdirSync(DONE_DIR, { recursive: true });
}

function writeJsonAtomic(path: string, data: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
	renameSync(tmp, path);
}

function loadAckState(): AckState {
	try {
		if (!existsSync(ACKED_PATH)) {
			return { ackedJobs: [], ackedBatches: [], cancelledJobs: [] };
		}
		const raw = JSON.parse(readFileSync(ACKED_PATH, "utf8")) as Partial<AckState>;
		return {
			ackedJobs: Array.isArray(raw.ackedJobs) ? raw.ackedJobs.map(String) : [],
			ackedBatches: Array.isArray(raw.ackedBatches) ? raw.ackedBatches.map(String) : [],
			cancelledJobs: Array.isArray(raw.cancelledJobs) ? raw.cancelledJobs.map(String) : [],
		};
	} catch {
		return { ackedJobs: [], ackedBatches: [], cancelledJobs: [] };
	}
}

function saveAckState(ack: AckState): void {
	// Keep bounded recent history (latest 2000 entries each) to prevent unbounded growth.
	const trimmed: AckState = {
		ackedJobs: [...new Set(ack.ackedJobs)].slice(-2000),
		ackedBatches: [...new Set(ack.ackedBatches)].slice(-2000),
		cancelledJobs: [...new Set(ack.cancelledJobs)].slice(-2000),
	};
	try {
		writeJsonAtomic(ACKED_PATH, trimmed);
	} catch {
		// Best effort.
	}
}

function isPidAlive(pid: number | null): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		const code = (err as { code?: string } | null)?.code;
		return code === "EPERM";
	}
}

function readDoneMarker(jobId: string): DoneMarker | null {
	const p = join(DONE_DIR, `${jobId}.json`);
	if (!existsSync(p)) return null;
	try {
		const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<DoneMarker>;
		if (typeof parsed.exitCode !== "number") return null;
		return {
			jobId: String(parsed.jobId ?? jobId),
			batchId: String(parsed.batchId ?? ""),
			exitCode: parsed.exitCode,
			finishedAt: typeof parsed.finishedAt === "number" && parsed.finishedAt > 0 ? parsed.finishedAt : Date.now(),
		};
	} catch {
		return null;
	}
}

function saveBatchManifest(batch: BatchRecord, jobMap: Map<string, JobRecord>): void {
	const persisted: PersistedBatch = {
		id: batch.id,
		notify: batch.notify,
		createdAt: batch.createdAt,
		jobs: batch.jobIds.map((id) => jobMap.get(id)!).filter(Boolean),
	};
	try {
		writeJsonAtomic(join(MANIFEST_DIR, `${batch.id}.json`), persisted);
	} catch {
		// Best effort.
	}
}

function formatDuration(ms: number): string {
	const s = Math.max(0, ms / 1000);
	if (s < 60) return `${s.toFixed(1)}s`;
	const m = Math.floor(s / 60);
	const rem = (s - m * 60).toFixed(0).padStart(2, "0");
	return `${m}m${rem}s`;
}

function readTail(path: string, maxBytes = TAIL_BYTES): string {
	if (!existsSync(path)) return "(no log file yet)";
	const st = statSync(path);
	if (st.size === 0) return "(empty)";
	const buf = readFileSync(path);
	if (buf.length <= maxBytes) return buf.toString("utf8");
	return `... [truncated ${buf.length - maxBytes} bytes; full log at ${path}]\n` + buf.subarray(buf.length - maxBytes).toString("utf8");
}

function detectPollingSleep(command: string): string | null {
	if (command.includes("bg-jobs: sleep-ok")) return null;
	const sleepMatches = [...command.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)([smhd]?)\b/g)];
	if (sleepMatches.length === 0) return null;

	const mult = (u: string) => (u === "m" ? 60 : u === "h" ? 3600 : u === "d" ? 86400 : 1);
	for (const m of sleepMatches) {
		const secs = Number(m[1]) * mult(m[2] ?? "");
		if (secs > MAX_BASH_SLEEP_SECONDS) {
			return `sleep ${m[1]}${m[2] ?? ""} (${secs}s > ${MAX_BASH_SLEEP_SECONDS}s)`;
		}
	}
	if (/\b(?:for|while|until)\b[\s\S]*\bsleep\b/.test(command)) {
		return "polling loop containing sleep";
	}
	return null;
}

export default function (pi: ExtensionAPI) {
	const jobs = new Map<string, JobRecord>();
	const batches = new Map<string, BatchRecord>();
	let seq = 0;
	let disposed = false;
	let activeCtx: ExtensionContext | null = null;
	let doneWatcher: FSWatcher | null = null;
	let watchDebounce: ReturnType<typeof setTimeout> | null = null;
	let orphanSweepTimer: ReturnType<typeof setInterval> | null = null;
	let catchupTimer: ReturnType<typeof setTimeout> | null = null;

	function nextId(prefix: string): string {
		seq += 1;
		return `${prefix}-${Date.now().toString(36)}-${seq}`;
	}

	function formatJobLine(j: JobRecord): string {
		const elapsed = formatDuration((j.finishedAt ?? Date.now()) - j.startedAt);
		const size = existsSync(j.logPath) ? `${statSync(j.logPath).size}B` : "0B";
		const exit = j.status === "running" ? `pid=${j.pid ?? "?"}` : j.signal ? `sig=${j.signal}` : `exit=${j.exitCode}`;
		return `- [${j.status}] ${j.name} (${j.id}, ${exit}, ${elapsed}, ${size}) -> ${j.logPath}`;
	}

	function notifyWake(summary: string, details: Record<string, unknown>): boolean {
		if (disposed) return false;
		try {
			pi.sendMessage(
				{
					customType: "bg-jobs",
					content: summary,
					display: true,
					details,
				},
				{
					triggerTurn: true,
					deliverAs: "steer",
				},
			);
			return true;
		} catch {
			// Session may already be shutting down — leave unacked so next startup catches it.
			return false;
		}
	}

	function reconcileFromDisk(): { aliveRunning: number; ack: AckState } {
		ensureDirs();
		const ack = loadAckState();
		const ackedJobs = new Set(ack.ackedJobs);
		const ackedBatches = new Set(ack.ackedBatches);
		const cancelledSet = new Set(ack.cancelledJobs);
		const now = Date.now();

		// Load persisted manifests (so restarted sessions see prior batches/jobs).
		try {
			for (const entry of readdirSync(MANIFEST_DIR)) {
				if (!entry.endsWith(".json")) continue;
				const full = join(MANIFEST_DIR, entry);
				try {
					const pb = JSON.parse(readFileSync(full, "utf8")) as Partial<PersistedBatch>;
					if (!pb.id || !Array.isArray(pb.jobs)) continue;
					const createdAt = typeof pb.createdAt === "number" ? pb.createdAt : now;
					if (now - createdAt > MANIFEST_RETENTION_MS && ackedBatches.has(pb.id)) {
						try {
							unlinkSync(full);
						} catch {
							// ignore
						}
						continue;
					}
					if (!batches.has(pb.id)) {
						batches.set(pb.id, {
							id: pb.id,
							notify: pb.notify === "each" ? "each" : "batch",
							jobIds: pb.jobs.map((j) => j.id),
							notifiedComplete: ackedBatches.has(pb.id),
							createdAt,
						});
					} else if (ackedBatches.has(pb.id)) {
						batches.get(pb.id)!.notifiedComplete = true;
					}
					for (const pj of pb.jobs) {
						if (!jobs.has(pj.id)) {
							jobs.set(pj.id, { ...pj });
						}
					}
				} catch {
					// Skip corrupt manifest file.
				}
			}
		} catch {
			// Manifest dir unreadable.
		}

		// Reconcile every non-terminal job against done markers, cancel list, and OS PIDs.
		let aliveRunning = 0;
		for (const j of jobs.values()) {
			if (cancelledSet.has(j.id)) {
				j.status = "cancelled";
				j.finishedAt ??= now;
				continue;
			}
			const marker = readDoneMarker(j.id);
			if (marker) {
				j.exitCode = marker.exitCode;
				j.finishedAt = marker.finishedAt;
				j.status = marker.exitCode === 0 ? "done" : "failed";
				continue;
			}
			if (j.status === "running") {
				if (isPidAlive(j.pid)) {
					aliveRunning += 1;
				} else {
					j.status = "failed";
					j.signal = j.signal ?? "EXITED_WITHOUT_MARKER";
					j.finishedAt = now;
				}
			}
		}

		// Mark any batch whose notify=each jobs are all settled & acked as complete.
		for (const b of batches.values()) {
			if (b.notify === "each" && b.jobIds.every((id) => ackedJobs.has(id))) {
				b.notifiedComplete = true;
			}
		}

		return { aliveRunning, ack };
	}

	function checkStalledJobs(): void {
		const now = Date.now();
		for (const j of jobs.values()) {
			if (j.status !== "running" || !j.stallAfterMs || j.stallAfterMs <= 0) continue;
			let size = j.lastLogSize ?? 0;
			let mtime = j.lastActivityAt ?? j.startedAt;
			if (existsSync(j.logPath)) {
				try {
					const st = statSync(j.logPath);
					if (st.size !== size) {
						size = st.size;
						mtime = Math.max(mtime, st.mtimeMs, now);
						j.lastLogSize = size;
						j.lastActivityAt = mtime;
						j.stallNotices = 0;
						j.lastStallNoticeAt = undefined;
						continue;
					}
				} catch {
					// ignore transient stat error
				}
			}
			const notices = j.stallNotices ?? 0;
			const nextThreshold = j.stallAfterMs * Math.pow(2, Math.min(notices, 6));
			const refTime = j.lastStallNoticeAt ?? j.lastActivityAt ?? j.startedAt;
			if (now - refTime < nextThreshold) continue;
			const health = inspectJobHealth(j.pid, j.logPath);
			const silent = formatDuration(now - (j.lastActivityAt ?? j.startedAt));
			const elapsed = formatDuration(now - j.startedAt);
			const summary = [
				`[bg-jobs: stall notice #${notices + 1} — STILL RUNNING, NOT killed] ${j.name} (${j.id})`,
				`- pid=${j.pid ?? "?"}, elapsed=${elapsed}, silent=${silent}, log=${j.logPath}`,
				`- health:\n${health.summary}`,
				`- tail:\n${readTail(j.logPath, 2048)}`,
				`Leave running to keep waiting (next check backs off to ${formatDuration(j.stallAfterMs * Math.pow(2, Math.min(notices + 1, 6)))}), or cancel with bg_cancel(jobId="${j.id}").`,
			].join("\n");
			if (notifyWake(summary, { kind: "stall-notice", jobId: j.id, batchId: j.batchId, notice: notices + 1 })) {
				j.stallNotices = notices + 1;
				j.lastStallNoticeAt = now;
			}
		}
	}

	function flushPendingNotifications(isCatchup: boolean): number {
		if (disposed) return 0;
		const { aliveRunning, ack } = reconcileFromDisk();
		const ackedJobs = new Set(ack.ackedJobs);
		const ackedBatches = new Set(ack.ackedBatches);
		let ackDirty = false;
		let delivered = 0;

		const catchupBlocks: string[] = [];
		const catchupBatchIds: string[] = [];
		const pendingCatchupJobIds: string[] = [];
		const pendingCatchupBatchIds: string[] = [];

		for (const batch of batches.values()) {
			const batchJobs = batch.jobIds.map((id) => jobs.get(id)!).filter(Boolean);
			if (batchJobs.length === 0) continue;

			if (batch.notify === "each") {
				for (const job of batchJobs) {
					if (job.status === "running" || ackedJobs.has(job.id)) continue;
					const remaining = batchJobs.filter((j) => j.status === "running").length;
					if (isCatchup) {
						catchupBlocks.push(`Job from batch ${batch.id} (${remaining} still running):\n${formatJobLine(job)}`);
						catchupBatchIds.push(batch.id);
						pendingCatchupJobIds.push(job.id);
						delivered += 1;
					} else {
						const msg = [
							`[bg-jobs] Job finished (${remaining} still running in batch ${batch.id}):`,
							formatJobLine(job),
							`Read ${job.logPath} or call bg_status({ batchId: "${batch.id}" }).`,
						].join("\n");
						if (notifyWake(msg, { batchId: batch.id, jobId: job.id, status: job.status, remaining })) {
							ackedJobs.add(job.id);
							ack.ackedJobs.push(job.id);
							ackDirty = true;
							delivered += 1;
						}
					}
				}
				continue;
			}

			// notify === "batch"
			if (batch.notifiedComplete || ackedBatches.has(batch.id)) {
				batch.notifiedComplete = true;
				continue;
			}
			if (batchJobs.some((j) => j.status === "running")) continue;

			const okCount = batchJobs.filter((j) => j.status === "done").length;
			const failCount = batchJobs.length - okCount;
			if (isCatchup) {
				catchupBlocks.push(
					[
						`Batch ${batch.id} complete (${okCount}/${batchJobs.length} succeeded, ${failCount} failed/cancelled):`,
						...batchJobs.map(formatJobLine),
					].join("\n"),
				);
				catchupBatchIds.push(batch.id);
				pendingCatchupBatchIds.push(batch.id);
				delivered += 1;
			} else {
				const lines = [
					`[bg-jobs] Batch ${batch.id} complete (${okCount}/${batchJobs.length} succeeded, ${failCount} failed/cancelled):`,
					...batchJobs.map(formatJobLine),
					`Inspect outputs with read() on the log paths above or bg_status({ batchId: "${batch.id}", includeTail: true }).`,
				];
				if (
					notifyWake(lines.join("\n"), {
						batchId: batch.id,
						total: batchJobs.length,
						succeeded: okCount,
						failed: failCount,
					})
				) {
					batch.notifiedComplete = true;
					ackedBatches.add(batch.id);
					ack.ackedBatches.push(batch.id);
					ackDirty = true;
					delivered += 1;
				}
			}
		}

		if (isCatchup && catchupBlocks.length > 0) {
			const header = `[bg-jobs] Catch-up: ${delivered} background completion${delivered === 1 ? "" : "s"} occurred while Pi was offline or restarting:`;
			const footer = aliveRunning > 0
				? `(${aliveRunning} other background job${aliveRunning === 1 ? "" : "s"} still running — you will wake automatically when they finish; event log: ${EVENTS_PATH})`
				: `(Full completion history logged at ${EVENTS_PATH})`;
			if (
				notifyWake([header, ...catchupBlocks, footer].join("\n\n"), {
					catchup: true,
					delivered,
					batchIds: [...new Set(catchupBatchIds)],
					aliveRunning,
				})
			) {
				for (const id of pendingCatchupJobIds) {
					ackedJobs.add(id);
					ack.ackedJobs.push(id);
				}
				for (const id of pendingCatchupBatchIds) {
					const b = batches.get(id);
					if (b) b.notifiedComplete = true;
					ackedBatches.add(id);
					ack.ackedBatches.push(id);
				}
				ackDirty = true;
			} else {
				delivered = 0;
			}
		}

		if (ackDirty) {
			saveAckState(ack);
		}

		// Manage orphan liveness & optional stall sweep: only run timer while detached running jobs exist.
		if (aliveRunning > 0 && !orphanSweepTimer && !disposed) {
			const hasFastStall = [...jobs.values()].some(
				(j) => j.status === "running" && j.stallAfterMs && j.stallAfterMs < ORPHAN_SWEEP_MS,
			);
			const intervalMs = hasFastStall ? 250 : ORPHAN_SWEEP_MS;
			orphanSweepTimer = setInterval(() => {
				if (disposed) return;
				checkStalledJobs();
				flushPendingNotifications(false);
			}, intervalMs);
			orphanSweepTimer.unref?.();
		} else if (aliveRunning === 0 && orphanSweepTimer) {
			clearInterval(orphanSweepTimer);
			orphanSweepTimer = null;
		}

		return delivered;
	}

	function startDoneWatcher(): void {
		if (doneWatcher || disposed) return;
		ensureDirs();
		try {
			doneWatcher = watch(DONE_DIR, (_evt, filename) => {
				if (filename && !String(filename).endsWith(".json")) return;
				if (watchDebounce) clearTimeout(watchDebounce);
				watchDebounce = setTimeout(() => {
					watchDebounce = null;
					if (!disposed) flushPendingNotifications(false);
				}, 80);
			});
			doneWatcher.on("error", () => {
				// Ignore transient watcher errors; orphanSweepTimer covers fallback.
			});
			doneWatcher.unref?.();
		} catch {
			// Fallback to child.on("exit") + orphanSweepTimer.
		}
	}

	function stopWatchers(): void {
		if (doneWatcher) {
			try {
				doneWatcher.close();
			} catch {
				// ignore
			}
			doneWatcher = null;
		}
		if (watchDebounce) {
			clearTimeout(watchDebounce);
			watchDebounce = null;
		}
		if (orphanSweepTimer) {
			clearInterval(orphanSweepTimer);
			orphanSweepTimer = null;
		}
		if (catchupTimer) {
			clearTimeout(catchupTimer);
			catchupTimer = null;
		}
	}

	function onJobFinished(job: JobRecord) {
		const batch = batches.get(job.batchId);
		if (batch) saveBatchManifest(batch, jobs);
		flushPendingNotifications(false);
	}

	// 1. Mechanically block sleep/polling loops in `bash` so successors naturally
	//    use `bg_spawn` instead of burning turns or blocking on `sleep`.
	pi.on("tool_call", async (event) => {
		if (!isToolCallEventType("bash", event)) return undefined;
		const command = event.input.command ?? "";
		const violation = detectPollingSleep(command);
		if (!violation) return undefined;
		return {
			block: true,
			reason:
				`bg-jobs blocked bash (${violation}): do not sleep or poll in bash. ` +
				`Launch parallel or long-running work with bg_spawn and either do other work or end your turn — ` +
				`bg-jobs will wake you automatically when the job/batch completes. ` +
				`(For a rare legitimate short wait, add "# bg-jobs: sleep-ok" in a shell comment.)`,
		};
	});

	// 1b. Non-destructive foreground bash executor: runs a bash command in foreground,
	//     streams live output, and if silent past `PI_BG_AUTO_SILENCE_S` (default 150s),
	//     promotes it live into a detached bg-jobs handle WITHOUT killing it, returning
	//     PID, jobId, elapsed/silent durations, tail, and a CPU%/process-tree health snapshot.
	async function executeBashAutoBg(
		_toolCallId: string,
		params: { command?: string; timeout?: number },
		signal?: AbortSignal,
		onUpdate?: (partial: { content: { type: "text"; text: string }[]; details?: unknown }) => void,
		ctx?: { cwd?: string },
		opts?: { silenceMs?: number; pollMs?: number },
	): Promise<{ content: { type: "text"; text: string }[]; details?: unknown; isError?: boolean }> {
		const command = String(params?.command ?? "");
		const cwd = ctx?.cwd ?? process.cwd();
		const stayFg = command.includes(STAY_FG_MARKER);
		const silenceMs = stayFg ? 0 : (opts?.silenceMs ?? resolveAutoBgSilenceMs());
		const pollMs = opts?.pollMs ?? 200;

		ensureDirs();
		const batchId = nextId("batch");
		const jobId = nextId("job");
		const logPath = join(LOG_DIR, `${batchId}_fg_bash.log`);
		const donePath = join(DONE_DIR, `${jobId}.json`);
		const startedAt = Date.now();
		let lastOutputAt = startedAt;
		let lastSize = 0;

		const fd = openSync(logPath, "w");
		const child = spawn("bash", ["-c", WRAPPER_SCRIPT], {
			cwd,
			env: {
				...process.env,
				PI_BG_CMD: command,
				PI_BG_JOB_ID: jobId,
				PI_BG_BATCH_ID: batchId,
				PI_BG_DONE_DIR: DONE_DIR,
				PI_BG_EVENTS_FILE: EVENTS_PATH,
			},
			stdio: ["ignore", fd, fd],
			detached: true,
		});
		closeSync(fd);

		return await new Promise((resolveDone) => {
			let settled = false;
			let promoted = false;
			let exitCode: number | null = null;
			let exitSignal: string | null = null;
			let timer: ReturnType<typeof setInterval> | null = null;

			const cleanupTimers = () => {
				if (timer) {
					clearInterval(timer);
					timer = null;
				}
				signal?.removeEventListener("abort", onAbort);
			};

			const cleanupTempFiles = () => {
				for (const p of [logPath, donePath]) {
					try {
						if (existsSync(p)) unlinkSync(p);
					} catch {
						// ignore
					}
				}
			};

			const finishFg = (code: number | null, sig: string | null) => {
				if (settled || promoted) return;
				settled = true;
				cleanupTimers();
				const fullText = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
				cleanupTempFiles();
				const ok = code === 0 && !sig;
				const text = ok
					? fullText || "(no output)"
					: `${fullText}${fullText && !fullText.endsWith("\n") ? "\n" : ""}\nCommand exited with ${sig ? `signal ${sig}` : `code ${code ?? 1}`}`;
				resolveDone({
					content: [{ type: "text", text }],
					details: { exitCode: code, signal: sig, autoBackgrounded: false },
					isError: !ok,
				});
			};

			const promoteToBg = () => {
				if (settled || promoted) return;
				promoted = true;
				settled = true;
				cleanupTimers();

				startDoneWatcher();
				const batch: BatchRecord = {
					id: batchId,
					notify: "batch",
					jobIds: [jobId],
					notifiedComplete: false,
					createdAt: startedAt,
				};
				const firstLine = command.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "bash";
				const name = `fg-auto:${firstLine.slice(0, 36)}`;
				const record: JobRecord = {
					id: jobId,
					batchId,
					name,
					command,
					cwd,
					logPath,
					pid: child.pid ?? null,
					status: "running",
					exitCode: null,
					signal: null,
					startedAt,
					finishedAt: null,
					killOnShutdown: false,
					lastLogSize: lastSize,
					lastActivityAt: lastOutputAt,
				};
				batches.set(batchId, batch);
				jobs.set(jobId, record);
				saveBatchManifest(batch, jobs);
				child.unref();

				const now = Date.now();
				const health = inspectJobHealth(record.pid, logPath);
				const tail = readTail(logPath, TAIL_BYTES);
				const text = [
					`[bg-jobs: auto-backgrounded after ${formatDuration(now - lastOutputAt)} of silence — process STILL RUNNING, NOT killed]`,
					`- jobId: ${jobId} | batchId: ${batchId} | pid: ${record.pid ?? "?"}`,
					`- elapsed: ${formatDuration(now - startedAt)} | silent: ${formatDuration(now - lastOutputAt)} | log: ${logPath}`,
					`- health:\n${health.summary}`,
					`- tail:\n${tail}`,
					`Next step:`,
					`- If healthy & working (e.g. active CPU / compiler / remote wait), proceed with independent work or end your turn — bg-jobs will wake you automatically when ${jobId} finishes.`,
					`- If stuck or deadlocked (e.g. 0% CPU on a fast test), inspect or terminate the whole process tree cleanly with bg_cancel(jobId="${jobId}").`,
				].join("\n");

				flushPendingNotifications(false);

				resolveDone({
					content: [{ type: "text", text }],
					details: {
						autoBackgrounded: true,
						jobId,
						batchId,
						pid: record.pid,
						logPath,
						totalCpu: health.totalCpu,
						liveProcesses: health.live.length,
					},
					isError: false,
				});
			};

			const onAbort = () => {
				if (settled || promoted) return;
				settled = true;
				cleanupTimers();
				const pid = child.pid ?? null;
				void (async () => {
					if (pid) {
						try {
							await terminateTree(pid, { graceMs: 1500, killWaitMs: 500 });
						} catch {
							// ignore
						}
					}
					const partial = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
					cleanupTempFiles();
					resolveDone({
						content: [{ type: "text", text: `${partial}${partial ? "\n" : ""}Command aborted.` }],
						details: { aborted: true },
						isError: true,
					});
				})();
			};

			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });

			child.on("error", () => {
				if (promoted) {
					const rec = jobs.get(jobId);
					if (rec && rec.status === "running") {
						rec.status = "failed";
						rec.exitCode = -1;
						rec.finishedAt = Date.now();
						onJobFinished(rec);
					}
					return;
				}
				finishFg(-1, null);
			});

			child.on("exit", (code, sig) => {
				exitCode = code;
				exitSignal = sig;
				if (promoted) {
					const rec = jobs.get(jobId);
					if (rec && rec.status === "running") {
						rec.exitCode = code;
						rec.signal = sig;
						rec.status = code === 0 ? "done" : "failed";
						rec.finishedAt = Date.now();
						onJobFinished(rec);
					}
					return;
				}
				finishFg(code, sig);
			});

			timer = setInterval(() => {
				if (settled) return;
				try {
					if (existsSync(logPath)) {
						const st = statSync(logPath);
						if (st.size !== lastSize) {
							lastSize = st.size;
							lastOutputAt = Date.now();
							if (onUpdate) {
								onUpdate({ content: [{ type: "text", text: readTail(logPath, TAIL_BYTES) }] });
							}
						}
					}
				} catch {
					// ignore transient stat error
				}
				if (silenceMs > 0 && Date.now() - lastOutputAt >= silenceMs && exitCode === null && exitSignal === null) {
					promoteToBg();
				}
			}, pollMs);
			timer.unref?.();
		});
	}

	// Expose executor on globalThis so tool-order.ts delegates `bash` cleanly after its DAG barrier.
	(globalThis as Record<symbol, unknown>)[BG_JOBS_BASH_EXECUTOR_SYMBOL] = executeBashAutoBg;

	// 2. First-class parallel event-driven launcher.
	pi.registerTool({
		name: "bg_spawn",
		label: "Background Spawn",
		description:
			"Launch one or more shell commands in parallel as detached background jobs and return immediately. " +
			"Automatically wakes the agent with a notification message when the batch (or each job) completes — no sleeping or polling needed.",
		promptSnippet: "Launch parallel background jobs and wake automatically on completion (no polling)",
		promptGuidelines: [
			"Use bg_spawn (instead of bash backgrounding or sleep/poll loops) whenever launching parallel commands, sub-agent reviews, long builds, or benchmarks; then either do independent work or end your turn and wait for the automatic bg-jobs wake notification.",
		],
		parameters: Type.Object({
			jobs: Type.Array(
				Type.Object({
					name: Type.String({ description: "Short human-readable label for this job" }),
					command: Type.String({ description: "Shell command to execute via bash -c" }),
					cwd: Type.Optional(Type.String({ description: "Working directory (defaults to session cwd)" })),
					logPath: Type.Optional(
						Type.String({ description: "Optional explicit path to redirect combined stdout/stderr" }),
					),
					stallAfterSeconds: Type.Optional(
						Type.Number({
							description:
								"Optional non-destructive stall wake threshold in seconds (default off). If the job's log stays silent this long, sends a wake notice with CPU%/process-tree health snapshot without killing the job, backing off 2x each time.",
						}),
					),
				}),
				{ minItems: 1, description: "One or more commands to run concurrently" },
			),
			notify: Type.Optional(
				StringEnum(["batch", "each"] as const, {
					description:
						'When to wake the agent: "batch" (default, one wake when all jobs finish) or "each" (wake on every job exit)',
				}),
			),
			killOnShutdown: Type.Optional(
				Type.Boolean({
					description:
						"If true, SIGTERM this batch when Pi exits. Defaults to false so detached jobs survive Pi restarts and are caught automatically on reconnect.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const batchId = nextId("batch");
			const notify = params.notify ?? "batch";
			const killOnShutdown = params.killOnShutdown ?? false;
			ensureDirs();
			startDoneWatcher();

			const batch: BatchRecord = {
				id: batchId,
				notify,
				jobIds: [],
				notifiedComplete: false,
				createdAt: Date.now(),
			};
			batches.set(batchId, batch);

			const started: JobRecord[] = [];
			for (const spec of params.jobs) {
				const jobId = nextId("job");
				const safeName = spec.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48) || "job";
				const logPath = spec.logPath
					? resolve(ctx.cwd, spec.logPath)
					: join(LOG_DIR, `${batchId}_${safeName}.log`);
				mkdirSync(dirname(logPath), { recursive: true });
				const cwd = spec.cwd ? resolve(ctx.cwd, spec.cwd) : ctx.cwd;

				const fd = openSync(logPath, "w");
				const child = spawn("bash", ["-c", WRAPPER_SCRIPT], {
					cwd,
					env: {
						...process.env,
						PI_BG_CMD: spec.command,
						PI_BG_JOB_ID: jobId,
						PI_BG_BATCH_ID: batchId,
						PI_BG_DONE_DIR: DONE_DIR,
						PI_BG_EVENTS_FILE: EVENTS_PATH,
					},
					stdio: ["ignore", fd, fd],
					detached: true,
				});
				closeSync(fd);

				const record: JobRecord = {
					id: jobId,
					batchId,
					name: spec.name,
					command: spec.command,
					cwd,
					logPath,
					pid: child.pid ?? null,
					status: "running",
					exitCode: null,
					signal: null,
					startedAt: Date.now(),
					finishedAt: null,
					killOnShutdown,
					stallAfterMs:
						typeof spec.stallAfterSeconds === "number" && spec.stallAfterSeconds > 0
							? Math.round(spec.stallAfterSeconds * 1000)
							: undefined,
					stallNotices: 0,
					lastLogSize: 0,
					lastActivityAt: Date.now(),
				};
				jobs.set(jobId, record);
				batch.jobIds.push(jobId);
				started.push(record);

				child.on("error", () => {
					if (record.status === "running") {
						record.status = "failed";
						record.exitCode = -1;
						record.finishedAt = Date.now();
						onJobFinished(record);
					}
				});

				child.on("exit", (code, sig) => {
					if (record.status === "running") {
						record.exitCode = code;
						record.signal = sig;
						record.status = code === 0 ? "done" : "failed";
						record.finishedAt = Date.now();
						onJobFinished(record);
					}
				});

				child.unref();
			}

			saveBatchManifest(batch, jobs);
			flushPendingNotifications(false);

			const summary = [
				`Started batch ${batchId} (${started.length} job${started.length === 1 ? "" : "s"}, notify=${notify}, restart-safe=${!killOnShutdown}):`,
				...started.map(formatJobLine),
				`Do not poll with sleep. Proceed with independent work or end your turn — you will wake automatically on completion (even across Pi restarts via ${EVENTS_PATH}).`,
			].join("\n");

			return {
				content: [{ type: "text", text: summary }],
				details: { batchId, notify, jobIds: batch.jobIds },
			};
		},
	});

	// 3. On-demand status and log-tail inspector (always reconciles persisted state first).
	pi.registerTool({
		name: "bg_status",
		label: "Background Status",
		description: "Check status, exit codes, elapsed time, and optional log tails for bg_spawn jobs (including jobs persisted across Pi restarts).",
		promptSnippet: "Inspect status and log tails of background jobs launched with bg_spawn",
		parameters: Type.Object({
			batchId: Type.Optional(Type.String({ description: "Filter to a specific batchId" })),
			jobId: Type.Optional(Type.String({ description: "Filter to a specific jobId" })),
			includeTail: Type.Optional(Type.Boolean({ description: "Include last 4 KB of each job log (default false)" })),
			includeHealth: Type.Optional(
				Type.Boolean({ description: "Include live process-tree CPU%/state snapshot for running jobs (default true)" }),
			),
		}),
		async execute(_toolCallId, params) {
			reconcileFromDisk();
			let list: JobRecord[] = [];
			if (params.jobId) {
				const j = jobs.get(params.jobId);
				if (j) list = [j];
			} else if (params.batchId) {
				const b = batches.get(params.batchId);
				if (b) list = b.jobIds.map((id) => jobs.get(id)!).filter(Boolean);
			} else {
				list = [...jobs.values()];
			}

			if (list.length === 0) {
				return { content: [{ type: "text", text: "No matching background jobs." }], details: { count: 0 } };
			}

			const includeHealth = params.includeHealth !== false;
			const parts: string[] = [];
			for (const j of list) {
				parts.push(formatJobLine(j));
				if (includeHealth && j.status === "running") {
					const health = inspectJobHealth(j.pid, j.logPath);
					parts.push(`  health:\n${health.summary}`);
				}
				if (params.includeTail) {
					parts.push("```text\n" + readTail(j.logPath) + "\n```");
				}
			}
			return {
				content: [{ type: "text", text: parts.join("\n") }],
				details: { count: list.length },
			};
		},
	});

	// 4. Cancellation of the whole process tree, checked (works across restarts via persisted PIDs).
	pi.registerTool({
		name: "bg_cancel",
		label: "Background Cancel",
		description:
			"Cancel a running background job or entire batch: SIGTERM to the job's whole process tree (including processes that left its process group, as under GNU `timeout`), SIGKILL to what is left after a few seconds, then a check of the process table. The result says how many processes ended and lists any survivor by PID.",
		promptSnippet: "Cancel a running bg_spawn job or batch",
		parameters: Type.Object({
			batchId: Type.Optional(Type.String({ description: "Cancel all running jobs in this batch" })),
			jobId: Type.Optional(Type.String({ description: "Cancel one specific job" })),
		}),
		async execute(_toolCallId, params) {
			reconcileFromDisk();
			const targets: JobRecord[] = [];
			if (params.jobId) {
				const j = jobs.get(params.jobId);
				if (j) targets.push(j);
			} else if (params.batchId) {
				const b = batches.get(params.batchId);
				if (b) targets.push(...b.jobIds.map((id) => jobs.get(id)!).filter(Boolean));
			}
			const cancelled: string[] = [];
			const lines: string[] = [];
			const survivors: { job: string; pid: number; args: string }[] = [];
			for (const j of targets) {
				if (j.status !== "running" || !j.pid) continue;
				const label = `${j.name} (${j.id})`;
				// Record the cancel first: the wrapper's exit arrives while the tree is being ended, and must be
				// reported as a cancellation, not as a failure with exit 143. Taken back below if the job survives.
				// The acknowledgement file is read afresh each time, since other handlers write it meanwhile.
				const markCancelled = (on: boolean) => {
					const fresh = loadAckState();
					fresh.cancelledJobs = fresh.cancelledJobs.filter((id) => id !== j.id);
					if (on) fresh.cancelledJobs.push(j.id);
					saveAckState(fresh);
					j.status = on ? "cancelled" : "running";
					j.finishedAt = on ? Date.now() : null;
				};
				markCancelled(true);
				let result: TerminateResult;
				try {
					result = await terminateTree(j.pid);
				} catch (err: unknown) {
					markCancelled(false);
					lines.push(`NOT CANCELLED ${label}: ${(err as Error)?.message ?? err}`);
					survivors.push({ job: j.id, pid: j.pid, args: "(process table unreadable)" });
					continue;
				}
				if (result.notOurs) {
					// The wrapper is gone and its PID belongs to something else now. Nothing was signalled.
					lines.push(
						`${label}: wrapper pid ${j.pid} has exited and the PID is now another process ` +
							`(${result.notOurs.args.slice(0, 80)}); nothing signalled. If the job's own processes are ` +
							`still running they are no longer its children: find them with ps and stop them by PID.`,
					);
				} else if (result.survivors.length > 0) {
					for (const row of result.survivors) survivors.push({ job: j.id, pid: row.pid, args: row.args });
					lines.push(
						`NOT STOPPED ${label}: ${result.survivors.length} of ${result.found} process(es) survived SIGTERM and SIGKILL: ` +
							result.survivors.map((row) => `pid ${row.pid} (${row.args.slice(0, 80)})`).join("; "),
					);
					markCancelled(false);
					continue;
				} else if (result.wrapperGone && result.found === 0) {
					lines.push(
						`${label}: its wrapper (pid ${j.pid}) was already gone and no process of the job was found. ` +
							`Processes it left behind, if any, are children of PID 1 and cannot be traced from here: ` +
							`look for the command with ps and stop them by PID.`,
					);
				} else {
					lines.push(
						`Cancelled ${label}: ${result.found} process(es) ended` +
							(result.killed > 0 ? `, ${result.killed} of them only on SIGKILL` : "") +
							"; none left in the process table.",
					);
				}
				cancelled.push(label);
			}
			return {
				content: [{ type: "text", text: lines.length ? lines.join("\n") : "No running matching jobs to cancel." }],
				details: { cancelled, survivors },
				isError: survivors.length > 0,
			};
		},
	});

	// Interactive `/bg [status|events|catchup]` slash command for the user.
	pi.registerCommand("bg", {
		description: "Show running/recent bg_spawn jobs, event log, or run catch-up (/bg [status|events|catchup])",
		handler: async (args, ctx) => {
			const sub = (args ?? "").trim().toLowerCase() || "status";
			if (sub === "events") {
				const tail = readTail(EVENTS_PATH, 2000);
				ctx.ui.notify(`bg-jobs events (${EVENTS_PATH}):\n${tail}`, "info");
				return;
			}
			if (sub === "catchup") {
				const delivered = flushPendingNotifications(true);
				ctx.ui.notify(`bg-jobs catch-up: delivered ${delivered} pending completion(s)`, "info");
				return;
			}
			const { aliveRunning } = reconcileFromDisk();
			if (jobs.size === 0) {
				ctx.ui.notify("bg-jobs: no jobs in manifest history", "info");
				return;
			}
			ctx.ui.notify(`bg-jobs: ${aliveRunning} running / ${jobs.size} tracked (events: ${EVENTS_PATH})`, "info");
		},
	});

	// Startup catcher: reconcile persisted manifests, replay any missed completions,
	// and watch done/ for detached jobs still running from before a restart.
	pi.on("session_start", async (_event, ctx) => {
		disposed = false;
		activeCtx = ctx;
		ensureDirs();
		startDoneWatcher();
		const { aliveRunning } = reconcileFromDisk();
		if (ctx.hasUI) {
			if (aliveRunning > 0) {
				ctx.ui.notify(
					`bg-jobs: reattached to ${aliveRunning} running background job${aliveRunning === 1 ? "" : "s"} from prior session`,
					"info",
				);
			}
			// Slight tick so TUI finishes mounting before any catch-up steer message renders.
			catchupTimer = setTimeout(() => {
				catchupTimer = null;
				if (!disposed && activeCtx?.hasUI) {
					flushPendingNotifications(true);
				}
			}, 300);
			catchupTimer.unref?.();
		}
	});

	// On shutdown: detach watchers cleanly; only SIGTERM jobs explicitly marked killOnShutdown.
	pi.on("session_shutdown", async () => {
		disposed = true;
		stopWatchers();
		activeCtx = null;
		if ((globalThis as Record<symbol, unknown>)[BG_JOBS_BASH_EXECUTOR_SYMBOL] === executeBashAutoBg) {
			delete (globalThis as Record<symbol, unknown>)[BG_JOBS_BASH_EXECUTOR_SYMBOL];
		}
		for (const j of jobs.values()) {
			if (j.killOnShutdown && j.status === "running" && j.pid) {
				try {
					// The whole tree, not the wrapper's group alone; a short grace, since Pi is exiting.
					await terminateTree(j.pid, { graceMs: 1500, killWaitMs: 500 });
				} catch {
					// ignore
				}
			}
		}
	});
}
