import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveWorkspacePath, truncateOutput, assertBranchName } from "../src/util.js";

const WS = "/data/home/workspaces/project-a";

test("resolveWorkspacePath joins normal relative paths", () => {
  assert.equal(resolveWorkspacePath(WS, "src/app/page.tsx"), `${WS}/src/app/page.tsx`);
  assert.equal(resolveWorkspacePath(WS, "./README.md"), `${WS}/README.md`);
  assert.equal(resolveWorkspacePath(WS, "a/b/../c.txt"), `${WS}/a/c.txt`);
});

test("resolveWorkspacePath rejects escapes", () => {
  for (const bad of ["../secret", "a/../../secret", "..", "/etc/passwd", "/data/home/.ssh/id_ed25519", "C:\\windows", "a\\b", ""]) {
    assert.throws(() => resolveWorkspacePath(WS, bad), undefined, bad);
  }
});

test("truncateOutput caps bytes and marks truncation", () => {
  const small = truncateOutput("hello", 30 * 1024);
  assert.equal(small.truncated, false);
  assert.equal(small.text, "hello");
  const big = truncateOutput("x".repeat(100 * 1024), 30 * 1024);
  assert.equal(big.truncated, true);
  assert.ok(big.text.includes("[truncated"));
  assert.ok(new TextEncoder().encode(big.text).length < 31 * 1024);
  // Head and tail both survive: the tail carries test/build failures.
  const marked = truncateOutput(`HEAD-MARKER${"x".repeat(100 * 1024)}TAIL-MARKER`, 30 * 1024);
  assert.ok(marked.text.startsWith("HEAD-MARKER"));
  assert.ok(marked.text.endsWith("TAIL-MARKER"));
  assert.ok(marked.text.includes("omitted"));
  // Multibyte characters are cut on byte budget without throwing.
  const cjk = truncateOutput("é".repeat(20000), 30 * 1024);
  assert.equal(cjk.truncated, true);
});

test("assertBranchName", () => {
  assert.equal(assertBranchName("fix/card-layout"), "fix/card-layout");
  for (const bad of ["", "-rf", "a..b", "a b", "a;rm", "$(x)", "feat/"]) {
    assert.throws(() => assertBranchName(bad), undefined, bad);
  }
});
