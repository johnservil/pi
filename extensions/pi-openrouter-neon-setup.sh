#!/bin/sh
# Pins Gemini Neon on OpenRouter strictly to Google AI Studio (`google-ai-studio`),
# with `allow_fallbacks: false` so any outage fails loudly instead of silently
# falling back to `google-vertex/global` (typically slower throughput p50).
#
# Usage:
#   sh pi-openrouter-neon-setup.sh
#   sh pi-openrouter-neon-setup.sh --fork-session /path/to/session.jsonl
#
# Run once per machine and user, then RESTART pi (`/reload` does not reload models.json).
# If resuming an older Vertex session returns HTTP 400 ("encrypted reasoning or compaction
# content that can only be processed by ... google-vertex/global"), either start a new
# session or pass `--fork-session <session.jsonl>` to create a clean sibling fork with
# provider-bound thinking signatures stripped (the original session file is untouched).
set -eu
DIR=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}

FORK_SRC=""
if [ "${1:-}" = "--fork-session" ]; then
	if [ "$#" -ne 2 ] || [ -z "${2:-}" ]; then
		echo "usage: $0 [--fork-session <session.jsonl>]" >&2
		exit 2
	fi
	FORK_SRC="$2"
elif [ "$#" -gt 0 ]; then
	echo "usage: $0 [--fork-session <session.jsonl>]" >&2
	exit 2
fi

mkdir -p "$DIR"
python3 - "$DIR/models.json" <<'EOF'
import json, os, sys

path = sys.argv[1]
if os.path.exists(path):
    with open(path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
else:
    cfg = {"$schema": "https://pi.dev/schemas/models.schema.json"}

providers = cfg.setdefault("providers", {})
openrouter = providers.setdefault("openrouter", {})
overrides = openrouter.setdefault("modelOverrides", {})

routing = {
    "order": ["google-ai-studio"],
    "allow_fallbacks": False,
}

for model_id in ("~google/gemini-neon-latest", "google/gemini-4-neon"):
    entry = overrides.setdefault(model_id, {})
    compat = entry.setdefault("compat", {})
    compat["openRouterRouting"] = dict(routing)

tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
EOF

echo "pi-openrouter-neon: updated $DIR/models.json (google-ai-studio only, allow_fallbacks=false)."
echo "IMPORTANT: Restart pi for the new routing to take effect (/reload does not reload models.json)."

if [ -n "$FORK_SRC" ]; then
	python3 - "$FORK_SRC" <<'EOF'
import hashlib, json, os, sys, uuid
from datetime import datetime, timezone
from pathlib import Path

src = Path(sys.argv[1]).resolve()
if not src.is_file():
    sys.exit(f"pi-openrouter-neon: session file not found: {src}")

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

before = sha256_file(src)

# Pass 1 (streaming): locate session header without loading the file into RAM.
header = None
with src.open("r", encoding="utf-8") as fin:
    for line in fin:
        if not line.strip():
            continue
        obj = json.loads(line)
        if isinstance(obj, dict) and obj.get("type") == "session":
            header = obj
            break
if header is None:
    sys.exit(f"pi-openrouter-neon: missing session header in {src}")

strip_keys = {
    "thinkingSignature",
    "thoughtSignature",
    "textSignature",
    "encryptedContent",
    "encryptedReasoning",
}
removed = {}
dropped_redacted = 0

def sanitize_entry(entry: dict) -> None:
    global dropped_redacted
    if entry.get("type") != "message":
        return
    msg = entry.get("message")
    if not isinstance(msg, dict) or msg.get("role") != "assistant":
        return
    content = msg.get("content")
    if not isinstance(content, list):
        return
    new_content = []
    for block in content:
        if not isinstance(block, dict):
            new_content.append(block)
            continue
        if block.get("type") == "thinking" and block.get("redacted") is True:
            dropped_redacted += 1
            continue
        for k in list(block.keys()):
            if k in strip_keys:
                del block[k]
                removed[k] = removed.get(k, 0) + 1
        new_content.append(block)
    msg["content"] = new_content

new_id = str(uuid.uuid4())
now = datetime.now(timezone.utc)
ts_iso = now.isoformat(timespec="milliseconds").replace("+00:00", "Z")
ts_file = ts_iso.replace(":", "-").replace(".", "-")
out = src.with_name(f"{ts_file}_{new_id}.jsonl")

new_header = {
    "type": "session",
    "version": header.get("version", 3),
    "id": new_id,
    "timestamp": ts_iso,
    "cwd": header.get("cwd", "/home/agent"),
    "parentSession": str(src),
}

# Pass 2 (streaming): create fork strictly mode 0600 and stream sanitized entries.
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fout:
        os.fchmod(fout.fileno(), 0o600)
        with src.open("r", encoding="utf-8") as fin:
            fout.write(json.dumps(new_header, separators=(",", ":")) + "\n")
            for line in fin:
                if not line.strip():
                    continue
                entry = json.loads(line)
                if isinstance(entry, dict) and entry.get("type") == "session":
                    continue
                if isinstance(entry, dict):
                    sanitize_entry(entry)
                fout.write(json.dumps(entry, separators=(",", ":")) + "\n")
except BaseException:
    try:
        out.unlink(missing_ok=True)
    except OSError:
        pass
    raise

assert sha256_file(src) == before
print(f"pi-openrouter-neon: created sanitized fork {out}")
print(f"pi-openrouter-neon: stripped={removed} dropped_redacted_thinking={dropped_redacted} (original session untouched)")
print(f"pi-openrouter-neon: resume with: pi --session {new_id}")
EOF
else
	echo "Note: if resuming an older google-vertex/global session returns HTTP 400 on encrypted reasoning,"
	echo "      start a fresh session or run: sh $0 --fork-session <session.jsonl>"
fi
