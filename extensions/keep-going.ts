// keep-going: a session that was told to keep working does not sit dead.
//
// In the sessions named in ~/.pi/agent/keep-going.sessions (one session id a
// line) and no others:
//
//   - after a turn that ended on a transient provider error (such as a timeout
//     or content_filter): sends a message asking the agent to resume, after
//     20 s, then 1, 3, 10, 30 and 60 minutes if the errors go on; then it
//     stops trying. Payload-too-large errors (HTTP 413 / 8 MB body limit) are
//     not retried because appending another user message only enlarges the
//     request;
//   - after a turn that ended normally, with no word from the user for 20
//     minutes: sends a nudge to carry on with work that needs no decision
//     from the user; again after 45 and 90 more minutes; then it stops.
//
// Anything the user types resets both counts and cancels a pending message.
// A turn the user aborted (Escape) is left alone. Every message it sends
// says it is automatic. What it did is logged to ~/.pi/agent/keep-going.log.
//
// Two switches, each a file whose presence is checked every time:
//   ~/.pi/agent/keep-going.no-nudges   the nudges after a normal end are off;
//                                      the retries after an error stay on;
//   ~/.pi/agent/keep-going.off         everything is off, at once.
// Removing a session's line from keep-going.sessions also turns it off there.
//
// To install, copy this file to ~/.pi/agent/extensions/keep-going.ts and run
// /reload. Tests: node test-keep-going.mjs.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// KEEP_GOING_DIR points the extension at a scratch directory (used by tests).
const AGENT = process.env.KEEP_GOING_DIR ?? join(homedir(), ".pi", "agent");
const SESSIONS = join(AGENT, "keep-going.sessions");
const OFF = join(AGENT, "keep-going.off");
const NO_NUDGES = join(AGENT, "keep-going.no-nudges");
const LOG = join(AGENT, "keep-going.log");
const VERSION = 3; // 3: skip retries on HTTP 413 / payload-too-large errors
const ERROR_DELAYS_S = [20, 60, 180, 600, 1800, 3600];
const IDLE_DELAYS_S = [20 * 60, 45 * 60, 90 * 60];

const PAYLOAD_TOO_LARGE_RE =
  /\b413\b|payload[_\s-]*too[_\s-]*large|request entity too large|content too large|body exceeded|total text input size exceeds|exceeds\s+\d+\s*mb/i;

export function isPermanentSizeError(status: number | undefined, errorMessage: string): boolean {
  return status === 413 || PAYLOAD_TOO_LARGE_RE.test(errorMessage);
}

function log(line: string) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // A log that cannot be written must not stop the session.
  }
}

function there(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function optedIn(ctx: ExtensionContext): boolean {
  try {
    if (existsSync(OFF) || !existsSync(SESSIONS)) return false;
    const id = ctx.sessionManager.getSessionId();
    return readFileSync(SESSIONS, "utf-8")
      .split("\n")
      .map((l) => l.trim())
      .includes(id);
  } catch {
    return false;
  }
}

export default function (pi: ExtensionAPI) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastStop: string | undefined;
  let lastError = "";
  let lastStatus: number | undefined;
  let errors = 0;
  let nudges = 0;

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const updateUiStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI || typeof ctx.ui?.setStatus !== "function") return;
    if (optedIn(ctx)) {
      ctx.ui.setStatus("keep-going", there(NO_NUDGES) ? "keep-going:on(no-nudges)" : "keep-going:on");
    } else {
      ctx.ui.setStatus("keep-going", undefined);
    }
  };

  // One line per start or reload, so that a later look at the log can tell
  // which code a session runs and what the switches were.
  pi.on("session_start", async (event, ctx) => {
    let id = "?";
    try {
      id = ctx.sessionManager.getSessionId();
    } catch {
      // The line is still worth writing without the id.
    }
    updateUiStatus(ctx);
    log(
      `loaded version ${VERSION} (${event.reason}) in session ${id}: ` +
        `${optedIn(ctx) ? "retries after an error are on" : "not active here"}; ` +
        `off file ${there(OFF) ? "present" : "absent"}; ` +
        `nudges ${there(NO_NUDGES) ? "off (keep-going.no-nudges)" : "on"}`,
    );
  });

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("keep-going", {
      description: "Show or toggle keep-going auto-resume for this session (on|off|status)",
      handler: async (args, ctx) => {
        const sub = (args ?? "").trim().toLowerCase() || "status";
        const id = ctx.sessionManager.getSessionId();
        const readIds = () =>
          existsSync(SESSIONS)
            ? readFileSync(SESSIONS, "utf-8")
                .split("\n")
                .map((l) => l.trim())
                .filter(Boolean)
            : [];
        if (sub === "on") {
          mkdirSync(AGENT, { recursive: true });
          const ids = readIds();
          if (!ids.includes(id)) {
            ids.push(id);
            writeFileSync(SESSIONS, `${ids.join("\n")}\n`, "utf-8");
          }
          updateUiStatus(ctx);
          if (ctx.hasUI) ctx.ui.notify(`keep-going: enabled for session ${id}`, "info");
        } else if (sub === "off") {
          cancel();
          if (existsSync(SESSIONS)) {
            const ids = readIds().filter((x) => x !== id);
            writeFileSync(SESSIONS, ids.length ? `${ids.join("\n")}\n` : "", "utf-8");
          }
          updateUiStatus(ctx);
          if (ctx.hasUI) ctx.ui.notify(`keep-going: disabled for session ${id}`, "info");
        } else {
          const active = optedIn(ctx);
          const msg =
            `keep-going (${id}): ${active ? "ACTIVE" : "inactive"}` +
            ` · global off=${there(OFF) ? "yes" : "no"}` +
            ` · nudges=${there(NO_NUDGES) ? "off" : "on"}` +
            ` (use /keep-going on|off)`;
          if (ctx.hasUI) ctx.ui.notify(msg, "info");
        }
      },
    });
  }

  pi.on("input", async (event) => {
    if (event.source !== "extension") {
      cancel();
      errors = 0;
      nudges = 0;
    }
  });

  pi.on("agent_start", async () => {
    cancel();
    lastStatus = undefined;
  });

  pi.on("before_provider_request", () => {
    lastStatus = undefined;
    return undefined;
  });

  pi.on("after_provider_response", (event) => {
    lastStatus = (event as { status?: number }).status;
  });

  pi.on("agent_end", async (event) => {
    lastStop = undefined;
    lastError = "";
    for (const m of event.messages) {
      const a = m as { role?: string; stopReason?: string; errorMessage?: string };
      if (a.role === "assistant") {
        lastStop = a.stopReason;
        lastError = a.errorMessage ?? "";
      }
    }
    if (lastStop && lastStop !== "error") errors = 0;
  });

  pi.on("agent_settled", async (event, ctx) => {
    cancel();
    if (event.aborted || lastStop === "aborted" || !optedIn(ctx)) return;
    let delay: number;
    let text: string;
    if (lastStop === "error") {
      if (isPermanentSizeError(lastStatus, lastError)) {
        const detail = `${lastStatus ? `HTTP ${lastStatus}, ` : ""}"${lastError.slice(0, 200)}"`;
        log(
          `skipped retry: request exceeded provider payload size limit (${detail}) — ` +
            `appending a retry message cannot shrink the request; compact or trim context first`,
        );
        if (ctx.hasUI) {
          ctx.ui.notify(
            "keep-going: paused retries after payload-too-large error (compact or trim context first)",
            "warning",
          );
        }
        return;
      }
      if (errors >= ERROR_DELAYS_S.length) {
        log(`gave up after ${errors} errors in a row: ${lastError}`);
        return;
      }
      delay = ERROR_DELAYS_S[errors];
      text =
        `[keep-going, automatic: the user did not write this] Your last turn ended on a provider error ` +
        `("${lastError.slice(0, 200)}") and nothing has run since. Resume the work where it stopped. ` +
        `If the same step fails again, take a smaller or different step.`;
    } else if (lastStop === "stop") {
      if (there(NO_NUDGES) || nudges >= IDLE_DELAYS_S.length) return;
      delay = IDLE_DELAYS_S[nudges];
      text =
        `[keep-going, automatic: the user did not write this] ${Math.round(delay / 60)} minutes have passed since ` +
        `your turn ended and the user has not written. If work remains that needs no decision from the user, carry on ` +
        `with it now and say what you assumed. If you are blocked on their answer, reply with one line saying so.`;
    } else {
      return;
    }
    const kind = lastStop;
    timer = setTimeout(() => {
      timer = undefined;
      try {
        if (!optedIn(ctx) || !ctx.isIdle() || ctx.hasPendingMessages()) return;
        // A switch set while the message waited is obeyed too.
        if (kind !== "error" && there(NO_NUDGES)) return;
        if (kind === "error") errors += 1;
        else nudges += 1;
        log(`sent after ${kind} (errors ${errors}, nudges ${nudges})`);
        pi.sendUserMessage(text);
      } catch (e) {
        log(`could not send: ${e}`);
      }
    }, delay * 1000);
  });

  pi.on("session_shutdown", async () => {
    cancel();
  });
}
