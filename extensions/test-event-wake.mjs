import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
	assignedEvents,
	expandHome,
	needsMe,
	newItems,
	newThreadReason,
	parseConfig,
	pullLook,
	threadEvents,
} from "./event-wake.ts";

const ID = { me: "alice", myName: "Alice", ignoreAuthors: new Set(["alice", "github-actions[bot]"]) };

test("parseConfig expands tilde paths and applies env overrides", () => {
	const cfg = parseConfig(
		{
			me: "bob",
			myName: "Bob",
			repos: ["org/a", "org/b"],
			tokenPaths: ["~/.config/bob/token"],
			donePath: "~/inbox/DONE.txt",
			intervalMs: 45_000,
		},
		{ PI_EVENT_WAKE_ME: "alice", PI_EVENT_WAKE_NAME: "Alice", PI_EVENT_WAKE_REPOS: "org/x, org/y" },
		"/home/tester",
	);
	assert.equal(cfg.me, "alice");
	assert.equal(cfg.myName, "Alice");
	assert.deepEqual(cfg.repos, ["org/x", "org/y"]);
	assert.deepEqual(cfg.tokenPaths, ["/home/tester/.config/bob/token"]);
	assert.equal(cfg.donePath, "/home/tester/inbox/DONE.txt");
	assert.equal(cfg.intervalMs, 45_000);
	assert.ok(cfg.ignoreAuthors.includes("alice"));
	assert.equal(expandHome("~", "/h"), "/h");
});

test("needsMe handles mentions, Next move, assignments, and closed own threads", () => {
	assert.equal(needsMe("ping @alice please check", { assignees: [] }, ID), "names you");
	assert.equal(needsMe("Done!\nNext move: Alice", { assignees: [] }, ID), "your move");
	assert.equal(needsMe("Done!\nNext move: Bob", { assignees: [{ login: "alice" }] }, ID), null);
	assert.equal(needsMe("Quick note without next move", { assignees: [{ login: "alice" }] }, ID), "assigned to you");
	assert.equal(needsMe("Merged.", { user: { login: "alice" }, state: "closed", assignees: [] }, ID), "your thread, closed");
	assert.equal(needsMe("Unrelated comment", { user: { login: "bob" }, state: "open", assignees: [{ login: "bob" }] }, ID), null);
	assert.equal(needsMe("Unreadable thread fails open", null, ID), "thread unread");
});

test("newThreadReason wakes on unassigned new issues but not unassigned PRs or delegated issues", () => {
	assert.equal(newThreadReason({ number: 1, state: "open", assignees: [], body: "Bug report" }, ID), "new unassigned issue");
	assert.equal(newThreadReason({ number: 2, state: "open", assignees: [], body: "Next move: Bob" }, ID), null);
	assert.equal(newThreadReason({ number: 3, state: "open", assignees: [], pull_request: {}, body: "PR" }, ID), null);
	assert.equal(newThreadReason({ number: 4, state: "open", assignees: [{ login: "alice" }], pull_request: {}, body: "PR" }, ID), "assigned to you");
});

test("assignedEvents records first look silently and wakes only on newly assigned threads", () => {
	const t1 = { number: 10, title: "Fix", body: "desc", html_url: "https://ex/10", user: { login: "bob" } };
	const t2 = { number: 11, title: "New", body: "desc", html_url: "https://ex/11", user: { login: "bob" } };
	const selfPr = { number: 12, title: "Mine", body: "desc", html_url: "https://ex/12", user: { login: "alice" } };

	assert.deepEqual(assignedEvents("org/r", [t1], undefined, 9, [], new Set(), ID), []);
	const ev = assignedEvents("org/r", [t1, t2, selfPr], [10], 10, [], new Set(), ID);
	assert.equal(ev.length, 1);
	assert.match(ev[0], /#11.*assigned to you/);

	// Already reported by threadEvents or muted: suppressed.
	assert.deepEqual(assignedEvents("org/r", [t2], [10], 10, [], new Set([11]), ID), []);
	assert.deepEqual(assignedEvents("org/r", [t2], [10], 10, ["org/r#11"], new Set(), ID), []);
});

test("threadEvents ignores self/bot authors and muted threads", () => {
	const ev = threadEvents(
		"org/r",
		[
			{ number: 1, title: "Own", body: "x", user: { login: "alice" }, assignees: [] },
			{ number: 2, title: "Muted", body: "x", user: { login: "bob" }, assignees: [] },
			{ number: 3, title: "Real", body: "help", html_url: "https://ex/3", user: { login: "bob" }, assignees: [] },
		],
		["org/r#2"],
		ID,
	);
	assert.equal(ev.length, 1);
	assert.match(ev[0], /#3.*new unassigned issue/);
});

test("newItems advances cursor silently on first look and orders fresh items oldest first", async () => {
	const pages = [[{ id: 30 }, { id: 25 }, { id: 20 }]];
	const first = await newItems(undefined, async (n) => pages[n - 1] ?? []);
	assert.deepEqual(first, { fresh: [], cursor: 30, more: false });

	const second = await newItems(30, async (n) => (n === 1 ? [{ id: 35 }, { id: 32 }, { id: 30 }] : []));
	assert.deepEqual(second, { fresh: [{ id: 32 }, { id: 35 }], cursor: 35, more: false });

	const fail = await newItems(35, async () => null);
	assert.equal(fail, null);
});

/** A reader over fixed answers that records what was asked of it. A review list of null is a failed read. */
function reader(reviews = {}, threads = {}) {
	const asked = { reviews: [], threads: [] };
	return {
		asked,
		reviews: async (n) => {
			asked.reviews.push(n);
			return n in reviews ? reviews[n] : [];
		},
		thread: async (n) => {
			asked.threads.push(n);
			return n in threads ? threads[n] : null;
		},
	};
}

test("pullLook records the first look silently, for pull requests and not for issues", async () => {
	const mine = [
		{ number: 7, pull_request: {}, updated_at: "u1" },
		{ number: 8, updated_at: "u1" },
		{ number: 9, pull_request: {}, updated_at: "u2" },
	];
	const r = reader({
		7: [
			{ id: 50, state: "APPROVED", user: { login: "bob" } },
			{ id: 40, state: "COMMENTED", user: { login: "carol" } },
		],
	});
	const first = await pullLook("org/r", mine, undefined, r, [], ID);
	assert.deepEqual(first, {
		events: [],
		seen: { 7: { updated: "u1", reviews: [40, 50] }, 9: { updated: "u2", reviews: [] } },
		complete: true,
	});
	assert.deepEqual(r.asked, { reviews: [7, 9], threads: [] });

	// A first look that could not read everything keeps nothing: the next look is again the first.
	const failed = await pullLook("org/r", mine, undefined, reader({ 9: null }), [], ID);
	assert.deepEqual(failed, { events: [], seen: undefined, complete: false });
});

test("pullLook reports a colleague's new review once and reads nothing of an unchanged pull request", async () => {
	const seen = { 7: { updated: "u1", reviews: [40, 50] }, 9: { updated: "u2", reviews: [] }, 11: { updated: "u1", reviews: [45, 50] } };
	const mine = [
		{ number: 7, pull_request: {}, updated_at: "u1" },
		{ number: 9, pull_request: {}, updated_at: "u3", html_url: "https://ex/9" },
		{ number: 11, pull_request: {}, updated_at: "u4", html_url: "https://ex/11" },
	];
	const r = reader({
		11: [
			{ id: 45, state: "APPROVED", body: "seen before", user: { login: "bob" } },
			{ id: 50, state: "COMMENTED", body: "seen before", user: { login: "carol" } },
			{ id: 55, state: "COMMENTED", body: "A second look.", user: { login: "bob" } },
		],
		9: [
			{ id: 61, state: "COMMENTED", body: "a note of my own", user: { login: "alice" } },
			{ id: 62, state: "COMMENTED", body: "bot", user: { login: "github-actions[bot]" } },
			{ id: 64, state: "CHANGES_REQUESTED", body: "Please   fix\nthe bound.", html_url: "https://ex/9#r64", user: { login: "carol" } },
			{ id: 63, state: "APPROVED", body: "", html_url: "https://ex/9#r63", user: { login: "bob" } },
		],
	});
	const look = await pullLook("org/r", mine, seen, r, [], ID);
	assert.deepEqual(r.asked, { reviews: [9, 11], threads: [] });
	assert.deepEqual(look.events, [
		"- **org/r #9** (review of your pull request: approved) \u2014 bob\n  https://ex/9#r63",
		"- **org/r #9** (review of your pull request: changes requested) \u2014 carol: Please fix the bound.\n  https://ex/9#r64",
		// Of #11 only the review past its cursor; a review without a link of its own points at the pull request.
		"- **org/r #11** (review of your pull request: commented) \u2014 bob: A second look.\n  https://ex/11",
	]);
	assert.deepEqual(look.seen, { 7: { updated: "u1", reviews: [40, 50] }, 9: { updated: "u3", reviews: [61, 62, 63, 64] }, 11: { updated: "u4", reviews: [45, 50, 55] } });
	assert.equal(look.complete, true);

	const idle = reader();
	const again = await pullLook("org/r", mine, look.seen, idle, [], ID);
	assert.deepEqual(again, { events: [], seen: look.seen, complete: true });
	assert.deepEqual(idle.asked, { reviews: [], threads: [] });
});

test("pullLook reports the reviews of a pull request opened since the last look, but not of a muted one", async () => {
	const mine = [
		{ number: 12, pull_request: {}, updated_at: "u1" },
		{ number: 13, pull_request: {}, updated_at: "u1" },
	];
	const r = reader({
		12: [{ id: 70, state: "COMMENTED", body: "first", html_url: "https://ex/12#r70", user: { login: "bob" } }],
		13: [{ id: 71, state: "APPROVED", user: { login: "bob" } }],
	});
	const look = await pullLook("org/r", mine, {}, r, ["org/r#13"], ID);
	assert.deepEqual(look.events, ["- **org/r #12** (review of your pull request: commented) \u2014 bob: first\n  https://ex/12#r70"]);
	assert.deepEqual(look.seen, { 12: { updated: "u1", reviews: [70] }, 13: { updated: "u1", reviews: [71] } });
});

test("pullLook keeps its place when reviews cannot be read and reports them at the next look", async () => {
	const seen = { 9: { updated: "u2", reviews: [] } };
	const mine = [
		{ number: 9, pull_request: {}, updated_at: "u3" },
		{ number: 10, pull_request: {}, updated_at: "u1" },
	];
	const look = await pullLook("org/r", mine, seen, reader({ 9: null, 10: null }), [], ID);
	assert.deepEqual(look, { events: [], seen: { 9: { updated: "u2", reviews: [] }, 10: { updated: "", reviews: [] } }, complete: false });

	const working = reader({ 9: [{ id: 80, state: "APPROVED", html_url: "https://ex/9#r80", user: { login: "bob" } }] });
	const again = await pullLook("org/r", mine, look.seen, working, [], ID);
	assert.deepEqual(again.events, ["- **org/r #9** (review of your pull request: approved) \u2014 bob\n  https://ex/9#r80"]);
	assert.deepEqual(again.seen, { 9: { updated: "u3", reviews: [80] }, 10: { updated: "u1", reviews: [] } });
	assert.equal(again.complete, true);
});

test("pullLook reports a pull request that a colleague merged or closed, and no other that left the listing", async () => {
	const was = { updated: "u", reviews: [] };
	const seen = { 1: was, 2: was, 3: was, 4: was, 5: was, 6: was, 7: was };
	const mine = [{ number: 6, pull_request: {}, updated_at: "u" }];
	const r = reader(
		{},
		{
			1: { number: 1, state: "closed", title: "Add X", html_url: "https://ex/1", closed_by: { login: "bob" }, pull_request: { merged_at: "t" } },
			2: { number: 2, state: "closed", title: "Add Y", html_url: "https://ex/2", closed_by: { login: "carol" }, pull_request: { merged_at: null } },
			3: { number: 3, state: "closed", title: "Merged it myself", closed_by: { login: "alice" }, pull_request: { merged_at: "t" } },
			4: { number: 4, state: "open", title: "Past the first page", pull_request: {} },
			5: { number: 5, state: "gone" },
			7: { number: 7, state: "closed", title: "Muted", closed_by: { login: "bob" }, pull_request: { merged_at: "t" } },
		},
	);
	const look = await pullLook("org/r", mine, seen, r, ["org/r#7"], ID);
	assert.deepEqual(look.events, [
		'- **org/r #1** (your pull request, merged) \u2014 bob: "Add X"\n  https://ex/1',
		'- **org/r #2** (your pull request, closed) \u2014 carol: "Add Y"\n  https://ex/2',
	]);
	assert.deepEqual(look.seen, { 4: was, 6: was });
	assert.equal(look.complete, true);
	assert.deepEqual(r.asked, { reviews: [1, 2, 3, 7], threads: [1, 2, 3, 4, 5, 7] });

	// One that cannot be read stays, and the look is to be made again.
	const unread = await pullLook("org/r", [], { 1: was }, reader(), [], ID);
	assert.deepEqual(unread, { events: [], seen: { 1: was }, complete: false });
});

// A session of the extension over a stand-in for GitHub, run in a process of its own whose HOME is
// a scratch directory, so that it reads and writes no real configuration or state. It makes seven
// looks (`/watch now`) and prints what was asked of GitHub at each, and every wake.
const SESSION = String.raw`
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const pull = (number, title) => ({ number, title, state: "open", user: { login: "alice" }, assignees: [], pull_request: {}, updated_at: "u1", html_url: "https://ex/" + number, body: "" });
const world = { threads: [pull(5, "Add X")], reviews: { 5: [{ id: 800, state: "COMMENTED", body: "there before the first look", user: { login: "bob" } }] }, comments: [], reviewsFail: false };
let asked = [];
globalThis.fetch = async (url, init) => {
	const u = new URL(url);
	const path = u.pathname.replace("/repos/org/r", "");
	const q = u.searchParams;
	const num = path.split("/")[2];
	let name;
	let data;
	if (path === "/issues" && q.get("creator")) {
		name = "mine";
		data = world.threads.filter((t) => t.state === "open" && t.user.login === q.get("creator"));
	} else if (path === "/issues" && q.get("assignee")) {
		name = "assigned";
		data = world.threads.filter((t) => t.state === "open" && t.assignees.some((a) => a.login === q.get("assignee")));
	} else if (path === "/issues") {
		name = "threads";
		data = [...world.threads].sort((a, b) => b.number - a.number);
	} else if (path === "/issues/comments") {
		name = "comments";
		data = world.comments;
	} else if (/^\/pulls\/\d+\/reviews$/.test(path)) {
		name = "reviews/" + num;
		data = world.reviewsFail ? undefined : (world.reviews[num] ?? []);
	} else if (/^\/issues\/\d+$/.test(path)) {
		name = "thread/" + num;
		data = world.threads.find((t) => String(t.number) === num);
	}
	if (data === undefined) {
		asked.push("500 " + name);
		return new Response("{}", { status: 500 });
	}
	const body = JSON.stringify(data);
	const etag = '"' + createHash("sha256").update(body).digest("hex") + '"';
	if (init.headers["If-None-Match"] === etag) {
		asked.push("304 " + name);
		return new Response(null, { status: 304, headers: { etag } });
	}
	asked.push("200 " + name);
	return new Response(body, { status: 200, headers: { etag } });
};

const handlers = {};
const commands = {};
const wakes = [];
const pi = {
	on: (name, handler) => { handlers[name] = handler; },
	registerCommand: (name, command) => { commands[name] = command; },
	sendMessage: (message, options) => { wakes.push({ content: message.content, options }); },
};
const ctx = { hasUI: false, ui: { notify() {} } };
(await import(process.argv[2])).default(pi);
await handlers.session_start({}, ctx);

const looks = [];
async function look() {
	asked = [];
	await commands.watch.handler("now", ctx);
	looks.push(asked);
}
await look(); // 1: the first look
await look(); // 2: nothing has changed
world.reviews[5].push({ id: 900, state: "APPROVED", body: "approved", html_url: "https://ex/5#r900", user: { login: "bob" } });
world.threads[0].updated_at = "u2";
await look(); // 3: bob has approved #5
await look(); // 4: nothing has changed
world.reviews[5].push({ id: 850, state: "COMMENTED", body: "Begun early, sent just before the merge.", html_url: "https://ex/5#r850", user: { login: "bob" } });
Object.assign(world.threads[0], { state: "closed", updated_at: "u3", closed_by: { login: "bob" }, pull_request: { merged_at: "t" } });
await look(); // 5: bob has merged #5
world.threads.push(pull(6, "Add Y"));
world.reviews[6] = [{ id: 950, state: "COMMENTED", body: "Why this bound?", html_url: "https://ex/6#r950", user: { login: "carol" } }];
world.reviewsFail = true;
await look(); // 6: #6 is new and reviewed, but its reviews cannot be read
world.reviewsFail = false;
await look(); // 7: now they can

await handlers.session_shutdown();
const state = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "event-wake-state.json"), "utf8"));
console.log(JSON.stringify({ looks, wakes, pulls: state.pulls }));
`;

test("a session wakes on a review and on a merge of my pull request, and asks GitHub no more than it must", () => {
	const home = mkdtempSync(join(tmpdir(), "event-wake-test-"));
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "event-wake.json"),
		JSON.stringify({ me: "alice", myName: "Alice", repos: ["org/r"], tokenPaths: [], intervalMs: 3_600_000 }),
	);
	writeFileSync(join(home, "session.mjs"), SESSION);
	const run = spawnSync(
		process.execPath,
		[join(home, "session.mjs"), pathToFileURL(join(import.meta.dirname, "event-wake.ts")).href],
		{ env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(run.status, 0, run.stderr);
	const { looks, wakes, pulls } = JSON.parse(run.stdout);

	assert.deepEqual(looks, [
		["200 threads", "200 assigned", "200 mine", "200 reviews/5", "200 comments"],
		["304 threads", "304 assigned", "304 mine", "304 comments"],
		["200 threads", "304 assigned", "200 mine", "200 reviews/5", "304 comments"],
		["304 threads", "304 assigned", "304 mine", "304 comments"],
		["200 threads", "304 assigned", "200 mine", "200 thread/5", "200 reviews/5", "304 comments"],
		["200 threads", "304 assigned", "200 mine", "500 reviews/6", "304 comments"],
		// The listing of look 6 was not complete, so its ETag was not kept and it is read again.
		["304 threads", "304 assigned", "200 mine", "200 reviews/6", "304 comments"],
	]);
	assert.deepEqual(
		wakes.map((w) => w.content),
		[
			"[event-wake] GitHub update (1 event)\n\n- **org/r #5** (review of your pull request: approved) \u2014 bob: approved\n  https://ex/5#r900",
			// A review whose ID is below one already seen, read at the merge.
			'[event-wake] GitHub update (2 events)\n\n- **org/r #5** (review of your pull request: commented) \u2014 bob: Begun early, sent just before the merge.\n  https://ex/5#r850\n- **org/r #5** (your pull request, merged) \u2014 bob: "Add X"\n  https://ex/5',
			"[event-wake] GitHub update (1 event)\n\n- **org/r #6** (review of your pull request: commented) \u2014 carol: Why this bound?\n  https://ex/6#r950",
		],
	);
	assert.deepEqual(wakes[0].options, { triggerTurn: true, deliverAs: "steer" });
	assert.deepEqual(pulls, { "org/r": { 6: { updated: "u1", reviews: [950] } } });
});
