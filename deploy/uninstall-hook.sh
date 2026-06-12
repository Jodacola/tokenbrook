#!/usr/bin/env bash
# uninstall-hook.sh — remove the Tokenbrook Vale hook from a developer machine.
#
# It unregisters the Claude Code hooks from ~/.claude/settings.json and deletes
# the tokenbrook-hook binary. The local config (including the per-install salt)
# is kept unless --purge is given, so a later reinstall keeps the same salt.
#
# Usage:
#   deploy/uninstall-hook.sh [--purge]
#
# Re-running is safe and idempotent.
set -euo pipefail

PURGE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --purge) PURGE=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
HOOK_BIN="$BIN_DIR/tokenbrook-hook"

echo ">> unregistering hooks in ~/.claude/settings.json"
SETTINGS="$HOME/.claude/settings.json"
if [[ -f "$SETTINGS" ]]; then
  python3 - "$SETTINGS" "$HOOK_BIN" <<'PY'
import json, os, sys
path, cmd = sys.argv[1], sys.argv[2]
try:
    data = json.load(open(path))
except Exception:
    sys.exit(0)
hooks = data.get("hooks", {})
for ev in list(hooks):
    arr = hooks[ev]
    for entry in arr:
        entry["hooks"] = [h for h in entry.get("hooks", []) if h.get("command") != cmd]
    arr[:] = [entry for entry in arr if entry.get("hooks")]
    if not arr:
        del hooks[ev]
if not hooks:
    data.pop("hooks", None)
json.dump(data, open(path, "w"), indent=2)
PY
  echo "   done"
else
  echo "   no settings file, nothing to do"
fi

echo ">> removing $HOOK_BIN"
if [[ -f "$HOOK_BIN" ]]; then
  rm -f "$HOOK_BIN"
  echo "   removed"
else
  echo "   not installed, nothing to do"
fi

CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/tokenbrook"
if [[ "$PURGE" -eq 1 ]]; then
  echo ">> purging $CFG_DIR"
  rm -rf "$CFG_DIR"
  echo "   removed"
else
  echo ">> keeping config in $CFG_DIR (use --purge to remove it and the salt)"
fi

echo
echo "Uninstalled. New Claude Code sessions will no longer run the vale hook."
