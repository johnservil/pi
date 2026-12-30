#!/bin/sh
# Makes a pi harness cheaper to run, by guards that act when the agent forgets:
#   1. the one-hour prompt cache (PI_CACHE_RETENTION=long);
#   2. long tool output is saved to a file and only its head and tail enter the
#      context (everything in the context is paid for again on every later call);
#   3. pi shows a notice at each large cache miss, so the user sees one happen.
# Commands have no time limit. A limit kills real work and makes the agent poll, and with the one-hour cache
# it saves nothing we could measure. Run long work in the background and have it announce its end (README).
# Run once per machine and user, then restart pi:   sh pi-thrift-setup.sh
set -eu
DIR=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
mkdir -p "$DIR/extensions"
cat > "$DIR/extensions/thrift.ts" <<'EOF'
// Keeps long tool output out of the context (pi-thrift-setup.sh). To let one command's
// output through: put the words "thrift: full-output" in a shell comment in the command.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_CHARS = 12_000;
const KEEP_LINES = 60;

export default function (pi: ExtensionAPI) {
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "bash" && event.toolName !== "grep") return undefined;
		const command = String((event.input as { command?: unknown }).command ?? "");
		if (command.includes("thrift: full-output")) return undefined;
		const text = event.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
		if (text.length <= MAX_CHARS) return undefined;
		const dir = join(homedir(), ".pi", "agent", "tool-output");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${event.toolCallId.replace(/[^A-Za-z0-9_-]/g, "_")}.txt`);
		writeFileSync(file, text);
		const lines = text.split("\n");
		const clip = (l: string) => (l.length > 300 ? `${l.slice(0, 300)}…` : l);
		const head = lines.slice(0, KEEP_LINES).map(clip);
		const tail = lines.length > 2 * KEEP_LINES ? lines.slice(-KEEP_LINES).map(clip) : lines.slice(KEEP_LINES).map(clip);
		const note = `[thrift: ${lines.length} lines, ${text.length} characters; the first and last ${KEEP_LINES} lines are shown, the whole output is in ${file}. Ask for less (grep, tail, cut) rather than reading it all.]`;
		return { content: [{ type: "text", text: [...head, note, ...tail].join("\n") }] };
	});
}
EOF
# pi shows each large cache miss to the user.
python3 - "$DIR/settings.json" <<'EOF'
import json, os, sys
path = sys.argv[1]
settings = json.load(open(path)) if os.path.exists(path) else {}
settings["showCacheMissNotices"] = True
settings["cacheWarming"] = "idle"  # keep the cache warm between runs: a refresh costs a cache read, a miss the whole context
json.dump(settings, open(path, "w"), indent=2)
EOF
# The one-hour cache, for every shell pi may start from (including creating ~/.zshrc on fresh macOS/zsh accounts).
if [ "$(basename "${SHELL:-}")" = "zsh" ] || [ "$(uname -s)" = "Darwin" ]; then
	[ -f "$HOME/.zshrc" ] || : > "$HOME/.zshrc"
fi
for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
	[ -f "$rc" ] || [ "$rc" = "$HOME/.profile" ] || continue
	grep -q "PI_CACHE_RETENTION" "$rc" 2>/dev/null || printf '\n# pi: the one-hour prompt cache (pi-thrift-setup.sh)\nexport PI_CACHE_RETENTION=long\n' >> "$rc"
done
echo "pi-thrift: installed in $DIR. Restart pi from a new shell (so PI_CACHE_RETENTION=long is set)."
