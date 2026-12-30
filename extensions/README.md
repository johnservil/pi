# Extensions that go with this fork

Self-contained extensions and setup scripts for Pi's coding-agent harness (`johnservil/pi`). The fork does not load them automatically — run `extensions/setup.sh` or copy individual files into `~/.pi/agent/extensions/` and restart Pi (or run `/reload`).

## Quick install (builds this fork + installs & configures extensions)

Needs `git`, `node`, `npm`, and `python3`. Uses only this public repository.

```sh
# NanoGPT only (https://nano-gpt.com/):
curl -fsSL https://raw.githubusercontent.com/johnservil/pi/main/extensions/setup.sh | sh -s -- --provider nanogpt

# OpenRouter only (https://openrouter.ai/):
curl -fsSL https://raw.githubusercontent.com/johnservil/pi/main/extensions/setup.sh | sh -s -- --provider openrouter

# Both NanoGPT and OpenRouter:
curl -fsSL https://raw.githubusercontent.com/johnservil/pi/main/extensions/setup.sh | sh -s -- --provider both
```

Or from a local checkout:

```sh
git clone https://github.com/johnservil/pi.git
cd pi
sh extensions/setup.sh --provider nanogpt
```

Re-run later with `--plugins-only` to refresh extensions and defaults without rebuilding Pi. Paths can be overridden with `PI_REPO_DIR`, `BIN_DIR`, and `PI_CODING_AGENT_DIR`.

## Included extensions

### Compaction, context thrift & payload guards
- **`pi-autocompact-setup.sh` (`autocompact.ts`):** Automatically asks the agent to write handoff notes before compacting when context passes 2/3 of the model window or 6 MB of outgoing JSON bytes, recovers from HTTP 413 `payload_too_large`, and resumes after compaction (`PI_AUTOCOMPACT_FRACTION`, `PI_AUTOCOMPACT_TOKENS`, `PI_AUTOCOMPACT_BYTES`).
- **`pi-thrift-setup.sh` (`thrift.ts`):** Saves oversized `bash`/`grep` outputs to `~/.pi/agent/tool-output/` while keeping head and tail in context; enables `PI_CACHE_RETENTION=long`, `showCacheMissNotices`, and idle `cacheWarming`.
- **`image-budget.ts`:** Bounds total base64 image payload bytes carried across turns so large screenshots/images cannot trigger HTTP 413 errors.
- **`no-giant-write.ts`:** Enforces safe per-call payload limits on `write`/`edit` (preventing SSE stream stalls) and registers `append_file` for chunked creation of large files.

### Execution safety, concurrency & recovery
- **`bg-jobs.ts`:** Event-driven, restart-safe detached background jobs (`bg_spawn`, `bg_status`, `bg_cancel`) with wake-on-exit notifications, full descendant process-tree cancellation verified against survivors, live process-tree CPU%/state health snapshots, **non-destructive auto-backgrounding of silent foreground `bash` calls** (`PI_BG_AUTO_SILENCE_S`, default `150s`, opt-out `# bg-jobs: stay-fg` — never kills, promotes live to a `bg-jobs` handle with health snapshot), optional non-destructive `stallAfterSeconds` wake on `bg_spawn`, and a guard against `sleep > 10s` polling loops.
- **`event-wake.ts`:** Zero-idle-token wake on GitHub assignments/comments/PR reviews (ETag `If-None-Match` / `304 Not Modified`) and local completion files (`fs.watch`), inactive until configured via `~/.pi/agent/event-wake.json`.
- **`tool-order.ts`:** Dependency-orders parallel tool calls safely (overlapping independent reads/edits while serializing same-file hazards and write→bash chains).
- **`turn-guard.ts`:** Cuts leaked fake `user`/`model` turn boundaries in Gemini replies before any invented tool call can execute.
- **`keep-going.ts`:** Auto-resumes opt-in autonomous sessions (`/keep-going on|off|status`, persisted in `~/.pi/agent/keep-going.sessions`, surfaced in the UI status bar when active) on transient provider errors while skipping non-retryable HTTP 413 errors.
- **`empty-stop-guard.ts`:** Recovers cleanly if a model ends a turn with an empty response.
- **`runaway-guard.ts`:** Aborts runaway whitespace/malformed tool-call loops mid-stream and truncates oversized rejected-argument error payloads.

### Themes (`extensions/themes/`, installed into `~/.pi/agent/themes/`)
- **`solarized-dark.json`** and **`solarized-light.json`:** Ethan Schoonover's Solarized palette for Pi (all strict schema tokens + HTML export backgrounds). Choose via `/settings` → **Theme** (or automatic light/dark switching with `"theme": "solarized-light/solarized-dark"` or `pi --use-theme solarized-light/solarized-dark`).

### Model providers & transport
- **`nanogpt.ts`:** First-class [NanoGPT](https://nano-gpt.com/) provider (`NANOGPT_API_KEY`) with live catalog refresh (`/api/v1/models?detailed=true`), native Anthropic Messages API (`https://api.nano-gpt.com/api`, 1-hour prompt caching + adaptive thinking) for `anthropic/*` Claude models, OpenAI Chat Completions (`https://api.nano-gpt.com/api/v1`) with reasoning effort mapping for all other models, and transparent 5:1 gzip upload compression on >= 4 KiB JSON POST bodies.
- **`openrouter-latest.ts`:** Refreshes OpenRouter's live model catalog during Pi's normal model refresh.
- **`openrouter-gzip.ts`:** Gzip-compresses >= 4 KiB JSON POST bodies sent to `openrouter.ai`.
- **`pi-openrouter-neon-setup.sh`:** Pins Gemini Neon on OpenRouter to `google-ai-studio` (`allow_fallbacks: false`) in `models.json`.

### Interactive TUI
- **`clock-timestamps.ts`:** Compact single-row status bar (live clock, session cost, context %, thinking/tools state, model/effort) plus message timestamps (`/timestamps`).
- **`keep-scrollback.ts`:** Preserves earlier transcript entries across compactions in the terminal view (`/scrollback N|all`).
- **`quiet-transcript.ts`:** Replaces collapsed thinking and tool blocks with compact inline `[think...]` / `[tool...]` markers.

## Tests

```sh
for t in extensions/test-*.mjs; do node "$t" || node --test "$t"; done
```
