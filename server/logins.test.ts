import { test } from "node:test";
import assert from "node:assert/strict";
import type { Registry } from "../shared/registry.ts";
import {
  RELOGIN_TTL_MS,
  type KeeperDeps,
  addLostAccount,
  createLoginKeeper,
  followRenames,
  dropStaleRelogins,
  observeLogins,
  reloginHomes,
  sameLogin,
  settleRelogin,
  startRelogin,
} from "./logins.ts";

const ANNA = { email: "anna@example.com", orgName: "anna@example.com's Organization" };
const BOB = { email: "bob@example.com", orgName: "bob@example.com's Organization" };

function registry(over: Partial<Registry> = {}): Registry {
  return {
    version: 2,
    accounts: [
      { id: "sends", label: "sends", provider: "claude", home: "/p/sends/.claude-data" },
      { id: "account-7", label: "account-7", provider: "claude", home: "/u/.claude-account-7" },
    ],
    agents: { chat1: "sends" },
    hidden: [],
    ...over,
  };
}

test("one login is the same address in the same organisation, the address in any case", () => {
  assert.ok(sameLogin(ANNA, { ...ANNA, email: "ANNA@example.com" }));
  assert.ok(!sameLogin(ANNA, { ...ANNA, orgName: "Acme" }));
  assert.ok(!sameLogin(ANNA, BOB));
});

test("the organisation's id decides over its name, and a name that was not read matches any", () => {
  assert.ok(sameLogin({ ...ANNA, orgId: "o1" }, { ...ANNA, orgName: "Renamed", orgId: "o1" }), "a renamed organisation");
  assert.ok(!sameLogin({ ...ANNA, orgId: "o1" }, { ...ANNA, orgId: "o2" }), "the same name, another organisation");
  assert.ok(sameLogin(ANNA, { ...ANNA, orgName: "" }));
});

test("an account with no remembered login remembers the one its directory holds", () => {
  const before = registry();
  const { registry: after, lost } = observeLogins(before, [{ accountId: "sends", login: ANNA }]);
  assert.deepEqual(after.accounts[0]!.login, ANNA);
  assert.deepEqual(lost, []);
});

test("an account named after its random directory takes its login's name, and everything bound to it follows", () => {
  const id = "3cb75c53-7e83-4624-9f30-29ed42f04229";
  const before = registry({
    accounts: [{ id, label: id, provider: "claude", home: `/s/logins/${id}` }],
    agents: { chat1: id },
    defaults: { claude: id },
    workspaces: { w1: { claude: id } },
  });
  const { registry: after } = observeLogins(before, [{ accountId: id, login: ANNA }]);
  assert.equal(after.accounts[0]!.id, "anna");
  assert.equal(after.accounts[0]!.label, "anna");
  assert.deepEqual(after.agents, { chat1: "anna" });
  assert.deepEqual(after.defaults, { claude: "anna" });
  assert.deepEqual(after.workspaces, { w1: { claude: "anna" } });
  assert.equal(observeLogins(registry(), [{ accountId: "sends", login: ANNA }]).registry.accounts[0]!.id, "sends", "a chosen name stays");
  const known = registry({ accounts: [{ id, label: id, provider: "claude", home: `/s/logins/${id}`, login: ANNA }], agents: { chat1: id } });
  const renamedKnown = observeLogins(known, [{ accountId: id, login: ANNA }]).registry;
  assert.equal(renamedKnown.accounts[0]!.id, "anna", "one that already remembers its login is renamed too");
  assert.deepEqual(renamedKnown.agents, { chat1: "anna" });
});

test("a binding written with an account's old name after it was renamed is pointed at the new one", () => {
  const id = "3cb75c53-7e83-4624-9f30-29ed42f04229";
  const before = registry({ accounts: [{ id: "anna", label: "anna", provider: "claude", home: "/s/logins/x" }], agents: { chat1: id }, defaults: { claude: id } });
  const after = followRenames(before, new Map([[id, "anna"]]));
  assert.deepEqual(after.agents, { chat1: "anna" });
  assert.deepEqual(after.defaults, { claude: "anna" });
  assert.equal(followRenames(after, new Map([[id, "anna"]])), after, "nothing stale, nothing written");
});

test("nothing new to remember returns the registry untouched, so nothing is written", () => {
  const before = registry({ accounts: [{ id: "sends", label: "sends", provider: "claude", home: "/p", login: ANNA }] });
  assert.equal(observeLogins(before, [{ accountId: "sends", login: ANNA }]).registry, before);
});

test("a login written over in its directory is kept as lost, and the account remembers the newcomer", () => {
  const before = registry({ accounts: [{ id: "sends", label: "sends", provider: "claude", home: "/p", login: ANNA }] });
  const { registry: after, lost } = observeLogins(before, [{ accountId: "sends", login: BOB }]);
  assert.deepEqual(after.accounts[0]!.login, BOB);
  assert.deepEqual(lost, [{ from: "sends", login: ANNA }]);
  assert.equal(after.agents.chat1, "sends", "the chats stay with the directory they run on");
});

test("a login written over but still held by another directory is not lost", () => {
  const before = registry({
    accounts: [
      { id: "sends", label: "sends", provider: "claude", home: "/p", login: ANNA },
      { id: "account-7", label: "account-7", provider: "claude", home: "/u/7", login: ANNA },
    ],
  });
  const { lost } = observeLogins(before, [
    { accountId: "sends", login: BOB },
    { accountId: "account-7", login: ANNA },
  ]);
  assert.deepEqual(lost, []);
});

test("a login written over that another account already remembers is not lost twice", () => {
  const before = registry({
    accounts: [
      { id: "sends", label: "sends", provider: "claude", home: "/p", login: ANNA },
      { id: "account-8", label: "account-8", provider: "claude", home: "/u/8", login: ANNA },
    ],
  });
  assert.deepEqual(observeLogins(before, [{ accountId: "sends", login: BOB }]).lost, []);
});

test("a lost login becomes a logged-out account of its own, named after its address", () => {
  const after = addLostAccount(registry(), { from: "sends", login: ANNA }, "/s/logins/x");
  assert.deepEqual(after.accounts.at(-1), { id: "anna", label: "anna", provider: "claude", home: "/s/logins/x", login: ANNA });
  assert.equal(addLostAccount(after, { from: "sends", login: { ...ANNA, orgName: "Acme" } }, "/s/logins/y").accounts.at(-1)!.id, "anna-2");
});

test("a sign-in for the same login moves the account to the fresh directory and hides the old one", () => {
  const started = startRelogin(
    registry({ accounts: [{ id: "account-7", label: "account-7", provider: "claude", home: "/u/7", login: ANNA }] }),
    "account-7",
    "/u/9",
    1_000,
  );
  assert.deepEqual([...reloginHomes(started)], ["/u/9"]);
  const { registry: after, outcome } = settleRelogin(started, "account-7", "/u/9", ANNA);
  assert.equal(outcome, "moved");
  assert.deepEqual(after.accounts[0], { id: "account-7", label: "account-7", provider: "claude", home: "/u/9", login: ANNA, formerHomes: ["/u/7"] });
  assert.deepEqual(after.hidden, ["/u/7"]);
});

test("a sign-in as somebody else leaves the account alone and adds the new login as its own account", () => {
  const started = startRelogin(
    registry({ accounts: [{ id: "account-7", label: "account-7", provider: "claude", home: "/u/7", login: ANNA }] }),
    "account-7",
    "/u/.claude-account-9",
    1_000,
  );
  const { registry: after, outcome } = settleRelogin(started, "account-7", "/u/.claude-account-9", BOB);
  assert.equal(outcome, "new-account");
  assert.deepEqual(after.accounts[0], { id: "account-7", label: "account-7", provider: "claude", home: "/u/7", login: ANNA });
  assert.deepEqual(after.accounts[1], { id: "bob", label: "bob", provider: "claude", home: "/u/.claude-account-9", login: BOB });
  assert.deepEqual(after.hidden, []);
});

test("a sign-in as somebody another account already remembers adds no second account", () => {
  const started = startRelogin(
    registry({
      accounts: [
        { id: "account-7", label: "account-7", provider: "claude", home: "/u/7", login: ANNA },
        { id: "bob", label: "bob", provider: "claude", home: "/u/b", login: BOB },
      ],
    }),
    "account-7",
    "/u/9",
    1_000,
  );
  const { registry: after } = settleRelogin(started, "account-7", "/u/9", BOB);
  assert.equal(after.accounts.length, 2);
  assert.equal(after.accounts[0]!.relogin, undefined);
});

test("an account that remembers no login takes whichever signs in", () => {
  const started = startRelogin(registry(), "account-7", "/u/9", 1_000);
  const { registry: after, outcome } = settleRelogin(started, "account-7", "/u/9", BOB);
  assert.equal(outcome, "moved");
  assert.equal(after.accounts[1]!.home, "/u/9");
});

test("an old directory another account still uses is not hidden", () => {
  const started = startRelogin(
    registry({
      accounts: [
        { id: "a", label: "a", provider: "claude", home: "/shared", login: ANNA },
        { id: "b", label: "b", provider: "claude", home: "/shared" },
      ],
    }),
    "a",
    "/u/9",
    1_000,
  );
  assert.deepEqual(settleRelogin(started, "a", "/u/9", ANNA).registry.hidden, []);
});

test("a sign-in replaced while it was being checked is not applied to the new directory", () => {
  const first = startRelogin(registry(), "sends", "/u/9", 1_000);
  const second = startRelogin(first, "sends", "/u/10", 2_000);
  const { registry: after, outcome } = settleRelogin(second, "sends", "/u/9", ANNA);
  assert.equal(outcome, "none");
  assert.equal(after, second);
});

test("settling with no sign-in under way changes nothing", () => {
  const before = registry();
  assert.deepEqual(settleRelogin(before, "sends", "/u/9", ANNA), { registry: before, outcome: "none", oldHome: "" });
});

test("a sign-in left unfinished for a day is given up", () => {
  const started = startRelogin(registry(), "sends", "/u/9", 1_000);
  assert.equal(dropStaleRelogins(started, 1_000 + RELOGIN_TTL_MS), started, "not yet");
  const dropped = dropStaleRelogins(started, 1_001 + RELOGIN_TTL_MS);
  assert.equal(dropped.accounts[0]!.relogin, undefined);
  assert.equal(dropped.accounts[0]!.home, "/p/sends/.claude-data");
});

function keeperWorld(initial: Registry, profiles: Record<string, typeof ANNA | null> = {}) {
  let stored = initial;
  const made: string[] = [];
  const moved: string[] = [];
  let n = 0;
  const deps: KeeperDeps = {
    readRegistry: async () => stored,
    update: async (change) => {
      stored = change(stored);
      return stored;
    },
    profile: async (home) => profiles[home] ?? null,
    newHome: () => `/s/logins/${++n}`,
    makeDir: async (path) => {
      made.push(path);
    },
    moveHistory: async (from, to) => {
      moved.push(`${from}->${to}`);
    },
    now: () => 10_000,
    log: () => {},
  };
  return { keeper: createLoginKeeper(deps), stored: () => stored, made, moved };
}

test("the keeper keeps a written-over login as an account, in one write, and makes its directory", async () => {
  const world = keeperWorld(registry({ accounts: [{ id: "sends", label: "sends", provider: "claude", home: "/p", login: ANNA }] }));
  await world.keeper.remember([{ accountId: "sends", login: BOB }]);
  assert.deepEqual(world.stored().accounts.map((a) => [a.id, a.home, a.login?.email]), [
    ["sends", "/p", "bob@example.com"],
    ["anna", "/s/logins/1", "anna@example.com"],
  ]);
  assert.deepEqual(world.made, ["/s/logins/1"]);
  const before = world.stored();
  await world.keeper.remember([{ accountId: "sends", login: BOB }]);
  assert.equal(world.stored(), before, "seen again, nothing is written");
});

test("the keeper reuses the directory a sign-in already waits on, so pressing twice leaves no orphan", async () => {
  const world = keeperWorld(registry());
  const first = await world.keeper.start("account-7");
  const second = await world.keeper.start("account-7");
  assert.equal(first, "/s/logins/1");
  assert.equal(second, first);
  assert.deepEqual(world.made, ["/s/logins/1"]);
  assert.equal(await world.keeper.start("nobody"), null);
});

test("the keeper finishes a sign-in once its directory holds a login, and moves the history", async () => {
  const world = keeperWorld(registry({ accounts: [{ id: "account-7", label: "a7", provider: "claude", home: "/u/7", login: ANNA }] }), {
    "/s/logins/1": ANNA,
  });
  await world.keeper.start("account-7");
  assert.equal(await world.keeper.settle(), true);
  const account = world.stored().accounts[0]!;
  assert.equal(account.home, "/s/logins/1");
  assert.equal(account.relogin, undefined);
  assert.deepEqual(world.moved, ["/u/7->/s/logins/1"]);
  assert.equal(await world.keeper.start("account-7"), "/s/logins/2", "a finished sign-in's directory is never handed out again");
});

test("the keeper waits while the directory holds no login yet, and a cancelled sign-in is gone", async () => {
  const world = keeperWorld(registry());
  await world.keeper.start("account-7");
  assert.equal(await world.keeper.settle(), false);
  assert.equal(world.stored().accounts[1]!.relogin?.home, "/s/logins/1");
  await world.keeper.cancel("account-7");
  assert.equal(world.stored().accounts[1]!.relogin, undefined);
});
