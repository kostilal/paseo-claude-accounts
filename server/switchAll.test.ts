import { test } from "node:test";
import assert from "node:assert/strict";
import type { PaseoApi } from "./paseo.ts";
import type { Registry } from "../shared/registry.ts";
import { type Chat, type SwitchAllDeps, listChats, switchAll } from "./switchAll.ts";

const work = { id: "work", label: "Work", provider: "claude" as const, home: "/w/acme/.claude-data" };
const personal = { id: "personal", label: "Personal", provider: "claude" as const, home: "/Users/me/.claude" };
const codex = { id: "codex", label: "Codex", provider: "codex" as const, home: "/Users/me/.codex" };

const CHATS: Chat[] = [
  { id: "idle", provider: "claude", status: "idle" },
  { id: "err", provider: "claude", status: "error" },
  { id: "busy", provider: "claude", status: "running" },
  { id: "shut", provider: "claude", status: "closed" },
  { id: "cx", provider: "codex", status: "idle" },
];

function deps(log: string[], overrides: Partial<SwitchAllDeps> = {}) {
  let stored: Registry = {
    version: 2,
    accounts: [work, personal, codex],
    agents: { idle: "work", busy: "work", cx: "codex" },
  };
  const value: SwitchAllDeps = {
    readRegistry: async () => stored,
    update: async (change) => {
      log.push("write");
      stored = change(stored);
      return stored;
    },
    exists: async () => true,
    identify: async () => ({ loggedIn: true, email: "", orgName: "", subscriptionType: "" }),
    chats: async () => CHATS,
    // Every open chat runs on work's login, so moving to personal restarts them.
    running: async () => work.home,
    reload: async (agentId) => {
      log.push(`reload ${agentId}`);
      return { code: "", error: "" };
    },
    defer: (agentId) => {
      log.push(`defer ${agentId}`);
    },
    ...overrides,
  };
  return { deps: value, stored: () => stored };
}

test("every chat is bound in one write; a running one on another login restarts, a busy one after its turn", async () => {
  const log: string[] = [];
  const fake = deps(log);
  const result = await switchAll("personal", fake.deps);
  assert.deepEqual(result, { code: "", moved: 4, restarted: 2, failed: 0, skipped: 0, deferred: 1, error: "" });
  assert.deepEqual(log, ["write", "reload idle", "reload err", "defer busy"]);
  assert.deepEqual(fake.stored().agents, { idle: "personal", err: "personal", busy: "personal", shut: "personal", cx: "codex" });
});

test("a chat already running on the account, or on one of its former directories, is not restarted", async () => {
  const log: string[] = [];
  const moved = { ...personal, home: "/s/logins/new", formerHomes: [personal.home] };
  const fake = deps(log, {
    readRegistry: async () => ({ version: 2, accounts: [work, moved, codex], agents: {} }),
    running: async (chat) => (chat.id === "err" ? personal.home : "/s/logins/new"),
  });
  const result = await switchAll("personal", fake.deps);
  assert.equal(result.restarted, 0);
  assert.equal(log.filter((line) => line.startsWith("reload")).length, 0);
});

test("a chat whose login cannot be told is restarted to be sure", async () => {
  const log: string[] = [];
  const fake = deps(log, { running: async () => "" });
  const result = await switchAll("personal", fake.deps);
  assert.equal(result.restarted, 2);
});

test("a chat whose turn started meanwhile waits for its end instead of being cut off", async () => {
  const log: string[] = [];
  const fake = deps(log, { busyNow: async (agentId) => agentId === "idle" });
  const result = await switchAll("personal", fake.deps);
  assert.equal(result.restarted, 1);
  assert.equal(result.deferred, 2);
  assert.ok(log.includes("defer idle"));
  assert.ok(!log.includes("reload idle"));
});

test("a failed restart leaves a binding someone changed meanwhile alone", async () => {
  const log: string[] = [];
  let fake: ReturnType<typeof deps>;
  fake = deps(log, {
    reload: async (agentId) => {
      if (agentId === "idle") await fake.deps.update((current) => ({ ...current, agents: { ...current.agents, idle: "work" } }));
      return agentId === "idle" ? { code: "reload-failed" as const, error: "boom" } : { code: "", error: "" };
    },
  });
  await fake.deps.update((current) => ({ ...current, agents: { ...current.agents, idle: "codex" } }));
  await switchAll("personal", fake.deps);
  assert.equal(fake.stored().agents.idle, "work", "the meanwhile switch stands");
});

test("a restart that fails puts the chat's previous binding back", async () => {
  const log: string[] = [];
  const fake = deps(log, { reload: async (agentId) => (agentId === "idle" ? { code: "reload-failed" as const, error: "boom" } : { code: "", error: "" }) });
  const result = await switchAll("personal", fake.deps);
  assert.equal(result.failed, 1);
  assert.equal(result.error, "boom");
  assert.equal(fake.stored().agents.idle, "work");
  assert.equal(fake.stored().agents.err, "personal");
});

test("a running chat whose first turn is not saved is not restarted, it moves when it next opens", async () => {
  const log: string[] = [];
  const young = new Date().toISOString();
  const fake = deps(log, {
    chats: async () => [{ id: "fresh", provider: "claude", status: "idle", sessionId: "s1", createdAt: young }],
    hasTranscript: async () => false,
  });
  const result = await switchAll("personal", fake.deps);
  assert.equal(result.skipped, 1);
  assert.equal(result.restarted, 0);
  assert.equal(fake.stored().agents.fresh, "personal");
});

test("a chat of another provider keeps its account", async () => {
  const fake = deps([]);
  await switchAll("personal", fake.deps);
  assert.equal(fake.stored().agents.cx, "codex");
});

test("a target the hook could not act on is refused before anything is touched", async () => {
  const log: string[] = [];
  const loggedOut = deps(log, { identify: async () => ({ loggedIn: false, email: "", orgName: "", subscriptionType: "" }) });
  const result = await switchAll("work", loggedOut.deps);
  assert.equal(result.code, "not-logged-in");
  assert.deepEqual(log, []);
  assert.equal((await switchAll("gone", deps(log).deps)).code, "unknown-account");
  assert.deepEqual(log, []);
});

test("no chats of the provider still records the default", async () => {
  const log: string[] = [];
  const fake = deps(log, { chats: async () => [] });
  const result = await switchAll("personal", fake.deps);
  assert.deepEqual(result, { code: "", moved: 0, restarted: 0, failed: 0, skipped: 0, deferred: 0, error: "" });
  assert.deepEqual(log, ["write"]);
  assert.deepEqual(fake.stored().defaults, { claude: "personal" });
});

test("the account becomes its provider's default, other providers' defaults stay", async () => {
  const log: string[] = [];
  const fake = deps(log);
  const before = await fake.deps.readRegistry();
  await fake.deps.update(() => ({ ...before, defaults: { codex: "codex", claude: "work" } }));
  await switchAll("personal", fake.deps);
  assert.deepEqual(fake.stored().defaults, { codex: "codex", claude: "personal" });
});

test("a refused move leaves the default alone", async () => {
  const log: string[] = [];
  const fake = deps(log, { identify: async () => ({ loggedIn: false, email: "", orgName: "", subscriptionType: "" }) });
  await switchAll("work", fake.deps);
  assert.equal(fake.stored().defaults, undefined);
});

test("listChats follows every page and leaves archived chats out", async () => {
  const pages = [
    {
      entries: [{ agent: { id: "a", provider: "claude", status: "idle", archivedAt: null, persistence: { sessionId: "s-a" } } }],
      pageInfo: { hasMore: true, nextCursor: "p2", prevCursor: null },
    },
    {
      entries: [
        { agent: { id: "b", provider: "codex", status: "closed" } },
        { agent: { id: "old", provider: "claude", status: "closed", archivedAt: "2026-10-01T00:00:00Z" } },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: "p1" },
    },
  ];
  const cursors: Array<string | undefined> = [];
  const paseo = {
    agents: {
      list: async (options: { page: { cursor?: string } }) => {
        cursors.push(options.page.cursor);
        return pages[cursors.length - 1];
      },
    },
  } as unknown as PaseoApi;
  assert.deepEqual(await listChats(paseo), [
    { id: "a", provider: "claude", status: "idle", sessionId: "s-a", createdAt: null },
    { id: "b", provider: "codex", status: "closed", sessionId: null, createdAt: null },
  ]);
  assert.deepEqual(cursors, [undefined, "p2"]);
});

test("moving all chats clears every workspace's account for the provider, and only for it", async () => {
  const fake = deps([]);
  const seeded = await fake.deps.readRegistry();
  await fake.deps.update(() => ({
    ...seeded,
    workspaces: { wks_1: { claude: "work" }, wks_2: { claude: "work", codex: "codex" } },
  }));
  await switchAll("personal", fake.deps);
  assert.deepEqual(fake.stored().workspaces, { wks_2: { codex: "codex" } });
});

test("an idle chat with a subagent still running waits for it, like a busy one", async () => {
  const log: string[] = [];
  const fake = deps(log, { subagentsWorking: async (chat) => chat.id === "idle" });
  const result = await switchAll("personal", fake.deps);
  assert.ok(log.includes("defer idle"));
  assert.ok(!log.includes("reload idle"));
  assert.equal(result.deferred, 2);
});

test("a Codex account only becomes the default: no Codex chat is moved or restarted", async () => {
  const log: string[] = [];
  const fake = deps(log);
  const result = await switchAll("codex", fake.deps);
  assert.deepEqual(result, { code: "", moved: 0, restarted: 0, failed: 0, skipped: 0, deferred: 0, error: "" });
  assert.equal(fake.stored().defaults?.codex, "codex");
  assert.equal(fake.stored().agents.cx, "codex", "the Codex chat keeps the binding it had");
  assert.ok(!log.some((line) => line.startsWith("reload") || line.startsWith("defer")));
});
