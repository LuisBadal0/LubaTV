// PostToolUse hook for Claude Code (Edit and Write) and Codex (apply_patch): formats the
// Rust files an agent edits, so `cargo fmt --check` in CI doesn't fail on layout.
//
// Claude Code names the file in `file_path`. A Codex patch names its files in
// "*** Add File:", "*** Update File:" and "*** Move to:" lines, relative to the
// session's `cwd`.
//
// It never blocks: when rustfmt isn't installed or fails, it says so on stderr and exits 0.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

let input = "";
for await (const chunk of process.stdin) input += chunk;

let payload;
try {
  payload = JSON.parse(input);
} catch {
  process.exit(0);
}

const PATCH_FILE_LINE = /^\*\*\* (?:Add File|Update File|Move to): (.+)$/;

function editedFiles({ tool_name, tool_input, cwd }) {
  if (typeof tool_input?.file_path === "string") return [tool_input.file_path];
  if (tool_name !== "apply_patch" || typeof tool_input?.command !== "string") return [];
  return tool_input.command
    .split(/\r?\n/)
    .map((line) => PATCH_FILE_LINE.exec(line)?.[1].trim())
    .filter(Boolean)
    .map((file) => resolve(cwd ?? ".", file));
}

for (const file of editedFiles(payload).filter((file) => file.endsWith(".rs"))) {
  const result = spawnSync("rustfmt", ["--edition", "2024", file], { encoding: "utf8" });
  if (result.error) {
    // rustfmt isn't on PATH: CI still checks formatting.
    process.exit(0);
  }
  if (result.status !== 0) {
    process.stderr.write(`rustfmt could not format ${file}:\n${result.stderr}`);
  }
}
process.exit(0);
