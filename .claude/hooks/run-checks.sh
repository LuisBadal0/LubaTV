#!/usr/bin/env bash
# Stop hook for Claude Code (.claude/settings.json) and Codex (.codex/hooks.json):
# when the agent finishes a turn that left changes in the working tree, run the
# project's fast checks. If they fail, the agent is sent back to fix them.
# On the MAX_ROUNDS-th failed round it is sent back once more, told to stop and
# report the failure, so the owner reads it in the agent's last message; the next
# stop is let through.
#
# Set CHECK_COMMAND to the project's fast checks (tests, lint, type check, and
# the formatter's check mode). Keep it under a minute; slow end-to-end suites
# belong in the verify skill.
set -u

CHECK_COMMAND="mkdir -p dist/lubatv/browser && npx tsc -p tsconfig.app.json --noEmit && cd src-tauri && cargo fmt --check && cargo clippy --all-targets -q -- -D warnings && cargo test -q"
MAX_ROUNDS=3

[ -z "$CHECK_COMMAND" ] && exit 0

# The repository root, wherever the session started.
cd "$(dirname "$0")/../.." || exit 0

# Nothing changed in this turn: nothing to check.
[ -z "$(git status --porcelain 2>/dev/null)" ] && exit 0

input=$(cat)
session=$(printf '%s' "$input" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
counter="${TMPDIR:-/tmp}/claude-checks-${session:-unknown}"

if output=$(bash -c "$CHECK_COMMAND" 2>&1); then
  rm -f "$counter"
  exit 0
fi

rounds=$(( $(cat "$counter" 2>/dev/null || echo 0) + 1 ))
echo "$rounds" > "$counter"

# The agent has already been told to report the failure: let it stop.
if [ "$rounds" -gt "$MAX_ROUNDS" ]; then
  rm -f "$counter"
  exit 0
fi

# Prints its input as the inside of a JSON string: no terminal colours or other
# control characters, and backslashes, quotes, tabs and new lines escaped.
json_string() {
  awk '{ gsub(/\033\[[0-9;?]*[A-Za-z]/, ""); print }' |
    tr -d '\000-\010\013-\037' |
    awk 'BEGIN { ORS = "" } { gsub(/\\/, "\\\\"); gsub(/"/, "\\\""); gsub(/\t/, "\\t"); if (NR > 1) print "\\n"; print }'
}

# "block" sends the agent back with the reason; Claude Code and Codex both read it.
reason=$({
  if [ "$rounds" -eq "$MAX_ROUNDS" ]; then
    echo "Checks still fail after $rounds rounds ($CHECK_COMMAND). Do not try again: stop now and tell the owner what fails and what you tried."
  else
    echo "Checks failed ($CHECK_COMMAND), round $rounds of $MAX_ROUNDS. Fix the cause; do not skip, retry or weaken tests."
  fi
  printf '%s\n' "$output" | tail -n 60
} | json_string)
printf '{"decision":"block","reason":"%s"}\n' "$reason"
exit 0
