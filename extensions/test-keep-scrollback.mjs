// Unit tests for keep-scrollback.ts (selectBranchEntries, compaction_end without
// clearing chatContainer, entry_appended compaction keeping history + rendering
// post-compaction entries, renderInitialMessages depth window, /scrollback cmd,
// and clean uninstall).
//
//   node test-keep-scrollback.mjs
//
// Which Pi it runs against: PI_PACKAGE_DIR (a package root, the directory that
// holds dist/index.js), else the build of the repository this file is in
// (johnservil/pi: ../packages/coding-agent), else an npm install in one of the
// usual places.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const piRoot = [
  process.env.PI_PACKAGE_DIR,
  path.join(here, "../packages/coding-agent"),
  path.join(os.homedir(), ".local/node/lib/node_modules/@earendil-works/pi-coding-agent"),
  path.join(os.homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent"),
  "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
  "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
].find((root) => root && fs.existsSync(path.join(root, "dist/index.js")));
assert.ok(piRoot, "could not find @earendil-works/pi-coding-agent (a directory with dist/index.js); set PI_PACKAGE_DIR");

// Load through jiti with Pi's module resolution, the same way Pi loads extensions.
const require = createRequire(path.join(piRoot, "package.json"));
const tuiPath = require.resolve("@earendil-works/pi-tui");
const { createJiti } = require("jiti");
const jiti = createJiti(path.join(piRoot, "dist/index.js"), {
  alias: {
    "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
    "@earendil-works/pi-tui": tuiPath,
  },
});
const piMod = await jiti.import(path.join(piRoot, "dist/index.js"));
const { InteractiveMode } = piMod;

const extPath = path.join(here, "keep-scrollback.ts");
const extMod = await jiti.import(extPath);
const { selectBranchEntries, makeCompactionSummaryMessage, default: setup } = extMod;

// 1. selectBranchEntries
{
  const branch = [];
  for (let c = 1; c <= 12; c++) {
    branch.push({ type: "message", id: `m${c}a` });
    branch.push({ type: "message", id: `m${c}b` });
    branch.push({ type: "compaction", id: `c${c}`, summary: `s${c}`, tokensBefore: 1000 * c });
  }
  branch.push({ type: "message", id: "after" });

  // maxCompactions = 3 -> starts at c10 (includes c10, c11, c12, and "after")
  const last3 = selectBranchEntries(branch, 3);
  assert.equal(last3[0].id, "c10");
  assert.equal(last3[last3.length - 1].id, "after");
  assert.equal(last3.filter((e) => e.type === "compaction").length, 3);

  // maxCompactions = 0 -> whole branch
  const all = selectBranchEntries(branch, 0);
  assert.equal(all.length, branch.length);
  assert.equal(all[0].id, "m1a");

  // maxCompactions >= total -> whole branch
  const plenty = selectBranchEntries(branch, 50);
  assert.equal(plenty.length, branch.length);
}

// 2. Patching InteractiveMode.prototype & live compaction_end / entry_appended / /scrollback
{
  const proto = InteractiveMode.prototype;
  const savedRenderInitial = proto.renderInitialMessages;
  const savedRebuild = proto.rebuildChatFromMessages;
  const savedHandleEvent = proto.handleEvent;
  const savedShowStatus = proto.showStatus;

  const handlers = new Map();
  const commands = new Map();
  const fakePi = {
    on(name, fn) {
      handlers.set(name, fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };

  setup(fakePi);

  const notifications = [];
  const fakeCtx = {
    mode: "tui",
    isIdle: () => true,
    ui: {
      notify(msg, kind) {
        notifications.push({ msg, kind });
      },
    },
  };

  // Start session -> patches installed
  handlers.get("session_start")({ reason: "startup" }, fakeCtx);
  assert.notEqual(proto.renderInitialMessages, savedRenderInitial);
  assert.notEqual(proto.handleEvent, savedHandleEvent);

  // Build a fake InteractiveMode instance with prototype = InteractiveMode.prototype
  const branch = [
    { type: "message", id: "u1" },
    { type: "compaction", id: "c1", summary: "sum1", tokensBefore: 500000, timestamp: "2026-11-22T10:00:00Z" },
    { type: "message", id: "u2" },
    { type: "compaction", id: "c2", summary: "sum2", tokensBefore: 600000, timestamp: "2026-11-22T12:00:00Z" },
    { type: "message", id: "u3" },
  ];
  const fakeMode = Object.create(proto);
  const renderedLog = [];
  const addedMessages = [];
  const statusLog = [];
  let clears = 0;
  let rendersRequested = 0;
  let footerInvalidated = 0;

  const smObj = {
    getBranch: () => branch,
    getEntries: () => branch,
    buildContextEntries: () => [branch[3], branch[4]],
  };
  Object.defineProperty(fakeMode, "sessionManager", { value: smObj, configurable: true });
  Object.defineProperty(fakeMode, "settingsManager", {
    value: {
      getShowTerminalProgress: () => true,
      getShowCacheMissNotices: () => false,
    },
    configurable: true,
  });
  fakeMode.chatContainer = {
    children: ["existing-1", "existing-2"],
    clear() {
      clears += 1;
      this.children = [];
    },
  };
  fakeMode.entriesRenderedByBoundaryCompaction = new Set();
  fakeMode.footer = { invalidate() { footerInvalidated += 1; } };
  fakeMode.ui = { requestRender() { rendersRequested += 1; } };
  fakeMode.renderSessionEntries = (entries) => {
    renderedLog.push(entries.map((e) => e.id));
  };
  fakeMode.renderProjectTrustWarningIfNeeded = () => {};
  fakeMode.showStatus = (msg) => {
    statusLog.push(msg);
  };
  fakeMode.addMessageToChat = (msg) => {
    addedMessages.push(msg);
  };
  fakeMode.addCompactionCostNotice = () => {};

  // 2a. renderInitialMessages renders the whole chronological branch (2 compactions <= 5)
  proto.renderInitialMessages.call(fakeMode);
  assert.deepEqual(renderedLog, [["u1", "c1", "u2", "c2", "u3"]]);
  assert.equal(statusLog.length, 1);
  assert.match(statusLog[0], /Session compacted 2 times/);

  // 2b. entry_appended compaction does NOT clear chatContainer, appends summary + renders post-compaction
  renderedLog.length = 0;
  addedMessages.length = 0;
  clears = 0;
  await proto.handleEvent.call(fakeMode, { type: "entry_appended", entry: branch[3] });
  assert.equal(clears, 0, "entry_appended compaction must not clear chatContainer");
  assert.equal(fakeMode.chatContainer.children.length, 2, "existing children preserved");
  assert.equal(addedMessages.length, 1);
  assert.equal(addedMessages[0].role, "compactionSummary");
  assert.equal(addedMessages[0].summary, "sum2");
  assert.deepEqual(renderedLog, [["u3"]]);
  assert.ok(fakeMode.entriesRenderedByBoundaryCompaction.has("u3"));

  // 2c. /scrollback 1 narrows to 1 compaction and rebuilds
  renderedLog.length = 0;
  clears = 0;
  await commands.get("scrollback").handler("1", fakeCtx);
  assert.equal(clears, 1);
  assert.deepEqual(renderedLog, [["c2", "u3"]]);

  // 2d. /scrollback all restores entire branch
  renderedLog.length = 0;
  clears = 0;
  await commands.get("scrollback").handler("all", fakeCtx);
  assert.equal(clears, 1);
  assert.deepEqual(renderedLog, [["u1", "c1", "u2", "c2", "u3"]]);

  // 2e. compaction_end keeps chatContainer intact while letting Pi's own cleanup
  //     and summary append run! Verify directly against InteractiveMode.prototype.handleEvent.
  fakeMode.chatContainer.children = ["existing-1", "existing-2"];
  renderedLog.length = 0;
  addedMessages.length = 0;
  clears = 0;
  let clearedStatusIndicator = false;
  let flushedQueue = false;
  let progressSet = null;
  let restoredEscape = false;
  fakeMode.isInitialized = true;
  fakeMode.programStatus = { handleEvent() {} };
  fakeMode.ui = {
    requestRender() { rendersRequested += 1; },
    terminal: { setProgress(v) { progressSet = v; } },
  };
  fakeMode.autoCompactionEscapeHandler = () => { restoredEscape = true; };
  fakeMode.defaultEditor = { onEscape: null };
  fakeMode.clearStatusIndicator = () => { clearedStatusIndicator = true; };
  fakeMode.flushCompactionQueue = async () => { flushedQueue = true; };
  await proto.handleEvent.call(fakeMode, {
    type: "compaction_end",
    aborted: false,
    willRetry: false,
    result: { summary: "live summary", tokensBefore: 667000 },
  });
  assert.equal(clears, 0, "compaction_end must NOT clear chatContainer");
  assert.equal(fakeMode.chatContainer.children.length, 2, "existing children preserved on compaction_end");
  assert.equal(renderedLog.length, 0, "compaction_end must NOT re-render entries.slice(1) into existing chat");
  assert.equal(addedMessages.length, 1, "compaction summary appended once");
  assert.equal(addedMessages[0].role, "compactionSummary");
  assert.equal(addedMessages[0].summary, "live summary");
  assert.equal(clearedStatusIndicator, true, "Pi's status indicator cleanup still ran");
  assert.equal(flushedQueue, true, "Pi's compaction queue flush still ran");
  assert.equal(progressSet, false, "Pi's terminal progress cleared");
  assert.ok(fakeMode.defaultEditor.onEscape, "Pi's escape handler restored");

  // Test makeCompactionSummaryMessage
  const sm = makeCompactionSummaryMessage("hello", 666666, "2026-11-22T15:00:00Z");
  assert.equal(sm.role, "compactionSummary");
  assert.equal(sm.tokensBefore, 666666);
  assert.equal(sm.timestamp, Date.parse("2026-11-22T15:00:00Z"));

  // 2f. Pi draws a reply before it appends it to the branch. Use Pi's own
  // message handlers and transcript renderer, with a controlled idle boundary.
  piMod.initTheme("dark");
  fakeMode.getMarkdownThemeWithSettings = () => piMod.getMarkdownTheme();
  fakeMode.getMarkdownTransformers = () => [];
  fakeMode.pendingTools = new Map();
  fakeMode.chatContainer.children = [];
  fakeMode.chatContainer.addChild = function (child) { this.children.push(child); };
  fakeMode.addMessageToChat = proto.addMessageToChat;
  fakeMode.renderSessionEntries = proto.renderSessionEntries;
  for (const entry of branch) {
    if (entry.type === "message") entry.message = { role: "user", content: entry.id, timestamp: 1 };
  }
  const screen = () => fakeMode.chatContainer.children.flatMap((child) => child.render(80)).join("\n");
  const reply = (text, stopReason = "pending") => ({
    role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: 2,
  });
  const idle = Promise.withResolvers();
  let busy = true;
  const ctx = { ...fakeCtx, isIdle: () => !busy, waitForIdle: () => idle.promise };
  const scroll = commands.get("scrollback").handler;
  clears = 0;
  await proto.handleEvent.call(fakeMode, { type: "message_start", message: reply("") });
  await proto.handleEvent.call(fakeMode, { type: "message_update", message: reply("First words") });
  assert.match(screen(), /First words/);
  const change = scroll("1", ctx);
  await proto.handleEvent.call(fakeMode, { type: "message_update", message: reply("First words and") });
  assert.match(screen(), /First words and/, "the live reply stays on screen");
  assert.match(notifications.at(-1).msg, /when Pi is idle/);
  const message = reply("First words and last words", "stop");
  await proto.handleEvent.call(fakeMode, { type: "message_end", message });
  assert.match(screen(), /First words and last words/);
  assert.equal(clears, 0);
  branch.push({ type: "message", id: "reply", message });
  busy = false;
  idle.resolve();
  await change;
  assert.equal(clears, 1);
  assert.doesNotMatch(screen(), /u2/);
  assert.match(screen(), /u3/);
  assert.equal(screen().match(/First words and last words/g)?.length, 1);
  assert.match(notifications.at(-1).msg, /rebuilt transcript/);

  // 2g. Two depth requests while busy need one rebuild, at the last depth.
  // A status query and an invalid argument neither wait nor replace it.
  clears = 0;
  busy = true;
  const nextIdle = Promise.withResolvers();
  ctx.waitForIdle = () => nextIdle.promise;
  const first = scroll("1", ctx);
  const last = scroll("all", ctx);
  await scroll("", ctx);
  assert.match(notifications.at(-1).msg, /showing last 1/);
  await scroll("bad", ctx);
  assert.equal(notifications.at(-1).kind, "error");
  assert.equal(clears, 0);
  // Another run starts before the command resumes. Keep waiting.
  const settled = Promise.withResolvers();
  ctx.waitForIdle = () => settled.promise;
  nextIdle.resolve();
  await Promise.resolve();
  assert.equal(clears, 0);
  busy = false;
  settled.resolve();
  await Promise.all([first, last]);
  assert.equal(clears, 1);
  assert.match(screen(), /u2/);
  assert.equal(screen().match(/First words and last words/g)?.length, 1);

  // 2h. After shutdown a pending command must not use the old context or view.
  const shutdown = Promise.withResolvers();
  busy = true;
  ctx.waitForIdle = () => shutdown.promise;
  const pending = scroll("1", ctx);
  const noticeCount = notifications.length;
  handlers.get("session_shutdown")();
  ctx.isIdle = () => assert.fail("stale command context");
  shutdown.resolve();
  await pending;
  assert.equal(clears, 1);
  assert.equal(notifications.length, noticeCount);
  assert.equal(proto.renderInitialMessages, savedRenderInitial);
  assert.equal(proto.rebuildChatFromMessages, savedRebuild);
  assert.equal(proto.handleEvent, savedHandleEvent);
  assert.equal(proto.showStatus, savedShowStatus);
}

// 3. Interaction with quiet-transcript across /reload:
//    - Both modules load before session_start (same order as Pi's /reload)
//    - session_start({ reason: "reload" }) fires in alphabetical order:
//      keep-scrollback first, quiet-transcript second
//    - showStatus("Reloaded ...") must chain through keep-scrollback's
//      captureShowStatus, rebuild pre-compaction scrollback, and repaint
//    - alphabetical session_shutdown (keep-scrollback then quiet-transcript)
//      must leave zero zombie wrappers on InteractiveMode.prototype.showStatus
//    - keepHandleEvent must also backfill if another extension bypassed showStatus
{
  const qtMod = await jiti.import(path.join(here, "quiet-transcript.ts"));
  const qtSetup = qtMod.default;
  const proto = InteractiveMode.prototype;
  const savedRenderInitial = proto.renderInitialMessages;
  const savedRebuild = proto.rebuildChatFromMessages;
  const savedHandleEvent = proto.handleEvent;
  const savedShowStatus = proto.showStatus;

  const statusSeenByBase = [];
  proto.showStatus = function baseShowStatus(msg) {
    statusSeenByBase.push(msg);
  };
  const baseShowStatus = proto.showStatus;

  try {
    const ksHandlers = new Map();
    const qtHandlers = new Map();
    setup({ on(n, fn) { ksHandlers.set(n, fn); }, registerCommand() {} });
    qtSetup({ on(n, fn) { qtHandlers.set(n, fn); } });

    const fakeCtx = {
      mode: "tui",
      ui: {
        notify() {},
        getToolsExpanded: () => false,
        setHiddenThinkingLabel() {},
        theme: { bg: (_k, s) => s, fg: (_k, s) => s },
      },
    };

    // Alphabetical session_start on /reload: keep-scrollback, then quiet-transcript.
    ksHandlers.get("session_start")({ reason: "reload" }, fakeCtx);
    qtHandlers.get("session_start")({ reason: "reload" }, fakeCtx);

    const branch = [
      { type: "message", id: "u1" },
      { type: "compaction", id: "c1", summary: "sum1", tokensBefore: 500000, timestamp: "2026-12-10T10:00:00Z" },
      { type: "message", id: "u2" },
    ];
    const fakeMode = Object.create(proto);
    Object.defineProperty(fakeMode, "sessionManager", {
      value: {
        getBranch: () => branch,
        getEntries: () => branch,
        buildContextEntries: () => [branch[1], branch[2]],
      },
      configurable: true,
    });
    const renderedLog = [];
    let clears = 0;
    let rendersRequested = 0;
    fakeMode.chatContainer = {
      children: ["post-compaction-only"],
      clear() { clears += 1; this.children = []; },
    };
    fakeMode.renderSessionEntries = (entries) => {
      renderedLog.push(entries.map((e) => e.id));
    };
    fakeMode.ui = { requestRender() { rendersRequested += 1; } };

    // 3a. /reload calls this.showStatus("Reloaded ...") -> must trigger backfill + requestRender
    proto.showStatus.call(fakeMode, "Reloaded extensions");
    await Promise.resolve();
    assert.equal(clears, 1, "post-reload showStatus must trigger keepRebuildChat even with quiet-transcript installed");
    assert.deepEqual(renderedLog, [["u1", "c1", "u2"]], "pre-compaction branch entries must be restored after /reload");
    assert.ok(rendersRequested >= 1, "keepRebuildChat must call ui.requestRender()");
    assert.ok(statusSeenByBase.includes("Reloaded extensions"), "base showStatus must still receive status");

    // 3b. Alphabetical session_shutdown (keep-scrollback first, quiet-transcript second) must not leave a zombie wrapper
    ksHandlers.get("session_shutdown")();
    qtHandlers.get("session_shutdown")();
    assert.equal(proto.showStatus, baseShowStatus, "alphabetical shutdown must cleanly restore base showStatus without zombie wrappers");

    // 3c. Reverse session_shutdown (quiet-transcript first, keep-scrollback second) must also restore base showStatus
    ksHandlers.get("session_start")({ reason: "reload" }, fakeCtx);
    qtHandlers.get("session_start")({ reason: "reload" }, fakeCtx);
    qtHandlers.get("session_shutdown")();
    ksHandlers.get("session_shutdown")();
    assert.equal(proto.showStatus, baseShowStatus, "reverse shutdown must cleanly restore base showStatus");

    // 3d. Defense in depth: even if another extension overwrites showStatus completely, first handleEvent triggers backfill
    const ks2Handlers = new Map();
    setup({ on(n, fn) { ks2Handlers.set(n, fn); }, registerCommand() {} });
    ks2Handlers.get("session_start")({ reason: "reload" }, fakeCtx);
    const savedHandle = proto.handleEvent;
    const savedShow = proto.showStatus;
    proto.showStatus = () => {}; // hostile overwrite bypassing captureShowStatus
    renderedLog.length = 0;
    clears = 0;
    rendersRequested = 0;
    fakeMode.isInitialized = true;
    fakeMode.programStatus = { handleEvent() {} };
    fakeMode.footer = { invalidate() {} };
    await proto.handleEvent.call(fakeMode, { type: "noop_test_event" });
    assert.equal(clears, 1, "keepHandleEvent must trigger needsInitialBackfill if showStatus was bypassed");
    assert.deepEqual(renderedLog, [["u1", "c1", "u2"]]);
    assert.ok(rendersRequested >= 1, "keepRebuildChat from keepHandleEvent must call ui.requestRender()");
    proto.showStatus = savedShow;
    assert.equal(proto.handleEvent, savedHandle);
    ks2Handlers.get("session_shutdown")();

    // 3e. Live compaction eviction: once live compactions exceed maxCompactions,
    //     both compaction_end and entry_appended trim chatContainer to the configured window.
    const liveHandlers = new Map();
    const liveCommands = new Map();
    setup({
      on(n, fn) { liveHandlers.set(n, fn); },
      registerCommand(name, def) { liveCommands.set(name, def); },
    });
    const baseHandleForLive = async function () { this.chatContainer.clear(); };
    proto.handleEvent = baseHandleForLive;
    liveHandlers.get("session_start")({ reason: "startup" }, fakeCtx);
    await liveCommands.get("scrollback").handler("2", fakeCtx);

    const liveBranch = [
      { type: "message", id: "m0" },
      { type: "compaction", id: "c1", summary: "s1", tokensBefore: 100, timestamp: "2026-12-13T01:00:00Z" },
      { type: "message", id: "m1" },
      { type: "compaction", id: "c2", summary: "s2", tokensBefore: 200, timestamp: "2026-12-13T02:00:00Z" },
      { type: "message", id: "m2" },
    ];
    let liveClears = 0;
    const liveRendered = [];
    const liveMode = Object.create(proto);
    Object.defineProperty(liveMode, "sessionManager", {
      value: {
        getBranch: () => liveBranch,
        getEntries: () => liveBranch,
        buildContextEntries: () => [liveBranch[liveBranch.length - 2], liveBranch[liveBranch.length - 1]],
      },
      configurable: true,
    });
    liveMode.chatContainer = { children: ["existing"], clear() { liveClears += 1; this.children = []; } };
    liveMode.renderSessionEntries = (entries) => { liveRendered.push(entries.map((e) => e.id)); };
    liveMode.addMessageToChat = () => {};
    liveMode.footer = { invalidate() {} };
    liveMode.ui = { requestRender() {} };

    // At 2 compactions (== maxCompactions=2): compaction_end stays O(1) without rebuilding.
    await proto.handleEvent.call(liveMode, { type: "compaction_end", aborted: false, result: { summary: "s2" } });
    assert.equal(liveClears, 0, "within maxCompactions, compaction_end must not clear chatContainer");

    // On compaction #3 (> maxCompactions=2): compaction_end trims chatContainer to [c2, m2, c3, m3].
    liveBranch.push(
      { type: "compaction", id: "c3", summary: "s3", tokensBefore: 300, timestamp: "2026-12-13T03:00:00Z" },
      { type: "message", id: "m3" },
    );
    await proto.handleEvent.call(liveMode, { type: "compaction_end", aborted: false, result: { summary: "s3" } });
    assert.equal(liveClears, 1, "exceeding maxCompactions on compaction_end must evict older compactions");
    assert.deepEqual(liveRendered[liveRendered.length - 1], ["c2", "m2", "c3", "m3"]);

    // Also verify entry_appended boundary compaction trims when > maxCompactions.
    liveBranch.push(
      { type: "compaction", id: "c4", summary: "s4", tokensBefore: 400, timestamp: "2026-12-13T04:00:00Z" },
      { type: "message", id: "m4" },
    );
    liveMode.entriesRenderedByBoundaryCompaction = new Set();
    await proto.handleEvent.call(liveMode, { type: "entry_appended", entry: liveBranch[liveBranch.length - 2] });
    assert.equal(liveClears, 2, "exceeding maxCompactions on entry_appended must evict older compactions");
    assert.deepEqual(liveRendered[liveRendered.length - 1], ["c3", "m3", "c4", "m4"]);
    assert.ok(liveMode.entriesRenderedByBoundaryCompaction.has("m4"));
    liveHandlers.get("session_shutdown")();
  } finally {
    proto.renderInitialMessages = savedRenderInitial;
    proto.rebuildChatFromMessages = savedRebuild;
    proto.handleEvent = savedHandleEvent;
    proto.showStatus = savedShowStatus;
  }
}

const piVersion = JSON.parse(fs.readFileSync(path.join(piRoot, "package.json"), "utf8")).version;
console.log(`keep-scrollback: every check passes (Pi ${piVersion} at ${piRoot})`);
