#!/bin/sh
# Compacts a pi session by itself once its context passes a token or byte size,
# after giving the agent a turn to write its notes, and then tells the agent to
# go on. No one has to be at the keyboard.
#   1. At the end of a turn, either the context passes two thirds of the model's
#      context window (PI_AUTOCOMPACT_FRACTION sets another share,
#      PI_AUTOCOMPACT_TOKENS a fixed count) or the outgoing JSON request payload
#      passes PI_AUTOCOMPACT_BYTES (default 6,000,000 bytes; 0 disables).
#   2. The agent is told: stop, write your notes to files, answer NOTES WRITTEN.
#   3. When that run has ended, pi compacts (the summary is told to keep the notes' paths).
#      If that run ended in a transient error or was stopped, the request stands and pi
#      compacts after the next run that ends normally; past the model's whole window or on
#      a provider payload-too-large error (HTTP 413 / 8 MB limit) it compacts at once.
#   4. The agent is told: read your notes and continue.
# What a compaction could not make small enough, another one cannot either: past a limit right
# after a compaction, it says so once and waits until a turn has been within both limits; a
# request too large for the provider right after a compaction is reported and left to the user.
# Run once per machine and user, then restart pi:   sh pi-autocompact-setup.sh
set -eu
DIR=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
mkdir -p "$DIR/extensions"
cat > "$DIR/extensions/autocompact.ts" <<'EOF'
// Compaction by itself, with a turn for the agent's notes first (pi-autocompact-setup.sh).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The token limit: a share of the current model's context window (two thirds,
// or PI_AUTOCOMPACT_FRACTION), read at each turn's end, so a change of
// model changes it; or a fixed count of tokens, PI_AUTOCOMPACT_TOKENS.
const FRACTION = Number(process.env.PI_AUTOCOMPACT_FRACTION ?? 2 / 3);
const FIXED = process.env.PI_AUTOCOMPACT_TOKENS ? Number(process.env.PI_AUTOCOMPACT_TOKENS) : null;
export const limitOf = (contextWindow: number) => FIXED ?? Math.floor(contextWindow * FRACTION);

// The outgoing JSON request byte limit (default 6,000,000 bytes, leaving headroom
// under 8 MiB upstream HTTP body limits; 0 disables the proactive byte trigger).
export const DEFAULT_MAX_BYTES = 6_000_000;
export const byteLimitOf = (env: NodeJS.ProcessEnv = process.env): number => {
	const raw = env.PI_AUTOCOMPACT_BYTES;
	if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_BYTES;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_BYTES;
};

const PAYLOAD_TOO_LARGE_RE =
	/\b413\b|payload[_\s-]*too[_\s-]*large|request entity too large|content too large|body exceeded|total text input size exceeds|exceeds\s+\d+\s*mb/i;

export const isPayloadTooLarge = (status: number | undefined, errorMessage: string | undefined): boolean =>
	status === 413 || (typeof errorMessage === "string" && PAYLOAD_TOO_LARGE_RE.test(errorMessage));

const NOTES = (tokens: number, limit: number) =>
	`[autocompact] This session's context is at ${tokens.toLocaleString()} tokens, past the limit of ${limit.toLocaleString()}. It will be compacted as soon as this run ends, and you will then see only a summary. Stop what you are doing at the next safe point and, before anything else, write down in files (your state or notes file, commit messages) everything a successor needs: what is running and where its results land, what is half done and the next step for each, numbers measured but not yet recorded, decisions made and why, and mistakes to avoid. Start no new work. When the notes are written, answer with the notes' paths and the words NOTES WRITTEN, and end your turn.`;

const NOTES_BYTES = (bytes: number, limit: number) =>
	`[autocompact] This session's outgoing request payload is at ${bytes.toLocaleString()} bytes, past the limit of ${limit.toLocaleString()} bytes. It will be compacted as soon as this run ends, and you will then see only a summary. Stop what you are doing at the next safe point and, before anything else, write down in files (your state or notes file, commit messages) everything a successor needs: what is running and where its results land, what is half done and the next step for each, numbers measured but not yet recorded, decisions made and why, and mistakes to avoid. Start no new work. When the notes are written, answer with the notes' paths and the words NOTES WRITTEN, and end your turn.`;

const KEEP =
	"Keep verbatim: the paths of the notes files the agent wrote just before this compaction, every job or process still running and where its result lands, each unfinished task with its next step, the user's standing instructions, and commit hashes and branch names in use. Prefer what the notes files say over the conversation where they differ. Keep the summary short: it is read again at every turn. Do not retell history, finished work or evidence that a notes file holds: name the file and its section instead, and give finished work one line with its result.";

const RESUME =
	"[autocompact] The session was compacted. Read the notes files you wrote just before it (their paths are in the summary), check what was running, and continue the work from where it stood. Do not wait for the user.";

// When the turn for notes failed and no later turn can succeed (past the model's
// whole window or past the provider's request byte limit), compaction goes ahead
// without the notes.
const KEEP_NO_NOTES =
	" The agent could not be asked for its notes before this compaction: keep the work in progress in detail.";

const RESUME_NO_NOTES = (tokens: number, window: number) =>
	`[autocompact] The session was compacted without a turn for notes: the request for them could not be answered, because the context (${tokens.toLocaleString()} tokens) was past what the model takes (${window.toLocaleString()}). If that request still stands above, it is void: this was the compaction it announced. Read the newest notes files (their paths are in the summary), check what was running, write down what the notes lack, and continue the work from where it stood. Do not wait for the user.`;

const RESUME_TOO_LARGE = (bytes: number, status: number | undefined) => {
	const detail =
		bytes > 0
			? `the outgoing request payload (${bytes.toLocaleString()} bytes${status ? `, HTTP ${status}` : ""})`
			: `the outgoing request payload${status ? ` (HTTP ${status})` : ""}`;
	return `[autocompact] The session was compacted without a turn for notes: ${detail} exceeded the provider's request size limit. If a request for notes stands above, it is void: this was the compaction it announced. Read the newest notes files (their paths are in the summary), check what was running, write down what the notes lack, and continue the work from where it stood. Do not wait for the user.`;
};

type Turn = { outcome?: string; message?: { stopReason?: string; errorMessage?: string } };
// How a turn ended: "completed", "error" or "aborted". (A Pi without `outcome` says it in the reply.)
export const outcomeOf = (event: Turn): string =>
	event.outcome ??
	(event.message?.stopReason === "error" || event.message?.stopReason === "aborted" ? event.message.stopReason : "completed");

export default function (pi: ExtensionAPI) {
	let state: "idle" | "asked" | "compacting" = "idle";
	let lastTurn: string | undefined; // how the latest turn since the request ended
	let lastRequestBytes = 0;
	let lastStatus: number | undefined;
	let lastTooLarge = false;
	let notesSent = false;
	// The best turn since the latest compaction. Another compaction can only help once there is
	// something new to remove: at a limit of ours, after a turn within both limits ("within");
	// at the provider's limit, after any turn that was answered ("answered").
	let since: "nothing" | "answered" | "within" = "within";

	const compacted = () => {
		since = "nothing";
		lastRequestBytes = 0;
		lastStatus = undefined;
		lastTooLarge = false;
		notesSent = false;
	};

	const send = (ctx: { isIdle(): boolean }, text: string) => {
		if (ctx.isIdle()) pi.sendUserMessage(text);
		else pi.sendUserMessage(text, { deliverAs: "steer" });
	};

	pi.on("before_provider_request", (event) => {
		lastStatus = undefined;
		try {
			const payload = (event as { payload?: unknown }).payload;
			if (payload !== undefined) {
				lastRequestBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
			}
		} catch {
			// Ignore non-serializable payloads.
		}
		return undefined;
	});

	pi.on("after_provider_response", (event) => {
		lastStatus = (event as { status?: number }).status;
	});

	pi.on("turn_end", (event, ctx) => {
		const turn = event as Turn;
		const outcome = outcomeOf(turn);
		const tooLarge = outcome === "error" && isPayloadTooLarge(lastStatus, turn.message?.errorMessage);
		if (state === "asked") {
			lastTurn = outcome;
			lastTooLarge = tooLarge;
			return;
		}
		if (state !== "idle") return;
		if (tooLarge) {
			if (since === "nothing") {
				if (ctx.hasUI) {
					ctx.ui.notify(
						`autocompact: the request (${lastRequestBytes.toLocaleString()} bytes) is too large for the provider right after a compaction; compacting again would not help, so it waits for you`,
						"error",
					);
				}
				return;
			}
			state = "asked";
			lastTurn = "error";
			lastTooLarge = true;
			notesSent = false;
			if (ctx.hasUI) ctx.ui.notify("autocompact: request exceeded provider payload limit; compacting when run settles", "warning");
			return;
		}
		const usage = ctx.getContextUsage();
		const tokens = usage?.tokens ?? 0;
		const limit = usage ? limitOf(usage.contextWindow) : 0;
		const maxBytes = byteLimitOf();
		const answered = outcome === "completed";
		const past =
			usage && tokens > limit
				? { size: `${tokens.toLocaleString()} tokens`, request: NOTES(tokens, limit) }
				: answered && maxBytes > 0 && lastRequestBytes > maxBytes
					? { size: `${lastRequestBytes.toLocaleString()} request bytes`, request: NOTES_BYTES(lastRequestBytes, maxBytes) }
					: undefined;
		if (!past) {
			if (answered) since = "within";
			return;
		}
		if (since !== "within") {
			if (since === "nothing" && answered) {
				since = "answered";
				if (ctx.hasUI) ctx.ui.notify(`autocompact: still at ${past.size} after a compaction; not compacting again until a turn is within the limits`, "warning");
			}
			return;
		}
		state = "asked";
		lastTurn = undefined;
		lastTooLarge = false;
		notesSent = true;
		if (ctx.hasUI) ctx.ui.notify(`autocompact: ${past.size}; asking the agent for its notes`, "info");
		send(ctx, past.request);
	});

	// A compaction from elsewhere (/compact, Pi's own) answers the request.
	pi.on("session_compact", () => {
		if (state === "asked") state = "idle";
		compacted();
	});

	pi.on("agent_settled", (event, ctx) => {
		// Only once the agent has had a turn with the request (or failed on payload size).
		if (state !== "asked" || lastTurn === undefined) return;
		let keep = KEEP;
		let resume = RESUME;
		if (lastTurn !== "completed" || (event as { aborted?: boolean }).aborted) {
			// The run ended in an error or was stopped: there are no notes yet.
			// Compact at once only when no later turn can succeed (past the token
			// window or rejected as payload-too-large).
			const aborted = Boolean((event as { aborted?: boolean }).aborted);
			if (aborted || lastTurn !== "error") {
				if (!notesSent) {
					state = "idle";
					lastTooLarge = false;
					return;
				}
				if (ctx.hasUI) ctx.ui.notify("autocompact: the turn for notes did not finish; the request stands", "info");
				return;
			}
			if (lastTooLarge) {
				keep = KEEP + KEEP_NO_NOTES;
				resume = RESUME_TOO_LARGE(lastRequestBytes, lastStatus);
			} else {
				const usage = ctx.getContextUsage();
				const tokens = usage?.tokens ?? null;
				if (!usage || tokens === null || tokens <= usage.contextWindow) {
					if (ctx.hasUI) ctx.ui.notify("autocompact: the turn for notes did not finish; the request stands", "info");
					return;
				}
				keep = KEEP + KEEP_NO_NOTES;
				resume = RESUME_NO_NOTES(tokens, usage.contextWindow);
			}
		}
		state = "compacting";
		if (ctx.hasUI) ctx.ui.notify("autocompact: compacting", "info");
		ctx.compact({
			customInstructions: keep,
			onComplete: () => {
				state = "idle";
				compacted();
				send(ctx, resume);
			},
			onError: (error) => {
				state = "idle";
				lastTooLarge = false;
				notesSent = false;
				if (ctx.hasUI) ctx.ui.notify(`autocompact: compaction failed: ${error.message}`, "error");
			},
		});
	});
}
EOF
echo "pi-autocompact: installed in $DIR/extensions/autocompact.ts (limits: two thirds of context window and 6,000,000 request bytes; PI_AUTOCOMPACT_FRACTION, PI_AUTOCOMPACT_TOKENS, or PI_AUTOCOMPACT_BYTES change them). Restart pi."
