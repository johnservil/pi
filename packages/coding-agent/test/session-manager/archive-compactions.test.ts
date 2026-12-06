import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ARCHIVED_SESSION_COST_USAGE_KIND,
	findMostRecentSession,
	parseArchiveCompactionsEnv,
	type SessionEntry,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function sumEntryCost(entries: SessionEntry[]): number {
	let total = 0;
	for (const e of entries) {
		if (e.type === "usage") total += e.usage?.cost?.total ?? 0;
		else if (e.type === "message" && e.message.role === "assistant") total += e.message.usage?.cost?.total ?? 0;
		else if (e.type === "compaction" && e.usage) total += e.usage.cost?.total ?? 0;
	}
	return total;
}

function makeCostAssistant(text: string, cost: number) {
	const msg = assistantMsg(text);
	msg.usage = {
		...msg.usage,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
	return msg;
}

describe("SessionManager archiveOldCompactions and getEntriesSince", () => {
	let tempDir: string;
	const prevEnv = process.env.PI_ARCHIVE_COMPACTIONS;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-archive-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
		mkdirSync(tempDir, { recursive: true });
		delete process.env.PI_ARCHIVE_COMPACTIONS;
	});

	afterEach(() => {
		if (prevEnv === undefined) delete process.env.PI_ARCHIVE_COMPACTIONS;
		else process.env.PI_ARCHIVE_COMPACTIONS = prevEnv;
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("parses PI_ARCHIVE_COMPACTIONS safely", () => {
		expect(parseArchiveCompactionsEnv(undefined)).toBeNull();
		expect(parseArchiveCompactionsEnv("")).toBeNull();
		expect(parseArchiveCompactionsEnv("0")).toBeNull();
		expect(parseArchiveCompactionsEnv("off")).toBeNull();
		expect(parseArchiveCompactionsEnv("all")).toBeNull();
		expect(parseArchiveCompactionsEnv("none")).toBeNull();
		expect(parseArchiveCompactionsEnv("-3")).toBeNull();
		expect(parseArchiveCompactionsEnv("abc")).toBeNull();
		expect(parseArchiveCompactionsEnv("1")).toBe(1);
		expect(parseArchiveCompactionsEnv(" 5 ")).toBe(5);
	});

	it("returns exact tail slices from getEntriesSince", () => {
		const sm = SessionManager.create(tempDir, tempDir);
		sm.appendModelChange("anthropic", "claude-sonnet-5.5");
		sm.appendMessage(userMsg("hello 1"));
		sm.appendMessage(makeCostAssistant("reply 1", 0.12));
		sm.appendMessage(userMsg("hello 2"));
		sm.appendMessage(makeCostAssistant("reply 2", 0.34));

		const all = sm.getEntries();
		expect(sm.getEntryCount()).toBe(all.length);
		for (let i = 0; i <= all.length + 2; i++) {
			expect(sm.getEntriesSince(i)).toEqual(all.slice(i));
		}
	});

	it("losslessly archives pre-window compactions while preserving projection, name, leaf, and exact cost", () => {
		const sm = SessionManager.create(tempDir, tempDir);
		sm.appendSessionInfo("long-running-work");
		sm.appendModelChange("anthropic", "claude-sonnet-5.5");
		sm.appendThinkingLevelChange("high");

		// Build 5 compactions (each with a user + assistant turn before it).
		for (let c = 1; c <= 5; c++) {
			const uId = sm.appendMessage(userMsg(`user before c${c}`));
			sm.appendMessage(makeCostAssistant(`assistant before c${c}`, 0.1 * c));
			sm.appendCompaction(`summary ${c}`, uId, 10_000 * c);
		}
		sm.appendMessage(userMsg("latest user"));
		sm.appendMessage(makeCostAssistant("latest assistant", 0.75));

		const sessionFile = sm.getSessionFile()!;
		const projBefore = sm.buildSessionProjection();
		const leafBefore = sm.getLeafId();
		const nameBefore = sm.getSessionName();
		const totalCostBefore = sumEntryCost(sm.getEntries());
		const countBefore = sm.getEntryCount();

		// Keep only the last 2 compactions (c4 and c5).
		const res = sm.archiveOldCompactions(2);
		expect(res).not.toBeNull();
		expect(res!.archivedCount).toBeGreaterThan(0);
		expect(res!.archiveFile).toBe(`${sessionFile}.archive`);
		expect(existsSync(res!.archiveFile)).toBe(true);
		expect(sm.getEntryCount()).toBeLessThan(countBefore);

		// Exact equivalence in memory.
		expect(sm.getLeafId()).toBe(leafBefore);
		expect(sm.getSessionName()).toBe(nameBefore);
		expect(sm.buildSessionProjection()).toEqual(projBefore);
		expect(sumEntryCost(sm.getEntries())).toBeCloseTo(totalCostBefore, 10);

		// Archive file does not end in .jsonl so session discovery ignores it.
		expect(findMostRecentSession(tempDir, tempDir)).toBe(sessionFile);

		// Archive contains valid JSONL lines and no synthetic cost rollup entries.
		const archivedLines = readFileSync(res!.archiveFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as SessionEntry);
		expect(archivedLines.length).toBe(res!.archivedCount);
		expect(
			archivedLines.some((e) => e.type === "usage" && e.kind === ARCHIVED_SESSION_COST_USAGE_KIND),
		).toBe(false);

		// Idempotent when called again with keep=2.
		expect(sm.archiveOldCompactions(2)).toBeNull();

		// Exact equivalence after reopening from disk.
		const reopened = SessionManager.open(sessionFile, tempDir);
		expect(reopened.getLeafId()).toBe(leafBefore);
		expect(reopened.getSessionName()).toBe(nameBefore);
		expect(reopened.buildSessionProjection()).toEqual(projBefore);
		expect(sumEntryCost(reopened.getEntries())).toBeCloseTo(totalCostBefore, 10);

		// Second rotation merges prior archived_session_total cost without duplicating rollup lines into .archive.
		const u6 = reopened.appendMessage(userMsg("user before c6"));
		reopened.appendMessage(makeCostAssistant("assistant before c6", 0.5));
		reopened.appendCompaction("summary 6", u6, 60_000);
		const totalCostAfter6 = sumEntryCost(reopened.getEntries());
		const projAfter6 = reopened.buildSessionProjection();

		const res2 = reopened.archiveOldCompactions(2);
		expect(res2).not.toBeNull();
		expect(reopened.buildSessionProjection()).toEqual(projAfter6);
		expect(sumEntryCost(reopened.getEntries())).toBeCloseTo(totalCostAfter6, 10);

		const rollupEntries = reopened
			.getEntries()
			.filter((e) => e.type === "usage" && e.kind === ARCHIVED_SESSION_COST_USAGE_KIND);
		expect(rollupEntries.length).toBe(1);

		const archivedLinesAfter2 = readFileSync(res!.archiveFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as SessionEntry);
		expect(archivedLinesAfter2.length).toBe(res!.archivedCount + res2!.archivedCount);
		expect(
			archivedLinesAfter2.some((e) => e.type === "usage" && e.kind === ARCHIVED_SESSION_COST_USAGE_KIND),
		).toBe(false);
	});

	it("auto-archives on SessionManager.open and appendCompaction when PI_ARCHIVE_COMPACTIONS is set", () => {
		const sm = SessionManager.create(tempDir, tempDir);
		for (let c = 1; c <= 4; c++) {
			const uId = sm.appendMessage(userMsg(`u${c}`));
			sm.appendMessage(makeCostAssistant(`a${c}`, 0.2));
			sm.appendCompaction(`s${c}`, uId, 5000);
		}
		const sessionFile = sm.getSessionFile()!;
		const projBefore = sm.buildSessionProjection();
		const costBefore = sumEntryCost(sm.getEntries());

		process.env.PI_ARCHIVE_COMPACTIONS = "2";
		const reopened = SessionManager.open(sessionFile, tempDir);
		expect(existsSync(`${sessionFile}.archive`)).toBe(true);
		expect(reopened.buildSessionProjection()).toEqual(projBefore);
		expect(sumEntryCost(reopened.getEntries())).toBeCloseTo(costBefore, 10);
		expect(reopened.getBranch().filter((e) => e.type === "compaction").length).toBe(2);

		// Appending a 3rd compaction auto-archives immediately on appendCompaction().
		const u5 = reopened.appendMessage(userMsg("u5"));
		reopened.appendMessage(makeCostAssistant("a5", 0.3));
		reopened.appendCompaction("s5", u5, 6000);
		expect(reopened.getBranch().filter((e) => e.type === "compaction").length).toBe(2);
		expect(sumEntryCost(reopened.getEntries())).toBeCloseTo(costBefore + 0.3, 10);
	});

	it("archives a deep 10,000-entry chain in linear O(N) time", () => {
		const sm = SessionManager.create(tempDir, tempDir);
		// Build 10,000 entries cleanly in memory/disk via a deep linear chain with 3 compactions.
		for (let i = 0; i < 4_995; i++) {
			sm.appendMessage(userMsg(`u${i}`));
			sm.appendMessage(makeCostAssistant(`a${i}`, 0.001));
		}
		for (let c = 1; c <= 3; c++) {
			const uId = sm.appendMessage(userMsg(`cu${c}`));
			sm.appendMessage(makeCostAssistant(`ca${c}`, 0.1));
			sm.appendCompaction(`summary ${c}`, uId, 10_000);
		}
		const t0 = performance.now();
		const res = sm.archiveOldCompactions(2);
		const elapsedMs = performance.now() - t0;
		expect(res).not.toBeNull();
		expect(res!.archivedCount).toBeGreaterThan(9_900);
		expect(elapsedMs).toBeLessThan(5_000);
	});

	it("preserves cumulative system tool loadout, removed tools, and codemode-store across archiving", () => {
		const sm = SessionManager.create(tempDir, tempDir);
		const makeTools = (names: string[]) =>
			names.map((name) => ({ name, description: name, parameters: Type.Object({}) }));

		sm.appendMessage({
			role: "system",
			content: "initial system prompt",
			toolsAdded: makeTools(["read", "bash", "edit", "write", "ext_removed", "codemode"]),
			timestamp: Date.now(),
		});
		sm.appendMessage({
			role: "system",
			content: "",
			toolsRemoved: makeTools(["ext_removed"]),
			timestamp: Date.now(),
		});
		sm.appendCustomEntry("codemode-store", { set: { a: 1, b: 2 }, delete: [] });
		sm.appendCustomEntry("codemode-store", { set: { b: 20, c: "ok" }, delete: ["a"] });
		sm.appendCustomEntry("custom-ext-state", { version: 7 });

		for (let c = 1; c <= 4; c++) {
			const uId = sm.appendMessage(userMsg(`u${c}`));
			sm.appendMessage(makeCostAssistant(`a${c}`, 0.1));
			sm.appendCompaction(`summary ${c}`, uId, 5000 * c);
		}
		// Post-compaction delta touching only codemode (simulating a Pi upgrade path change).
		sm.appendMessage({
			role: "system",
			content: "",
			toolsRemoved: makeTools(["codemode"]),
			toolsAdded: makeTools(["codemode"]),
			timestamp: Date.now(),
		});

		const sessionFile = sm.getSessionFile()!;
		const projBefore = sm.buildSessionProjection();
		const res = sm.archiveOldCompactions(2);
		expect(res).not.toBeNull();

		const reopened = SessionManager.open(sessionFile, tempDir);
		expect(reopened.buildSessionProjection()).toEqual(projBefore);

		// Even replaying ONLY raw role:"system" messages (without compaction.systemMessage)
		// must still yield the full tool loadout and keep ext_removed in toolsRemoved.
		const rawSystemMsgs = reopened
			.getBranch()
			.flatMap((e) => (e.type === "message" && e.message.role === "system" ? [e.message] : []));
		expect(getCurrentTools(rawSystemMsgs).map((t) => t.name).sort()).toEqual([
			"bash",
			"codemode",
			"edit",
			"read",
			"write",
		]);
		const allRemoved = rawSystemMsgs.flatMap((m) => (m.toolsRemoved ?? []).map((t) => t.name));
		expect(allRemoved).toContain("ext_removed");

		// Merged codemode-store and latest custom extension entry survive archiving.
		const customEntries = reopened.getBranch().filter((e) => e.type === "custom");
		const storeEntry = customEntries.find((e) => e.customType === "codemode-store");
		expect(storeEntry?.data).toEqual({ set: { b: 20, c: "ok" }, delete: [] });
		const extEntry = customEntries.find((e) => e.customType === "custom-ext-state");
		expect(extEntry?.data).toEqual({ version: 7 });
	});
});
