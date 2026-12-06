// Version: 2026-12-06.3
// Single-row status bar with live minute clock (replacing token/cache clutter)
// and per-event timestamps for Pi's TUI.
//
// - Replaces the default footer via `ctx.ui.setFooter(...)` with one compact
//   row: live `YYYY-MM-DD HH:MM TZ` clock, session cost, context %, think/tools
//   state, and model/thinking (removing ↑input, ↓output, R cache-read,
//   W cache-write, and CH cache-hit%).
// - Ticks once per minute (aligned to the top of each minute) and scopes each
//   clock redraw to the footer component alone (`tui.requestComponentRender`,
//   falling back to targeted `renderCache` eviction + `requestViewRender` on
//   older `TuiAltScreen` builds, or `tui.requestRender()` on inline/stock Pi)
//   so long transcripts are never walked on clock ticks.
// - Caches both session cost and `ctx.getContextUsage()` by
//   (sessionId, leafId, entryCount, model) so scrolling and clock ticks stay
//   O(1) instead of scanning the session on every frame.
// - Shows `think:{expanded,collapsed} • tools:{expanded,collapsed}` using
//   `ctx.ui.getThinkingExpanded()` (johnservil/pi) with a cheap mtime-gated
//   fallback to `settings.json`'s `hideThinkingBlock` on stock Pi.
// - Stamps user messages, assistant replies, custom messages, and summaries
//   via Pi's official `registerMarkdownTransformer` API (zero monkey-patching;
//   compatible with `quiet-transcript.ts` and `keep-scrollback.ts`).
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ContextUsage, ExtensionAPI, ExtensionContext, MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const MAX_LIVE_CACHE = 512;

const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);

const TZ_FORMATTER = (() => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZoneName: "short" });
  } catch {
    return undefined;
  }
})();
let cachedTzHourKey = -1;
let cachedTzValue = "UTC";

function tzLabel(d: Date): string {
  const hourKey = Math.floor(d.getTime() / 3_600_000);
  if (hourKey === cachedTzHourKey) return cachedTzValue;
  if (!TZ_FORMATTER) return "UTC";
  try {
    const parts = TZ_FORMATTER.formatToParts(d);
    const label = parts.find((p) => p.type === "timeZoneName")?.value ?? "UTC";
    cachedTzHourKey = hourKey;
    cachedTzValue = label;
    return label;
  } catch {
    return "UTC";
  }
}

function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatTime(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatClockTime(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatClock(d: Date): string {
  return `${formatDate(d)} ${formatClockTime(d)} ${tzLabel(d)}`;
}

function formatEventStamp(d: Date, now: Date): string {
  if (formatDate(d) === formatDate(now)) {
    return formatTime(d);
  }
  return `${formatDate(d)} ${formatTime(d)}`;
}

// Block-level Markdown constructs whose opening syntax must stay at column 0.
const BLOCK_START = /^(?: {0,3}(?:#{1,6}(?:\s|$)|>|[-*+]\s|\d+[.)]\s|```|~~~|(?:\* *){3,}$|(?:_ *){3,}$|(?:- *){3,}$)|\|)/;

function formatTokens(count: number): string {
  if (count < 1000) return `${count}`;
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function parseTimestamp(raw: string | number | undefined): Date | undefined {
  if (raw === undefined) return undefined;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function settingsJsonPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "settings.json");
}

function readHideThinkingFromSettings(path: string, lastMtimeMs: number): { mtimeMs: number; hidden: boolean | undefined } {
  try {
    const st = statSync(path);
    if (st.mtimeMs === lastMtimeMs) return { mtimeMs: lastMtimeMs, hidden: undefined };
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { hideThinkingBlock?: unknown };
    return {
      mtimeMs: st.mtimeMs,
      hidden: typeof parsed.hideThinkingBlock === "boolean" ? parsed.hideThinkingBlock : false,
    };
  } catch {
    return { mtimeMs: lastMtimeMs, hidden: undefined };
  }
}

export default function (pi: ExtensionAPI) {
  let timestampsEnabled = true;

  // Timestamps captured from live `message_start` events (epoch ms).
  const latestByRole = new Map<string, number>();
  // Frozen timestamp for the currently streaming assistant message.
  let streamingAssistantTs: number | undefined;
  // Frozen timestamps for live messages across terminal resizes (until persisted/reloaded).
  const liveCache = new Map<string, number>();

  function rememberLive(key: string, ts: number): void {
    if (liveCache.size >= MAX_LIVE_CACHE) {
      const oldest = liveCache.keys().next().value;
      if (oldest !== undefined) liveCache.delete(oldest);
    }
    liveCache.set(key, ts);
  }

  function cacheKey(context: MarkdownTransformContext, markdown: string): string {
    return `${context.messageType}\0${markdown.length}\0${markdown.slice(0, 160)}`;
  }

  function resolveTimestamp(context: MarkdownTransformContext, markdown: string): Date {
    const persisted = parseTimestamp(context.timestamp);
    if (persisted) return persisted;

    if (context.messageType === "assistant" && context.isStreaming) {
      if (streamingAssistantTs === undefined) {
        streamingAssistantTs = latestByRole.get("assistant") ?? Date.now();
      }
      return new Date(streamingAssistantTs);
    }

    const key = cacheKey(context, markdown);
    const cached = liveCache.get(key);
    if (cached !== undefined) return new Date(cached);

    let ts: number;
    if (context.messageType === "assistant" && streamingAssistantTs !== undefined) {
      ts = streamingAssistantTs;
      streamingAssistantTs = undefined;
    } else {
      ts = latestByRole.get(context.messageType) ?? Date.now();
    }
    rememberLive(key, ts);
    return new Date(ts);
  }

  function installFooter(ctx: ExtensionContext): void {
    ctx.ui.setFooter((tui, theme, footerData) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      // Cache session stats so scrolling, streaming, and clock ticks never
      // re-walk the entire session history on every new entry.
      let cachedSessionId: string | undefined;
      let cachedLeaf: string | null | undefined;
      let cachedEntryCount = -1;
      let cachedModelKey: string | undefined;
      let cachedCost = 0;
      let cachedScannedCount = 0;
      let cachedFirstScannedEntry: unknown;
      let cachedLastScannedEntry: unknown;
      let cachedUsage: ContextUsage | undefined;

      // Fallback thinking-visibility tracker for stock Pi builds lacking `ctx.ui.getThinkingExpanded()`.
      const uiWithThinking = ctx.ui as typeof ctx.ui & { getThinkingExpanded?: () => boolean };
      const settingsPath = settingsJsonPath();
      let settingsMtimeMs = -1;
      let fallbackThinkingExpanded: boolean | undefined;

      const refreshFallbackThinking = () => {
        if (typeof uiWithThinking.getThinkingExpanded === "function") return;
        const next = readHideThinkingFromSettings(settingsPath, settingsMtimeMs);
        settingsMtimeMs = next.mtimeMs;
        if (next.hidden !== undefined) {
          fallbackThinkingExpanded = !next.hidden;
        }
      };
      refreshFallbackThinking();

      const requestFooterRender = () => {
        const targeted = tui as typeof tui & {
          requestComponentRender?: (component: unknown) => void;
          requestViewRender?: () => void;
          currentLayout?: { renderCache?: Map<unknown, unknown> };
        };
        if (typeof targeted.requestComponentRender === "function") {
          targeted.requestComponentRender(footerComponent);
          return;
        }
        const cache = targeted.currentLayout?.renderCache;
        if (typeof targeted.requestViewRender === "function" && cache instanceof Map) {
          let evicted = false;
          for (const comp of cache.keys()) {
            if (
              comp === footerComponent ||
              (comp &&
                typeof comp === "object" &&
                "children" in comp &&
                Array.isArray((comp as { children: unknown[] }).children) &&
                (comp as { children: unknown[] }).children.includes(footerComponent))
            ) {
              cache.delete(comp);
              evicted = true;
            }
          }
          if (evicted) {
            targeted.requestViewRender();
            return;
          }
        }
        tui.requestRender();
      };

      const scheduleTick = () => {
        const delay = Math.max(50, 60_000 - (Date.now() % 60_000));
        timer = setTimeout(() => {
          refreshFallbackThinking();
          requestFooterRender();
          scheduleTick();
        }, delay);
        if (typeof timer === "object" && "unref" in timer) {
          timer.unref();
        }
      };

      const unsubBranch = footerData.onBranchChange(() => {
        cachedLeaf = undefined;
        cachedEntryCount = -1;
        requestFooterRender();
      });

      function entryCost(entry: unknown): number {
        const e = entry as {
          type: string;
          usage?: { cost?: { total?: number } };
          message?: { role?: string; usage?: { cost?: { total?: number } } };
        };
        if (e.type === "usage") {
          return e.usage?.cost?.total ?? 0;
        }
        if (e.type === "message" && e.message?.role === "assistant") {
          const msg = e.message as AssistantMessage;
          return msg.usage?.cost?.total ?? 0;
        }
        if (e.type === "message" && e.message?.role === "toolResult" && e.message.usage) {
          return e.message.usage.cost?.total ?? 0;
        }
        if ((e.type === "branch_summary" || e.type === "compaction") && e.usage) {
          return e.usage.cost?.total ?? 0;
        }
        return 0;
      }

      function getSessionSnapshot(): { cost: number; usage: ContextUsage | undefined } {
        const sm = ctx.sessionManager as typeof ctx.sessionManager & {
          getSessionId?: () => string;
          getEntryCount?: () => number;
        };
        const sessionId = typeof sm.getSessionId === "function" ? sm.getSessionId() : "";
        const leaf = sm.getLeafId();
        const entryCount = typeof sm.getEntryCount === "function" ? sm.getEntryCount() : -1;
        const modelKey = ctx.model ? `${ctx.model.provider ?? ""}/${ctx.model.id}:${ctx.model.contextWindow ?? 0}` : "";

        if (
          sessionId === cachedSessionId &&
          leaf === cachedLeaf &&
          entryCount === cachedEntryCount &&
          modelKey === cachedModelKey
        ) {
          return { cost: cachedCost, usage: cachedUsage };
        }

        if (sessionId !== cachedSessionId || leaf !== cachedLeaf || entryCount !== cachedEntryCount) {
          const entries = sm.getEntries();
          const canResume =
            sessionId === cachedSessionId &&
            cachedScannedCount > 0 &&
            entries.length >= cachedScannedCount &&
            entries[0] === cachedFirstScannedEntry &&
            entries[cachedScannedCount - 1] === cachedLastScannedEntry;
          let total = canResume ? cachedCost : 0;
          const start = canResume ? cachedScannedCount : 0;
          for (let i = start; i < entries.length; i++) {
            total += entryCost(entries[i]);
          }
          cachedCost = total;
          cachedScannedCount = entries.length;
          cachedFirstScannedEntry = entries.length > 0 ? entries[0] : undefined;
          cachedLastScannedEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
        }

        cachedUsage = ctx.getContextUsage();
        cachedSessionId = sessionId;
        cachedLeaf = leaf;
        cachedEntryCount = entryCount;
        cachedModelKey = modelKey;
        return { cost: cachedCost, usage: cachedUsage };
      }

      function thinkingExpandedState(): boolean | undefined {
        if (typeof uiWithThinking.getThinkingExpanded === "function") {
          return uiWithThinking.getThinkingExpanded();
        }
        return fallbackThinkingExpanded;
      }

      const footerComponent = {
        dispose() {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          unsubBranch();
        },
        invalidate() {},
        render(width: number): string[] {
          const clock = formatClock(new Date());
          const { cost, usage } = getSessionSnapshot();
          const ctxWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
          const pctVal = usage?.percent ?? 0;
          const pctLabel =
            usage && usage.percent !== null
              ? `${pctVal.toFixed(1)}%/${formatTokens(ctxWindow)}`
              : `?/${formatTokens(ctxWindow)}`;
          const pctStyled =
            pctVal > 90
              ? theme.fg("error", pctLabel)
              : pctVal > 70
                ? theme.fg("warning", pctLabel)
                : theme.fg("dim", pctLabel);

          const leftParts = [theme.fg("dim", clock)];
          if (cost > 0) leftParts.push(theme.fg("dim", `$${cost.toFixed(3)}`));
          leftParts.push(pctStyled);
          let left = leftParts.join("  ");
          if (visibleWidth(left) > width) {
            left = truncateToWidth(left, width, "...");
          }

          const modelId = ctx.model?.id || "no-model";
          let rightText = modelId;
          if (ctx.model?.reasoning) {
            const level = pi.getThinkingLevel() || "off";
            rightText = level === "off" ? `${modelId} • thinking off` : `${modelId} • ${level}`;
          }
          const right = theme.fg("dim", rightText);

          const leftW = visibleWidth(left);
          const rightW = visibleWidth(right);
          const gap = width - leftW - rightW;

          let row: string;
          if (gap >= 2) {
            const thinkState = thinkingExpandedState();
            const thinkBadge = thinkState === undefined ? undefined : thinkState ? "think:expanded" : "think:collapsed";
            const toolsBadge = ctx.ui.getToolsExpanded() ? "tools:expanded" : "tools:collapsed";
            const fullMiddle = thinkBadge ? `  ${thinkBadge} • ${toolsBadge}  ` : `  ${toolsBadge}  `;
            const compactMiddle = `  ${toolsBadge}  `;
            const middlePlain = gap >= fullMiddle.length ? fullMiddle : gap >= compactMiddle.length ? compactMiddle : "";
            if (middlePlain) {
              const padL = Math.floor((gap - middlePlain.length) / 2);
              const padR = gap - middlePlain.length - padL;
              row = left + " ".repeat(padL) + theme.fg("dim", middlePlain) + " ".repeat(padR) + right;
            } else {
              row = left + " ".repeat(gap) + right;
            }
          } else {
            const avail = width - leftW - 2;
            if (avail > 0) {
              const truncRight = truncateToWidth(right, avail, "");
              const pad = " ".repeat(Math.max(0, width - leftW - visibleWidth(truncRight)));
              row = left + pad + truncRight;
            } else {
              row = left;
            }
          }

          const lines = [row];
          const statuses = footerData.getExtensionStatuses();
          if (statuses.size > 0) {
            const statusText = Array.from(statuses.entries())
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([, text]) => text.replace(/[\r\n\t]+/g, " ").trim())
              .filter(Boolean)
              .join(" ");
            if (statusText) {
              lines.push(truncateToWidth(statusText, width, theme.fg("dim", "...")));
            }
          }
          return lines;
        },
      };

      scheduleTick();
      return footerComponent;
    });
  }

  pi.registerMarkdownTransformer(
    (markdown, context) => {
      if (!timestampsEnabled || !markdown.trim()) return markdown;
      const d = resolveTimestamp(context, markdown);
      const stamp = formatEventStamp(d, new Date());
      const trimmed = markdown.trimStart();
      if (BLOCK_START.test(trimmed)) {
        return `*${stamp}*\n${markdown}`;
      }
      return `*${stamp}* ${markdown}`;
    },
    { messageTypes: ["user", "assistant", "custom", "summary"] },
  );

  pi.on("message_start", (event) => {
    const msg = event.message as { role?: string; timestamp?: number } | undefined;
    if (!msg?.role) return;
    const ts = typeof msg.timestamp === "number" ? msg.timestamp : Date.now();
    latestByRole.set(msg.role, ts);
    if (msg.role === "assistant") {
      streamingAssistantTs = ts;
    }
  });

  pi.on("message_end", (event) => {
    const msg = event.message as { role?: string } | undefined;
    if (msg?.role === "assistant") {
      streamingAssistantTs = undefined;
    }
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setStatus("clock", undefined);
    installFooter(ctx);
  });

  pi.on("session_shutdown", () => {
    latestByRole.clear();
    liveCache.clear();
    streamingAssistantTs = undefined;
  });

  pi.registerCommand("timestamps", {
    description: "Toggle event timestamps in the transcript (on/off)",
    handler: async (_args, ctx) => {
      timestampsEnabled = !timestampsEnabled;
      ctx.ui.notify(`Event timestamps: ${timestampsEnabled ? "on" : "off"}`, "info");
    },
  });
}
