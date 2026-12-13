import { test } from "node:test";
import assert from "node:assert/strict";
import { type RefusalCode, refusalText } from "./defaults.ts";
import { t } from "./i18n.ts";

const CODES: RefusalCode[] = ["unknown-account", "missing-directory", "not-set", "no-accounts", "profile-logged-out"];

test("every refusal reads in every language with its placeholders filled", () => {
  for (const locale of ["en", "ru", "uk"] as const) {
    for (const code of CODES) {
      const text = refusalText(t(locale), code, { label: "Team", dir: "/Users/me/.claude-work", command: "claude auth login" });
      assert.ok(text.length > 20, `${locale}/${code}`);
      assert.doesNotMatch(text, /\{(label|dir|command)\}/, `${locale}/${code}`);
    }
  }
});

test("a refusal about the default names it; one about the chat says where to choose, never a folder", () => {
  const en = t("en");
  assert.match(refusalText(en, "missing-directory", { label: "Team" }), /"Team"/);
  assert.match(refusalText(en, "not-set", {}), /Settings → Plugins → Claude Accounts/);
  for (const locale of ["en", "ru", "uk"] as const) {
    for (const code of ["not-set", "no-accounts", "auto-none"] as const) assert.doesNotMatch(refusalText(t(locale), code, {}), /\{dir\}/);
  }
});

test("a profile's refusal names the profile and its folder, and how to log that folder in", () => {
  for (const locale of ["en", "ru", "uk"] as const) {
    const command = "CLAUDE_CONFIG_DIR=/Users/me/.claude-work claude auth login";
    const text = refusalText(t(locale), "profile-logged-out", { label: "Claude (Work)", dir: "/Users/me/.claude-work", command });
    assert.ok(text.includes("Claude (Work)"), locale);
    assert.ok(text.includes(command), locale);
    assert.doesNotMatch(text, /\{(label|dir|command)\}/, locale);
  }
});
