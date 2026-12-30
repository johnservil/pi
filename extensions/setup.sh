#!/bin/sh
# One-shot, idempotent setup for the johnservil/pi fork and its bundled extensions
# (https://github.com/johnservil/pi). Requires only public GitHub access — no private repos.
#
# Usage:
#   sh setup.sh                         # clone/update & build pi + install plugins (provider: both)
#   sh setup.sh --provider nanogpt      # NanoGPT only (https://nano-gpt.com/)
#   sh setup.sh --provider openrouter   # OpenRouter only (https://openrouter.ai/)
#   sh setup.sh --provider both         # both NanoGPT and OpenRouter (default)
#   sh setup.sh --plugins-only          # skip npm install/build; only install/update plugins & config
#
# Remote one-liner:
#   curl -fsSL https://raw.githubusercontent.com/johnservil/pi/main/extensions/setup.sh | sh -s -- --provider nanogpt
#
# Optional environment overrides:
#   PI_REPO_DIR          Where to clone johnservil/pi          (default: "$HOME/src/pi")
#   BIN_DIR              Where to symlink the `pi` executable  (default: "$HOME/.local/bin")
#   PI_CODING_AGENT_DIR  Pi config directory                   (default: "$HOME/.pi/agent")
#   PI_REPO_URL          Override pi git URL                   (default: https://github.com/johnservil/pi.git)
#   PI_BUILD_OFFLINE     Set to 1 to run `npm run build:offline` instead of `npm run build`
set -eu

PLUGINS_ONLY=0
PROVIDER="both"
while [ "$#" -gt 0 ]; do
	case "$1" in
		--plugins-only) PLUGINS_ONLY=1 ;;
		--provider)
			if [ "$#" -lt 2 ]; then
				echo "pi setup: --provider requires one of: nanogpt, openrouter, both" >&2
				exit 2
			fi
			shift
			PROVIDER=$1
			;;
		--provider=*)
			PROVIDER=${1#--provider=}
			;;
		-h|--help)
			sed -n '2,22p' "$0"
			exit 0
			;;
		*)
			echo "pi setup: unknown argument: $1" >&2
			exit 2
			;;
	esac
	shift
done

case "$PROVIDER" in
	nanogpt|openrouter|both) ;;
	*)
		echo "pi setup: invalid --provider '$PROVIDER' (expected nanogpt, openrouter, or both)" >&2
		exit 2
		;;
esac

PI_REPO_DIR=${PI_REPO_DIR:-"$HOME/src/pi"}
BIN_DIR=${BIN_DIR:-"$HOME/.local/bin"}
AGENT_DIR=${PI_CODING_AGENT_DIR:-"$HOME/.pi/agent"}
PI_REPO_URL=${PI_REPO_URL:-"https://github.com/johnservil/pi.git"}
PI_BUILD_OFFLINE=${PI_BUILD_OFFLINE:-0}

need_cmd() {
	if ! command -v "$1" >/dev/null 2>&1; then
		echo "pi setup: missing required command: $1" >&2
		exit 1
	fi
}

need_cmd git
need_cmd python3
if [ "$PLUGINS_ONLY" -eq 0 ]; then
	need_cmd node
	need_cmd npm
fi

# 1. Clone or update public https://github.com/johnservil/pi
if [ -d "$PI_REPO_DIR/.git" ]; then
	echo "==> Updating $PI_REPO_DIR"
	git -C "$PI_REPO_DIR" fetch --prune origin
	git -C "$PI_REPO_DIR" checkout main
	git -C "$PI_REPO_DIR" pull --ff-only origin main
else
	echo "==> Cloning $PI_REPO_URL -> $PI_REPO_DIR"
	mkdir -p "$(dirname "$PI_REPO_DIR")"
	git clone "$PI_REPO_URL" "$PI_REPO_DIR"
fi

# 2. Build pi and link $BIN_DIR/pi
if [ "$PLUGINS_ONLY" -eq 0 ]; then
	echo "==> Installing dependencies & building pi in $PI_REPO_DIR"
	(
		cd "$PI_REPO_DIR"
		npm install
		if [ "$PI_BUILD_OFFLINE" = "1" ]; then
			npm run build:offline
		else
			npm run build
		fi
	)
	CLI_JS="$PI_REPO_DIR/packages/coding-agent/dist/bundle/cli.js"
	if [ ! -f "$CLI_JS" ]; then
		echo "pi setup: expected built CLI at $CLI_JS, not found" >&2
		exit 1
	fi
	chmod +x "$CLI_JS"
	mkdir -p "$BIN_DIR"
	ln -sf "$CLI_JS" "$BIN_DIR/pi"
	echo "==> Linked $BIN_DIR/pi -> $CLI_JS"
fi

# 3. Install & configure bundled extensions from $PI_REPO_DIR/extensions
SRC_EXT="$PI_REPO_DIR/extensions"
EXT_DIR="$AGENT_DIR/extensions"
mkdir -p "$EXT_DIR"

echo "==> Running pi-autocompact-setup.sh (token + 6 MB request-byte limits & HTTP 413 recovery)"
PI_CODING_AGENT_DIR="$AGENT_DIR" sh "$SRC_EXT/pi-autocompact-setup.sh"

echo "==> Running pi-thrift-setup.sh (thrift.ts, PI_CACHE_RETENTION=long, cacheWarming=idle)"
PI_CODING_AGENT_DIR="$AGENT_DIR" sh "$SRC_EXT/pi-thrift-setup.sh"

if [ "$PROVIDER" = "openrouter" ] || [ "$PROVIDER" = "both" ]; then
	echo "==> Running pi-openrouter-neon-setup.sh (pin Gemini Neon to google-ai-studio)"
	PI_CODING_AGENT_DIR="$AGENT_DIR" sh "$SRC_EXT/pi-openrouter-neon-setup.sh"
fi

echo "==> Installing extensions into $EXT_DIR (provider: $PROVIDER)"
for ext in \
	bg-jobs.ts \
	event-wake.ts \
	image-budget.ts \
	keep-going.ts \
	empty-stop-guard.ts \
	no-giant-write.ts \
	tool-order.ts \
	turn-guard.ts \
	runaway-guard.ts \
	quiet-transcript.ts \
	keep-scrollback.ts \
	clock-timestamps.ts
do
	cp "$SRC_EXT/$ext" "$EXT_DIR/$ext"
done

if [ -d "$SRC_EXT/themes" ]; then
	THEME_DIR="$AGENT_DIR/themes"
	mkdir -p "$THEME_DIR"
	echo "==> Installing themes into $THEME_DIR (solarized-dark, solarized-light)"
	for th in "$SRC_EXT/themes"/*.json; do
		[ -f "$th" ] && cp "$th" "$THEME_DIR/$(basename "$th")"
	done
fi

if [ "$PROVIDER" = "nanogpt" ] || [ "$PROVIDER" = "both" ]; then
	cp "$SRC_EXT/nanogpt.ts" "$EXT_DIR/nanogpt.ts"
fi
if [ "$PROVIDER" = "openrouter" ] || [ "$PROVIDER" = "both" ]; then
	cp "$SRC_EXT/openrouter-latest.ts" "$EXT_DIR/openrouter-latest.ts"
	cp "$SRC_EXT/openrouter-gzip.ts" "$EXT_DIR/openrouter-gzip.ts"
fi

# 4. Merge safe defaults into $AGENT_DIR/settings.json without overwriting existing user preferences
echo "==> Updating $AGENT_DIR/settings.json (preserving existing preferences)"
python3 - "$AGENT_DIR/settings.json" <<'EOF'
import json, os, sys

path = sys.argv[1]
settings = json.load(open(path, "r", encoding="utf-8")) if os.path.exists(path) else {}

settings.setdefault("defaultTools", ["+codemode", "+grep", "+find", "+ls"])
settings.setdefault("tuiMode", "fullscreen")
settings.setdefault("quietStartup", "header")
settings.setdefault("hideThinkingBlock", False)
settings.setdefault("retry", {"enabled": True, "maxRetries": 1_000_000_000})

settings["showCacheMissNotices"] = True
settings["cacheWarming"] = "idle"

terminal = settings.setdefault("terminal", {})
terminal.setdefault("showImages", False)

tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(settings, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
EOF

# 5. Ensure $BIN_DIR is on PATH in shell rc files (creating ~/.zshrc on fresh macOS/zsh accounts)
if [ "$PLUGINS_ONLY" -eq 0 ] || [ -x "$BIN_DIR/pi" ]; then
	if [ "$(basename "${SHELL:-}")" = "zsh" ] || [ "$(uname -s)" = "Darwin" ]; then
		[ -f "$HOME/.zshrc" ] || : > "$HOME/.zshrc"
	fi
	for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
		[ -f "$rc" ] || [ "$rc" = "$HOME/.profile" ] || continue
		if ! grep -q "$BIN_DIR" "$rc" 2>/dev/null; then
			printf '\n# pi harness binary directory (johnservil/pi setup.sh)\nexport PATH="%s:$PATH"\n' "$BIN_DIR" >> "$rc"
		fi
	done
fi

echo ""
echo "================================================================"
echo "pi setup complete! (provider: $PROVIDER)"
echo "================================================================"
if [ "$PLUGINS_ONLY" -eq 0 ]; then
	echo "pi binary:   $BIN_DIR/pi -> $PI_REPO_DIR/packages/coding-agent/dist/bundle/cli.js"
	echo "pi commit:   $(git -C "$PI_REPO_DIR" rev-parse --short HEAD)"
fi
echo "config dir:  $AGENT_DIR"
echo "extensions installed ($(ls -1 "$EXT_DIR"/*.ts | wc -l | tr -d ' ')):"
ls -1 "$EXT_DIR"/*.ts | sed 's|.*/|  - |'
echo ""
echo "Next steps:"
echo "  1. Open a new shell (or run: export PATH=\"$BIN_DIR:\$PATH\" PI_CACHE_RETENTION=long)"
if [ "$PROVIDER" = "nanogpt" ]; then
	echo "  2. Export your NanoGPT key (from https://nano-gpt.com/api):"
	echo "       export NANOGPT_API_KEY=\"your-nanogpt-key\"   # add to ~/.zshrc or ~/.bashrc"
	echo "  3. Run \`pi\`, type \`/model\`, pick a \`nanogpt/...\` model (e.g. anthropic/claude-opus-5.6,"
	echo "     google/gemini-4-neon, or openai/gpt-6.3-astra), and press Ctrl+S to save as default."
elif [ "$PROVIDER" = "both" ]; then
	echo "  2. Export NANOGPT_API_KEY (from https://nano-gpt.com/api) and/or OPENROUTER_API_KEY"
	echo "     (or run \`/login\` inside \`pi\` for built-in providers)."
	echo "  3. Run \`pi\`, type \`/model\`, pick your preferred model, and press Ctrl+S to save default."
else
	echo "  2. Run \`pi\` and authenticate with \`/login\` (or export OPENROUTER_API_KEY)."
fi
