// Tests format-rust.mjs with the payloads Claude Code and Codex send.
// Run: node --test .claude/hooks/format-rust.test.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";

const hook = fileURLToPath(new URL("./format-rust.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "format-rust-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const UNFORMATTED = "fn main(){let x=1;}\n";
const hasRustfmt = !spawnSync("rustfmt", ["--version"]).error;

function scratch(name) {
  const path = join(dir, name);
  writeFileSync(path, UNFORMATTED);
  return path;
}

function runHook(payload) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
}

const formatted = (path) => readFileSync(path, "utf8") !== UNFORMATTED;

test("formats the Rust file Claude Code edits", { skip: !hasRustfmt && "rustfmt missing" }, () => {
  const path = scratch("claude.rs");
  assert.equal(runHook({ tool_name: "Edit", tool_input: { file_path: path } }).status, 0);
  assert.ok(formatted(path));
});

test("formats the Rust files a Codex patch adds and updates", { skip: !hasRustfmt && "rustfmt missing" }, () => {
  const added = scratch("added.rs");
  const updated = scratch("updated.rs");
  const notes = join(dir, "notes.md");
  writeFileSync(notes, "x");
  const patch = [
    "*** Begin Patch",
    "*** Add File: added.rs",
    "+fn main(){}",
    "*** Update File: updated.rs",
    "@@",
    "+x",
    "*** Update File: notes.md",
    "*** Delete File: gone.rs",
    "*** End Patch",
  ].join("\n");
  const result = runHook({ cwd: dir, tool_name: "apply_patch", tool_input: { command: patch } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(formatted(added), "added.rs");
  assert.ok(formatted(updated), "updated.rs");
  assert.equal(readFileSync(notes, "utf8"), "x");
});
