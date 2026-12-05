#!/usr/bin/env bash
# SessionStart hook for Claude Code (.claude/settings.json) and Codex
# (.codex/hooks.json): install the project's dependencies when a session starts,
# so local and cloud sessions (where ~/.claude and ~/.codex are not available)
# begin ready. Install from the lockfile. Start services here too if the project
# needs them; cloud environments cache files, not running processes.
set -u

SETUP_COMMAND="[ -d node_modules ] || npm ci"

[ -z "$SETUP_COMMAND" ] && exit 0

# The repository root, wherever the session started.
cd "$(dirname "$0")/../.." || exit 0

if ! output=$(bash -c "$SETUP_COMMAND" 2>&1); then
  # Printed to stdout so the agent sees it as session context.
  echo "Project setup failed ($SETUP_COMMAND). Fix it before other work:"
  printf '%s\n' "$output" | tail -n 30
fi
exit 0
