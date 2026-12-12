import { test } from "node:test";
import assert from "node:assert/strict";
import type { Identity } from "../shared/parse.ts";
import type { Account, Registry } from "../shared/registry.ts";
import { type ChatsInput, chatsRpc } from "./capabilities.ts";
import type { ChatLookup } from "./chatAccount.ts";
import { type ChatsDeps, type ChatsPage, readChatsAccounts } from "./chatsAccounts.ts";
import { type LimitsView, viewLimits } from "./limits.ts";
import { createSessionDirs } from "./sessionDir.ts";

const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DEFAULT_DIR = "/Users/me/.claude";

const one = { id: "account-1", label: "Personal", provider: "claude" as const, home: "/Users/me/.claude-account-1" };
const five = { id: "account-5", label: "Work", provider: "claude" as const, home: "/Users/me/.claude-account-5" };
const cdx = { id: "cdx", label: "Codex one", provider: "codex" as const, home: "/Users/me/.codex-account-1" };

const input = (overrides: Partial<ChatsInput> = {}): ChatsInput => chatsRpc.input.parse(overrides);

/** A chat as Paseo lists it, active `hoursAgo` before NOW. */
function listed(id: string, hoursAgo: number, overrides: Partial<ChatLookup["agent"]> = {}): ChatLookup {
  return {
    agent: {
      id,
      provider: "claude",
      cwd: `/Users/me/projects/${id}`,
      title: `Chat ${id}`,
      status: "running",
      updatedAt: new Date(NOW - hoursAgo * HOUR).toISOString(),
      ...overrides,
    },
    project: { projectName: `project-${id}` },
  };
}

const limitsView = (left: number): LimitsView =>
  viewLimits(
    {
      state: "ok",
      fiveHour: { utilization: 100 - left, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
      sevenDay: { utilization: 10, resetsAt: new Date(NOW + 72 * HOUR).toISOString() },
      error: "",
    } as never,
    { measuredAt: NOW - 60_000, heldUntil: null } as never,
    NOW,
  );

const who = (email: string, loggedIn = true): Identity => ({ loggedIn, email, orgName: "", subscriptionType: "max" }) as Identity;

interface Harness {
  deps: ChatsDeps;
  pages: Array<{ statuses: string[]; cursor: string | null }>;
  identities: string[];
  limits: string[];
  registryReads: () => number;
  liveAsked: string[];
}

/** Paseo's chats come in pages of `pageSize`, newest first, filtered by status the way Paseo does. */
function harness(
  chats: ChatLookup[],
  options: {
    agents?: Record<string, string>;
    accounts?: Account[];
    pageSize?: number;
    running?: Record<string, string>;
    identity?: (account: Account) => Promise<Identity | null>;
    limits?: (account: Account) => Promise<LimitsView>;
    budgetMs?: number;
  } = {},
): Harness {
  const pages: Harness["pages"] = [];
  const identities: string[] = [];
  const limits: string[] = [];
  const liveAsked: string[] = [];
  let reads = 0;
  const registry: Registry = { version: 2, accounts: options.accounts ?? [one, five, cdx], agents: options.agents ?? {} };
  const pageSize = options.pageSize ?? 100;
  const deps: ChatsDeps = {
    readRegistry: async () => {
      reads += 1;
      return registry;
    },
    live: async (agentId) => {
      liveAsked.push(agentId);
      const dir = options.running?.[agentId];
      return dir === undefined ? { found: false, configDir: null } : { found: true, configDir: null, credentialDir: dir };
    },
    ledger: () => undefined,
    defaultDir: () => DEFAULT_DIR,
    list: async (statuses, cursor): Promise<ChatsPage> => {
      pages.push({ statuses, cursor });
      const matching = chats.filter((chat) => statuses.includes(chat.agent.status));
      const start = cursor === null ? 0 : Number(cursor);
      const end = start + pageSize;
      return { entries: matching.slice(start, end), nextCursor: end < matching.length ? String(end) : null };
    },
    family: async (provider) =>
      provider === "claude-work" ? { family: "claude", configDir: null } : provider === "claude" || provider === "codex" ? { family: provider, configDir: null } : null,
    identity:
      options.identity ??
      (async (account) => {
        identities.push(account.id);
        return who(`${account.id}@example.com`);
      }),
    limits:
      options.limits ??
      (async (account) => {
        limits.push(account.id);
        return limitsView(account.id === "account-1" ? 80 : 30);
      }),
    now: () => NOW,
    budgetMs: options.budgetMs,
  };
  return { deps, pages, identities, limits, registryReads: () => reads, liveAsked };
}

test("by default only working chats are asked of Paseo, with no window", async () => {
  const h = harness([listed("a", 0.1), listed("b", 30, { status: "idle" }), listed("c", 300, { status: "initializing" })], {
    agents: { a: "account-1", c: "account-5" },
  });
  const answer = await readChatsAccounts(input(), h.deps);
  assert.deepEqual(h.pages[0]!.statuses.sort(), ["initializing", "running"]);
  assert.deepEqual(answer.chats.map((row) => row.agentId), ["a", "c"]);
  assert.equal(answer.error, "");
  assert.equal(answer.applied, "working chats, newest 20");
  const a = answer.chats[0]!;
  assert.equal(a.state, "working");
  assert.equal(a.project, "project-a");
  assert.equal(a.account, "account-1");
  assert.equal(a.accountName, "Personal");
  assert.equal(a.email, "account-1@example.com");
  assert.equal(a.subscriptionType, "max");
  assert.equal(a.basis, "binding");
  assert.equal(a.fiveHourLeft, 80);
  assert.equal(a.sevenDayLeft, 90);
  assert.equal(a.fiveHourResetsIn, "2 h");
  assert.equal(a.lastActivityAt, new Date(NOW - 0.1 * HOUR).toISOString());
  assert.equal(a.lastActivityAgo, "6 min ago");
});

test("asking for idle or closed chats without a window takes the last 24 hours and stops at the first older chat", async () => {
  const chats = [listed("a", 1, { status: "idle" }), listed("b", 23, { status: "closed" }), listed("c", 25, { status: "idle" }), listed("d", 26, { status: "closed" })];
  const h = harness(chats, { pageSize: 1 });
  const answer = await readChatsAccounts(input({ states: ["idle", "closed"] }), h.deps);
  assert.deepEqual(answer.chats.map((row) => row.agentId), ["a", "b"]);
  assert.deepEqual(answer.chats.map((row) => row.state), ["idle", "closed"]);
  // Pages 1 and 2 hold a and b, page 3 holds c, which is older: page 4 is never asked for.
  assert.equal(h.pages.length, 3);
  assert.equal(answer.applied, "idle, closed chats, active in the last 1 d, newest 20");
});

test("activeWithinHours and activeSince set the window, and the working chats obey it too", async () => {
  const chats = [listed("a", 1), listed("b", 5), listed("c", 50)];
  const within = await readChatsAccounts(input({ activeWithinHours: 6 }), harness(chats).deps);
  assert.deepEqual(within.chats.map((row) => row.agentId), ["a", "b"]);
  const since = await readChatsAccounts(input({ activeSince: new Date(NOW - 2 * HOUR).toISOString() }), harness(chats).deps);
  assert.deepEqual(since.chats.map((row) => row.agentId), ["a"]);
  const wide = await readChatsAccounts(input({ activeWithinHours: 720 }), harness(chats).deps);
  assert.deepEqual(wide.chats.map((row) => row.agentId), ["a", "b", "c"]);
});

test("both windows at once, or a date that is not one, are refused before Paseo is asked", async () => {
  const h = harness([listed("a", 1)]);
  const both = await readChatsAccounts(input({ activeWithinHours: 2, activeSince: "2026-12-12T00:00:00Z" }), h.deps);
  assert.match(both.error, /not both/);
  const bad = await readChatsAccounts(input({ activeSince: "yesterday-ish" }), h.deps);
  assert.match(bad.error, /not a date/);
  assert.equal(h.pages.length, 0);
  assert.deepEqual(bad.chats, []);
});

test("only the newest `limit` chats are resolved; the rest are counted in more", async () => {
  const chats = Array.from({ length: 5 }, (_, index) => listed(`c${index}`, index + 1));
  const h = harness(chats);
  const answer = await readChatsAccounts(input({ limit: 2 }), h.deps);
  assert.deepEqual(answer.chats.map((row) => row.agentId), ["c0", "c1"]);
  assert.equal(answer.total, 5);
  assert.equal(answer.more, 3);
  assert.deepEqual(h.liveAsked, ["c0", "c1"]);
});

test("each account's login and usage are read once however many chats run on it, and the registry once", async () => {
  const chats = [listed("a", 1), listed("b", 2), listed("c", 3), listed("d", 4)];
  const h = harness(chats, { agents: { a: "account-1", b: "account-1", c: "account-5", d: "account-1" } });
  const answer = await readChatsAccounts(input(), h.deps);
  assert.deepEqual(h.identities.sort(), ["account-1", "account-5"]);
  assert.deepEqual(h.limits.sort(), ["account-1", "account-5"]);
  assert.equal(h.registryReads(), 1);
  assert.deepEqual(answer.chats.map((row) => row.fiveHourLeft), [80, 80, 30, 80]);
});

test("one process listing serves every chat of a call", async () => {
  let listings = 0;
  const sessionDir = createSessionDirs(10_000, async () => {
    listings += 1;
    return [
      `/Users/me/.local/bin/claude PASEO_AGENT_ID=a CLAUDE_SECURESTORAGE_CONFIG_DIR=${five.home}`,
      `/Users/me/.local/bin/claude PASEO_AGENT_ID=b CLAUDE_SECURESTORAGE_CONFIG_DIR=${one.home}`,
    ].join("\n");
  });
  const h = harness([listed("a", 1), listed("b", 2), listed("c", 3)], { agents: { a: "account-1", c: "account-1" } });
  const answer = await readChatsAccounts(input(), { ...h.deps, live: (agentId, provider) => sessionDir(agentId, { provider }) });
  assert.equal(listings, 1);
  assert.deepEqual(
    answer.chats.map((row) => [row.agentId, row.account, row.basis]),
    [
      ["a", "account-5", "process"],
      ["b", "account-1", "process"],
      ["c", "account-1", "binding"],
    ],
  );
  assert.match(answer.chats[0]!.note, /binding says account-1/);
});

test("an account slower than the budget comes back without numbers, and the call does not wait for it", async () => {
  // Late, not never: a promise that never settles would not keep the test alive to fail it.
  const late = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 600));
  const h = harness([listed("a", 1), listed("b", 2)], {
    agents: { a: "account-1", b: "account-5" },
    budgetMs: 40,
    identity: async (account) => (account.id === "account-5" ? late(who("five@example.com")) : who("one@example.com")),
    limits: async (account) => (account.id === "account-5" ? late(limitsView(10)) : limitsView(70)),
  });
  // The budget counts from the real clock here.
  const started = Date.now();
  const answer = await readChatsAccounts(input(), { ...h.deps, now: () => Date.now() });
  assert.ok(Date.now() - started < 400, `answered after ${Date.now() - started} ms`);
  const [a, b] = answer.chats;
  assert.equal(a!.fiveHourLeft, 70);
  assert.equal(b!.account, "account-5");
  assert.equal(b!.email, "");
  assert.equal(b!.usage, "not-measured");
  assert.equal(b!.fiveHourLeft, null);
});

test("archived chats and chats of providers the plugin does not manage are left out; a profile counts as its provider", async () => {
  const chats = [
    listed("a", 1, { archivedAt: new Date(NOW).toISOString() }),
    listed("b", 2, { provider: "opencode" }),
    listed("c", 3, { provider: "claude-work" }),
  ];
  const answer = await readChatsAccounts(input(), harness(chats, { agents: { c: "account-5" } }).deps);
  assert.deepEqual(answer.chats.map((row) => [row.agentId, row.provider, row.account]), [["c", "claude", "account-5"]]);
  assert.equal(answer.total, 1);
});

test("a Codex account is named without usage, and a logged-out login reads as unauthorised", async () => {
  const h = harness([listed("x", 1, { provider: "codex" }), listed("y", 2)], {
    agents: { x: "cdx", y: "account-1" },
    identity: async (account) => who(`${account.id}@example.com`, account.id !== "account-1"),
  });
  const answer = await readChatsAccounts(input(), h.deps);
  const [x, y] = answer.chats;
  assert.equal(x!.account, "cdx");
  assert.equal(x!.usage, "unsupported");
  assert.ok(!h.limits.includes("cdx"), "a Codex account is never measured");
  assert.equal(y!.usage, "unauthorised");
  assert.equal(y!.fiveHourLeft, null);
});

test("a chat whose account cannot be told has no account and no numbers, never the default's", async () => {
  const answer = await readChatsAccounts(input(), harness([listed("a", 1)]).deps);
  const [a] = answer.chats;
  assert.equal(a!.account, "");
  assert.equal(a!.basis, "none");
  assert.equal(a!.usage, "not-measured");
});

test("the contract takes the working chats and 20 rows by default, and refuses a limit over 50", () => {
  assert.deepEqual(chatsRpc.input.parse({}), { states: ["working"], limit: 20 });
  assert.equal(chatsRpc.input.safeParse({ limit: 51 }).success, false);
  assert.equal(chatsRpc.input.safeParse({ states: [] }).success, false);
  assert.equal(chatsRpc.input.safeParse({ states: ["stopped"] }).success, false);
  assert.equal(chatsRpc.input.safeParse({ activeWithinHours: 0 }).success, false);
});
