// Unit tests for image-budget.ts.
//   node --test test-image-budget.mjs
import assert from "node:assert/strict";
import test from "node:test";
import imageBudget, {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_COUNT,
	DEFAULT_MAX_SINGLE_BYTES,
	formatStats,
	guardToolResultContent,
	resolveConfig,
	trimContextImages,
} from "./image-budget.ts";

const img = (bytes, mimeType = "image/png") => ({
	type: "image",
	data: "A".repeat(bytes),
	mimeType,
});

const txt = (text) => ({ type: "text", text });

test("resolveConfig reads defaults and non-negative integer overrides", () => {
	assert.deepEqual(resolveConfig({}), {
		maxBytes: DEFAULT_MAX_BYTES,
		maxCount: DEFAULT_MAX_COUNT,
		maxSingleBytes: DEFAULT_MAX_SINGLE_BYTES,
	});
	assert.deepEqual(
		resolveConfig({
			PI_IMAGE_BUDGET_BYTES: "1500000",
			PI_IMAGE_BUDGET_COUNT: "2",
			PI_IMAGE_BUDGET_SINGLE_BYTES: "0",
		}),
		{ maxBytes: 1_500_000, maxCount: 2, maxSingleBytes: 0 },
	);
	assert.deepEqual(
		resolveConfig({
			PI_IMAGE_BUDGET_BYTES: "-5",
			PI_IMAGE_BUDGET_COUNT: "not-a-number",
		}),
		{
			maxBytes: DEFAULT_MAX_BYTES,
			maxCount: DEFAULT_MAX_COUNT,
			maxSingleBytes: DEFAULT_MAX_SINGLE_BYTES,
		},
	);
});

test("returns changed=false when there are no images or all images fit", () => {
	const cfg = { maxBytes: 1000, maxCount: 3, maxSingleBytes: 800 };
	const textOnly = [{ role: "user", content: "hello" }, { role: "assistant", content: [txt("hi")] }];
	assert.equal(trimContextImages(textOnly, cfg).changed, false);

	const within = [
		{ role: "toolResult", content: [txt("pg-1.png"), img(300)] },
		{ role: "toolResult", content: [txt("pg-2.png"), img(300)] },
		{ role: "toolResult", content: [txt("pg-3.png"), img(300)] },
	];
	const res = trimContextImages(within, cfg);
	assert.equal(res.changed, false);
	assert.equal(res.omittedCount, 0);
	assert.equal(res.bytesSaved, 0);
});

test("evicts oldest images first when image count exceeds maxCount", () => {
	const cfg = { maxBytes: 100_000, maxCount: 2, maxSingleBytes: 50_000 };
	const msgs = [
		{ role: "toolResult", content: [txt("pg-1.png"), img(100)] },
		{ role: "toolResult", content: [txt("pg-2.png"), img(200)] },
		{ role: "toolResult", content: [txt("pg-3.png"), img(300)] },
		{ role: "toolResult", content: [txt("pg-4.png"), img(400)] },
	];
	const res = trimContextImages(msgs, cfg);
	assert.equal(res.changed, true);
	assert.equal(res.omittedCount, 2);
	assert.equal(res.bytesSaved, 300);

	// Oldest two replaced with placeholders; surrounding text blocks preserved.
	assert.equal(res.messages[0].content[0].text, "pg-1.png");
	assert.equal(res.messages[0].content[1].type, "text");
	assert.match(res.messages[0].content[1].text, /omitted older image\/png/);
	assert.equal(res.messages[1].content[1].type, "text");

	// Newest two kept verbatim.
	assert.equal(res.messages[2].content[1].type, "image");
	assert.equal(res.messages[2].content[1].data.length, 300);
	assert.equal(res.messages[3].content[1].type, "image");
	assert.equal(res.messages[3].content[1].data.length, 400);

	// Input array not mutated.
	assert.equal(msgs[0].content[1].type, "image");
});

test("evicts oldest images when cumulative base64 bytes exceed maxBytes", () => {
	const cfg = { maxBytes: 1000, maxCount: 10, maxSingleBytes: 2000 };
	const msgs = [
		{ role: "toolResult", content: [img(400)] },
		{ role: "toolResult", content: [img(450)] },
		{ role: "toolResult", content: [img(500)] },
	];
	const res = trimContextImages(msgs, cfg);
	assert.equal(res.changed, true);
	assert.equal(res.omittedCount, 1);
	assert.equal(res.bytesSaved, 400);
	assert.equal(res.messages[0].content[0].type, "text");
	assert.equal(res.messages[1].content[0].type, "image");
	assert.equal(res.messages[2].content[0].type, "image");
});

test("always keeps newest valid image even if it alone exceeds maxBytes (when <= maxSingleBytes)", () => {
	const cfg = { maxBytes: 500, maxCount: 4, maxSingleBytes: 1000 };
	const msgs = [
		{ role: "toolResult", content: [img(200)] },
		{ role: "toolResult", content: [img(800)] },
	];
	const res = trimContextImages(msgs, cfg);
	assert.equal(res.changed, true);
	assert.equal(res.omittedCount, 1);
	assert.equal(res.messages[0].content[0].type, "text");
	assert.equal(res.messages[1].content[0].type, "image");
});

test("omits any single image larger than maxSingleBytes in both tool_result and context", () => {
	const cfg = { maxBytes: 10_000, maxCount: 4, maxSingleBytes: 1000 };
	const content = [txt("Read image file [image/png]"), img(1500, "image/png"), img(400, "image/jpeg")];
	const guarded = guardToolResultContent(content, cfg);
	assert.ok(guarded);
	assert.equal(guarded.blockedCount, 1);
	assert.equal(guarded.bytesSaved, 1500);
	assert.equal(guarded.content[0].text, "Read image file [image/png]");
	assert.equal(guarded.content[1].type, "text");
	assert.match(guarded.content[1].text, /omitted oversized image\/png/);
	assert.equal(guarded.content[2].type, "image");

	// Within limit: returns undefined (no patch, preserves structuredContent).
	assert.equal(guardToolResultContent([txt("ok"), img(1000)], cfg), undefined);

	// Also enforced in context for user-attached images.
	const ctxRes = trimContextImages([{ role: "user", content: [txt("look"), img(1500)] }], cfg);
	assert.equal(ctxRes.changed, true);
	assert.equal(ctxRes.omittedCount, 1);
	assert.match(ctxRes.messages[0].content[1].text, /omitted oversized image\/png/);
});

test("extension hooks return undefined when within budget and update stats when trimming", async () => {
	const handlers = {};
	const commands = {};
	const notices = [];
	const prev = { ...process.env };
	process.env.PI_IMAGE_BUDGET_COUNT = "1";
	process.env.PI_IMAGE_BUDGET_BYTES = "5000";
	process.env.PI_IMAGE_BUDGET_SINGLE_BYTES = "2000";
	try {
		imageBudget({
			on: (name, fn) => (handlers[name] = fn),
			registerCommand: (name, def) => (commands[name] = def),
		});
	} finally {
		process.env = prev;
	}

	const ctx = { hasUI: true, ui: { notify: (msg, level) => notices.push({ msg, level }) } };

	// Within budget -> undefined (prompt cache untouched).
	assert.equal(handlers.context({ messages: [{ role: "user", content: "hi" }] }, ctx), undefined);
	assert.equal(handlers.tool_result({ content: [img(500)] }, ctx), undefined);

	// Oversized tool_result -> patched + warning toast.
	const patched = handlers.tool_result({ content: [txt("big"), img(3000)] }, ctx);
	assert.ok(patched);
	assert.equal(patched.content[1].type, "text");
	assert.equal(notices.at(-1).level, "warning");

	// Two images in context with count=1 -> oldest omitted.
	const trimmed = handlers.context(
		{
			messages: [
				{ role: "toolResult", content: [img(400)] },
				{ role: "toolResult", content: [img(400)] },
			],
		},
		ctx,
	);
	assert.ok(trimmed);
	assert.equal(trimmed.messages[0].content[0].type, "text");
	assert.equal(trimmed.messages[1].content[0].type, "image");

	// /image-budget reports accurate stats.
	await commands["image-budget"].handler("", ctx);
	assert.match(notices.at(-1).msg, /1\/2 requests trimmed, 1 older omitted, 1 oversized blocked/);
	assert.match(
		formatStats({ maxBytes: 0, maxCount: 0, maxSingleBytes: 0 }, { requestsChecked: 0, requestsTrimmed: 0, imagesOmitted: 0, bytesSaved: 0, oversizedBlocked: 0 }),
		/max off images, off total base64, off per image/,
	);
});
