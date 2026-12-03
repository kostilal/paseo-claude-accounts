import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanLoginCode, loginLinkIn } from "./loginLink.ts";

const PRINTED = [
  "Opening browser to sign in…",
  "If the browser didn't open, visit:",
  "https://claude.ai/oauth/authorize?z-1I6IkR1tbGLy36-i0NqJKM5Xhus",
  "Paste code here if prompted >",
].join("\n");

test("the link Claude Code prints for another device is found", () => {
  assert.equal(loginLinkIn(PRINTED), "https://claude.ai/oauth/authorize?z-1I6IkR1tbGLy36-i0NqJKM5Xhus");
});

test("a link wrapped in a terminal hyperlink is cut at the escape", () => {
  const osc = "\u001b]8;;https://claude.ai/oauth/authorize?abc\u0007https://claude.ai/oauth/authorize?abc\u001b]8;;\u0007";
  assert.equal(loginLinkIn(osc), "https://claude.ai/oauth/authorize?abc");
});

test("a link wrapped over terminal rows is joined back", () => {
  const wrapped = "If the browser didn't open, visit:\nhttps://claude.ai/oauth/auth\norize?z-1I6IkR1t\nbGLy36\nPaste code here if prompted >";
  assert.equal(loginLinkIn(wrapped), "https://claude.ai/oauth/authorize?z-1I6IkR1tbGLy36");
});

test("the newest link wins, and no link is empty", () => {
  const retried = `${PRINTED}\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?second\nPaste code here if prompted >`;
  assert.equal(loginLinkIn(retried), "https://claude.ai/oauth/authorize?second");
  assert.equal(loginLinkIn("Opening browser to sign in…"), "");
  assert.equal(loginLinkIn("see https://example.com/oauth/authorize?x"), "");
});

test("a pasted code is trimmed, and one that could answer the prompt early is refused", () => {
  assert.equal(cleanLoginCode("  abc#def \n"), "abc#def");
  assert.equal(cleanLoginCode(""), null);
  assert.equal(cleanLoginCode("ab\ncd"), null);
  assert.equal(cleanLoginCode("x".repeat(2000)), null);
  assert.equal(cleanLoginCode("abc; rm -rf x"), null, "nothing a shell would read is typed");
  assert.equal(cleanLoginCode("\u001b[A"), null);
});
