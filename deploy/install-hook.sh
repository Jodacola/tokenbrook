#!/usr/bin/env bash
# install-hook.sh — set up the Tokenbrook Vale hook on a developer machine.
#
# It builds (or reuses) the tokenbrook-hook binary, writes the local anonymization
# config (server URL; a random per-install salt is generated on first run and
# never leaves the machine), and registers the Claude Code hooks in
# ~/.claude/settings.json.
#
# Usage:
#   deploy/install-hook.sh --url https://vale.example.com/ingest
#
# Re-running is safe and idempotent.
set -euo pipefail

URL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$URL" ]]; then
  echo "error: --url is required (e.g. https://vale.example.com/ingest)" >&2
  exit 2
fi

REPO="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
HOOK_BIN="$BIN_DIR/tokenbrook-hook"

echo ">> building tokenbrook-hook"
mkdir -p "$BIN_DIR"
( cd "$REPO/server" && go build -o "$HOOK_BIN" ./cmd/tokenbrook-hook )
echo "   installed $HOOK_BIN"

echo ">> writing ~/.config/tokenbrook/config.json"
CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/tokenbrook"
mkdir -p "$CFG_DIR"; chmod 700 "$CFG_DIR"
CFG="$CFG_DIR/config.json"
# Preserve an existing salt if present; only set the url here.
python3 - "$CFG" "$URL" <<'PY'
import json, os, sys
path, url = sys.argv[1], sys.argv[2]
cfg = {}
if os.path.exists(path):
    try: cfg = json.load(open(path))
    except Exception: cfg = {}
cfg["url"] = url
cfg.setdefault("salt", "")  # the CLI fills this with a random value on first run
json.dump(cfg, open(path, "w"), indent=2)
os.chmod(path, 0o600)
PY
echo "   url=$URL"

echo ">> registering hooks in ~/.claude/settings.json"
SETTINGS="$HOME/.claude/settings.json"
mkdir -p "$HOME/.claude"
python3 - "$SETTINGS" "$HOOK_BIN" <<'PY'
import json, os, sys
path, cmd = sys.argv[1], sys.argv[2]
events = ["SessionStart","SessionEnd","SubagentStart","SubagentStop","UserPromptSubmit","Stop"]
data = {}
if os.path.exists(path):
    try: data = json.load(open(path))
    except Exception: data = {}
hooks = data.setdefault("hooks", {})
for ev in events:
    arr = hooks.setdefault(ev, [])
    # Skip if our command is already registered for this event.
    if any(any(h.get("command") == cmd for h in entry.get("hooks", [])) for entry in arr):
        continue
    arr.append({"hooks": [{"type": "command", "command": cmd}]})
json.dump(data, open(path, "w"), indent=2)
PY
echo "   done"

echo
echo "Installed. Start a new Claude Code session and your vale should appear."
echo "Config:   $CFG"
echo "Settings: $SETTINGS"
