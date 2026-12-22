#!/usr/bin/env bash
# Tests run-checks.sh with the payload Claude Code and Codex send, on a copy of the
# hook in a made-up repository whose path has a space.
# Usage, from the repository root: bash .claude/hooks/test-hooks.sh
set -uo pipefail

hooks="$(cd "$(dirname "$0")" && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"; rm -f "${TMPDIR:-/tmp}/claude-checks-test-$$"' EXIT
repo="$tmp/my project"
failures=0

mkdir -p "$repo/.claude/hooks" "$repo/src/sub"
git -C "$repo" init -q
git -C "$repo" config core.autocrlf false
git -C "$repo" config user.name test
git -C "$repo" config user.email test@example.com
git -C "$repo" commit -q --allow-empty -m init

# A copy of a hook with its command replaced (set or not), e.g.
# use_hook run-checks.sh CHECK_COMMAND "cmd".
use_hook() {
  awk -v name="$2" -v value="$3" '
    index($0, name "=\"") == 1 { print name "=\"" value "\""; next } { print }
  ' "$hooks/$1" > "$repo/.claude/hooks/$1"
}

ok() { echo "ok   $1"; }
fail() { echo "FAIL $1"; failures=$((failures + 1)); }

# The check passes once the agent has created "fixed". It prints colours, quotes
# and a tab on failure, which the JSON reply must escape.
printf '%s\n' "printf '\\033[31mmissing \"fixed\"\\tfile\\033[0m\\n'" 'test -f fixed' > "$repo/check.sh"
use_hook run-checks.sh CHECK_COMMAND "bash check.sh"
stop="{\"session_id\":\"test-$$\",\"hook_event_name\":\"Stop\",\"stop_hook_active\":false}"
run_checks() { (cd "$repo/src/sub" && printf '%s' "$stop" | bash "$repo/.claude/hooks/run-checks.sh" > "$tmp/out" 2> "$tmp/err"); }
valid_json() { # python3 or python, whichever works
  local py
  for py in python3 python; do
    if "$py" -c 'import json, sys; json.load(sys.stdin)' < "$1" 2> /dev/null; then return 0; fi
  done
  return 1
}

printf 'a\n' > "$repo/src/file.txt"
git -C "$repo" add -A
git -C "$repo" commit -q -m files
git -C "$repo" update-ref refs/remotes/origin/main HEAD
if run_checks && [ ! -s "$tmp/out" ]; then ok "skips the checks when nothing changed"; else fail "skips the checks when nothing changed"; fi

printf 'change\n' >> "$repo/src/file.txt"
if run_checks && grep -q '^{"decision":"block","reason":"Checks failed (.*round 1 of 3' "$tmp/out" &&
  grep -q 'missing \\"fixed\\"\\tfile"}$' "$tmp/out" && valid_json "$tmp/out"; then
  ok "sends the agent back with valid JSON when the checks fail, from a subfolder"
else
  fail "sends the agent back with valid JSON when the checks fail, from a subfolder"
  cat "$tmp/out" "$tmp/err"
fi

# Still failing on the last round: the agent is sent back once more, told to stop
# and report the failure, so the owner reads it in the agent's last message. The
# next stop is let through.
run_checks
run_checks
if grep -q '^{"decision":"block","reason":"Checks still fail after 3 rounds' "$tmp/out" && valid_json "$tmp/out" &&
  run_checks && [ ! -s "$tmp/out" ]; then
  ok "after the last round, has the agent report the failure, then lets it stop"
else
  fail "after the last round, has the agent report the failure, then lets it stop"
  cat "$tmp/out" "$tmp/err"
fi

touch "$repo/fixed"
if run_checks && [ ! -s "$tmp/out" ]; then ok "lets the agent stop once the checks pass"; else fail "lets the agent stop once the checks pass"; fi

# Committing doesn't hide work from the checks. CI checks what is pushed.
rm "$repo/fixed"
git -C "$repo" add -A
git -C "$repo" commit -q -m "break the check"
if run_checks && grep -q '^{"decision":"block","reason":"Checks failed (.*round 1 of 3' "$tmp/out"; then
  ok "checks commits that aren't on a remote yet"
else
  fail "checks commits that aren't on a remote yet"
fi
git -C "$repo" update-ref refs/remotes/origin/fix/broken HEAD
if run_checks && [ ! -s "$tmp/out" ]; then ok "leaves pushed commits to CI"; else fail "leaves pushed commits to CI"; fi

# The skipped stop above ended that failure, so the next one starts at round 1.
echo change > "$repo/change.txt"
if run_checks && grep -q 'round 1 of 3' "$tmp/out"; then ok "starts counting again after a stop with nothing to check"; else fail "starts counting again after a stop with nothing to check"; fi
rm "$repo/change.txt"

# A squash merge: main gets the changes as another commit, next to someone else's,
# and the remote deletes the branch.
branch=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" switch -q --detach refs/remotes/origin/main
git -C "$repo" merge -q --squash "$branch" > /dev/null
echo other > "$repo/other.txt"
git -C "$repo" add -A
git -C "$repo" commit -q -m "squash merge"
git -C "$repo" update-ref refs/remotes/origin/main HEAD
git -C "$repo" update-ref -d refs/remotes/origin/fix/broken
git -C "$repo" switch -q --detach "$branch"
if run_checks && [ ! -s "$tmp/out" ]; then ok "leaves alone a branch that was squash-merged"; else fail "leaves alone a branch that was squash-merged"; fi
echo more > "$repo/more.txt"
git -C "$repo" add -A
git -C "$repo" commit -q -m "more work"
if run_checks && [ -s "$tmp/out" ]; then ok "checks new commits on a squash-merged branch"; else fail "checks new commits on a squash-merged branch"; fi

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
