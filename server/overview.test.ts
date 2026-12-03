import { test } from "node:test";
import assert from "node:assert/strict";
import type { PaseoApi } from "./paseo.ts";
import type { AccountView } from "../shared/accounts.ts";
import { loginKey, loginName } from "../shared/identity.ts";
import { claudeNotFound } from "./discover.ts";
import type { Registry } from "../shared/registry.ts";
import {
  createOverview,
  createUsageRow,
  type OverviewDeps,
  type UsageReader,
  type UsageRowDeps,
} from "./overview.ts";
import type { UsageResult } from "./usage.ts";

const WORK = "/Users/me/.claude-work";
const PERSONAL = "/Users/me/.claude-personal";
const SPARE = "/Users/me/.claude-spare";

/** Every dependency is injected, so nothing here reaches through the API object. */
const paseo = {} as unknown as PaseoApi;

const workAccount = { id: "work", label: "Work", provider: "claude" as const, home: WORK };
const personalAccount = { id: "personal", label: "Personal", provider: "claude" as const, home: PERSONAL };

/** A row as `discover()` would return it, with `key` derived the way discovery does. */
function account(id: string, over: Partial<AccountView> = {}): AccountView {
  const email = over.email ?? "";
  const orgName = over.orgName ?? "";
  const home = over.home ?? id;
  const subscriptionType = over.subscriptionType ?? "";
  return {
    id,
    name: id.slice(id.lastIndexOf("/") + 1),
    home,
    provider: "claude",
    registered: true,
    key: loginKey({ email, orgName }, home),
    loggedIn: true,
    email,
    orgName,
    subscriptionType,
    accountIds: [],
    switchTo: "",
    isDefault: false,
    autoNow: false,
    usage: "unauthorised",
    fiveHour: null,
    sevenDay: null,
    usageErrorCode: "",
    usageError: "",
    usageAt: null,
    heldUntil: null,
    rateLimitTier: "",
    loginEndsAt: null,
    lastLogin: null,
    ...over,
  };
}

function meter(over: Partial<UsageResult> = {}): UsageResult {
  return { state: "ok", fiveHour: { utilization: 12, resetsAt: "x" }, sevenDay: null, error: "", ...over };
}

function usageReader(over: Partial<UsageReader> = {}): UsageReader {
  return {
    authorised: () => false,
    stale: () => true,
    cached: () => null,
    measure: async () => meter(),
    info: () => null,
    ...over,
  };
}

function deps(over: Partial<OverviewDeps> = {}): OverviewDeps {
  return {
    discover: async () => [account(WORK), account(PERSONAL)],
    readRegistry: async () => registry(),
    projects: {
      list: async () => [{ id: "p1", name: "Acme", path: "/Users/me/Work/acme" }],
    },
    usage: usageReader(),
    defaultDir: () => "/Users/me/.claude",
    log: () => {},
    ...over,
  };
}

function registry(over: Partial<Registry> = {}): Registry {
  return {
    version: 2,
    accounts: [workAccount, personalAccount],
    agents: {},
    ...over,
  };
}

test("registered accounts come back in registry order, with no error", async () => {
  const view = await createOverview(deps())(paseo);
  assert.deepEqual(
    view.accounts.map((row) => row.id),
    ["work", "personal"],
  );
  assert.equal(view.error, "");
});

test("the login new chats open on is marked as the default, and only that one", async () => {
  const view = await createOverview(deps({ readRegistry: async () => registry({ defaults: { claude: "personal" } }) }))(paseo);
  assert.deepEqual(
    view.accounts.map((row) => [row.id, row.isDefault]),
    [
      ["work", false],
      ["personal", true],
    ],
  );
});

test("refresh is passed through to discovery, and defaults to off", async () => {
  const seen: boolean[] = [];
  const overview = createOverview(
    deps({
      discover: async (_paths, refresh) => {
        seen.push(refresh);
        return [];
      },
    }),
  );
  await overview(paseo);
  await overview(paseo, true);
  assert.deepEqual(seen, [false, true]);
});

test("the project paths discovery is asked about are the ones Paseo knows", async () => {
  let seen: readonly string[] = [];
  await createOverview(
    deps({
      discover: async (paths) => {
        seen = paths;
        return [];
      },
    }),
  )(paseo);
  assert.deepEqual(seen, ["/Users/me/Work/acme"]);
});

test("every logged-in login is read on a poll, once per directory, bounded by the reader", async () => {
  let reads = 0;
  const view = await createOverview(
    deps({
      usage: usageReader({
        authorised: (dir) => dir === WORK,
        measure: async () => {
          reads += 1;
          return meter();
        },
      }),
    }),
  )(paseo);
  assert.equal(reads, 2);
  assert.equal(view.accounts[0]?.usage, "ok");
  assert.equal(view.accounts[1]?.usage, "ok");
});

test("a fresh cache answers instead of a second Keychain read", async () => {
  let reads = 0;
  const view = await createOverview(
    deps({
      usage: usageReader({
        authorised: () => true,
        stale: () => false,
        cached: () => meter({ state: "none" }),
        measure: async () => {
          reads += 1;
          return meter();
        },
      }),
    }),
  )(paseo);
  assert.equal(reads, 0);
  assert.equal(view.accounts[0]?.usage, "none");
});

test("Reload measures again over a fresh cache, and asks for identity afresh too", async () => {
  let reads = 0;
  const refreshes: boolean[] = [];
  const view = await createOverview(
    deps({
      discover: async (_paths, refresh) => {
        refreshes.push(refresh);
        return [account(WORK), account(PERSONAL)];
      },
      usage: usageReader({
        authorised: () => true,
        stale: (_dir, force) => force === true,
        cached: () => meter({ state: "none" }),
        measure: async () => {
          reads += 1;
          return meter();
        },
      }),
    }),
  )(paseo, false, true);
  assert.equal(reads, 2);
  assert.deepEqual(refreshes, [true]);
  assert.equal(view.accounts[0]?.usage, "ok");
});

test("one account's meter failing cannot blank the whole block", async () => {
  const lines: string[] = [];
  const view = await createOverview(
    deps({
      usage: usageReader({
        authorised: () => true,
        measure: async (dir) => {
          if (dir === WORK) throw new Error("the Keychain is locked");
          return meter();
        },
      }),
      log: (line) => lines.push(line),
    }),
  )(paseo);
  assert.equal(view.accounts[0]?.usage, "error");
  assert.match(view.accounts[0]?.usageError ?? "", /Keychain is locked/);
  // The other account, and the rest of the screen, are unaffected.
  assert.equal(view.accounts[1]?.usage, "ok");
  assert.equal(view.error, "");
  assert.equal(lines.length, 1);
});

test("nothing found on the machine is offered, of any provider, and nothing is listed as hidden", async () => {
  const view = await createOverview(
    deps({
      discover: async () => [
        account(WORK),
        account(PERSONAL),
        account(SPARE, { email: "new@example.com" }),
        account(CODEX, { provider: "codex", email: "bob@example.com" }),
      ],
      readRegistry: async () => registry({ hidden: [SPARE] }),
    }),
  )(paseo);
  assert.equal(view.accounts.some((row) => !row.registered), false);
  assert.deepEqual(view.hidden, []);
});

test("a directory the user deleted from the list is not offered back as a suggestion", async () => {
  // Delete only forgets: discovery still finds the directory, `hidden` keeps it out.
  const view = await createOverview(
    deps({
      discover: async () => [account(WORK), account(PERSONAL), account(SPARE)],
      readRegistry: async () => registry({ hidden: [SPARE] }),
    }),
  )(paseo);
  assert.equal(view.accounts.some((row) => row.registered === false), false);
  assert.equal(view.accounts.some((row) => row.home === SPARE), false);
});

test("a deleted registered account disappears and its home is not suggested either", async () => {
  const view = await createOverview(
    deps({ readRegistry: async () => registry({ accounts: [personalAccount], hidden: [WORK] }) }),
  )(paseo);
  assert.deepEqual(
    view.accounts.map((row) => row.id),
    ["personal"],
  );
});

test("nothing hidden means an empty list, not a missing one", async () => {
  const view = await createOverview(deps())(paseo);
  assert.deepEqual(view.hidden, []);
});

// Grouping: six directories, two logins and one logged-out directory

const SITE = "/Users/me/.claude-site";
const TOOLS = "/Users/me/.claude-tools";
const APEX = "/Users/me/.claude-apex";
const BETA = "/Users/me/.claude-beta";
const TEAM = "/Users/me/.claude-team";
const DEFAULT_DIR = "/Users/me/.claude";

const MAX_EMAIL = "alice@example.com";
const TEAM_EMAIL = "bob@example.com";

function groupedRegistry(over: Partial<Registry> = {}): Registry {
  return {
    version: 2,
    accounts: [
      { id: "default", label: "default", provider: "claude" as const, home: DEFAULT_DIR },
      { id: "team", label: "Team", provider: "claude" as const, home: TEAM },
      { id: "site", label: "Site", provider: "claude" as const, home: SITE },
      { id: "tools", label: "Tools", provider: "claude" as const, home: TOOLS },
      { id: "apex", label: "Apex", provider: "claude" as const, home: APEX },
      { id: "beta", label: "Beta", provider: "claude" as const, home: BETA },
    ],
    agents: {},
    ...over,
  };
}

function groupedDiscovered(): AccountView[] {
  return [
    account(DEFAULT_DIR, { loggedIn: false }),
    account(TEAM, { email: TEAM_EMAIL, orgName: "Acme", subscriptionType: "team" }),
    account(SITE, { email: MAX_EMAIL, subscriptionType: "max" }),
    account(TOOLS, { email: MAX_EMAIL, subscriptionType: "max" }),
    account(APEX, { email: MAX_EMAIL, subscriptionType: "max" }),
    account(BETA, { email: MAX_EMAIL, subscriptionType: "max" }),
  ];
}

test("four directories on one login collapse to one registered row carrying four sorted accountIds", async () => {
  const view = await createOverview(
    deps({ discover: async () => groupedDiscovered(), readRegistry: async () => groupedRegistry() }),
  )(paseo);
  const maxRow = view.accounts.find((row) => row.email === MAX_EMAIL);
  assert.deepEqual(maxRow?.accountIds, ["apex", "beta", "site", "tools"]);
  assert.equal(maxRow?.registered, true);
});

test("a second login, with one directory, stays its own registered row", async () => {
  const view = await createOverview(
    deps({ discover: async () => groupedDiscovered(), readRegistry: async () => groupedRegistry() }),
  )(paseo);
  const teamRow = view.accounts.find((row) => row.email === TEAM_EMAIL);
  assert.deepEqual(teamRow?.accountIds, ["team"]);
  assert.equal(teamRow?.orgName, "Acme");
  assert.equal(teamRow?.subscriptionType, "team");
});

test("every registered row carries what it takes to be named by its login, not by a folder", async () => {
  // The screen names rows through loginName, falling back to `name` when no login is known.
  const view = await createOverview(
    deps({ discover: async () => groupedDiscovered(), readRegistry: async () => groupedRegistry() }),
  )(paseo);
  const named = view.accounts
    .filter((row) => row.registered)
    .map((row) => loginName(row, "Personal", row.name));
  assert.deepEqual(named, [
    "default",
    "Acme · bob@example.com",
    "alice@example.com",
  ]);
});

test("no claude anywhere is its own state, not every subscription reporting a log-out", async () => {
  const view = await createOverview(
    deps({
      readRegistry: async () => groupedRegistry(),
      discover: async () => {
        throw claudeNotFound();
      },
    }),
  )(paseo);
  assert.equal(view.error, "claude-not-found");
  // Registered rows come from the registry, so they survive.
  assert.equal(view.accounts.length, 6);
  assert.equal(view.accounts.every((row) => !row.loggedIn), true);
});

test("a discovery failure that is not the missing binary still takes the screen down", async () => {
  await assert.rejects(
    createOverview(
      deps({
        discover: async () => {
          throw new Error("EACCES: permission denied, scandir '/Users/me'");
        },
      }),
    )(paseo),
    /EACCES/,
  );
});

test("a logged-out directory keeps its own registered row, with switchTo empty", async () => {
  const view = await createOverview(
    deps({ discover: async () => groupedDiscovered(), readRegistry: async () => groupedRegistry() }),
  )(paseo);
  const loggedOutRow = view.accounts.find((row) => row.accountIds.includes("default"));
  assert.equal(loggedOutRow?.loggedIn, false);
  assert.equal(loggedOutRow?.switchTo, "");
  assert.deepEqual(loggedOutRow?.accountIds, ["default"]);
});

test("six directories on two logins plus one log-out become three registered rows", async () => {
  const view = await createOverview(
    deps({ discover: async () => groupedDiscovered(), readRegistry: async () => groupedRegistry() }),
  )(paseo);
  assert.equal(view.accounts.filter((row) => row.registered).length, 3);
});

test("usage for a grouped row is read once, off switchTo's directory, not once per directory", async () => {
  const seen: string[] = [];
  const view = await createOverview(
    deps({
      discover: async () => groupedDiscovered(),
      readRegistry: async () => groupedRegistry(),
      usage: usageReader({
        authorised: (dir) => dir !== DEFAULT_DIR,
        measure: async (dir) => {
          seen.push(dir);
          return meter();
        },
      }),
    }),
  )(paseo);
  // The logged-out row has no switchTo and is never read.
  assert.deepEqual(seen.sort(), [APEX, TEAM].sort());
  const maxRow = view.accounts.find((row) => row.email === MAX_EMAIL);
  assert.equal(maxRow?.usage, "ok");
});

// The pill and this screen can pick different directories for one login, so usage
// follows whichever directory is already authorised.
test("usage prefers an already-authorised sibling over switchTo, so one authorisation counts on every surface", async () => {
  const seen: string[] = [];
  const view = await createOverview(
    deps({
      discover: async () => groupedDiscovered(),
      readRegistry: async () => groupedRegistry(),
      usage: usageReader({
        // Only `site` is authorised; switchTo is the lowest id, `apex`.
        authorised: (dir) => dir === SITE,
        measure: async (dir) => {
          seen.push(dir);
          return meter();
        },
      }),
    }),
  )(paseo);
  const maxRow = view.accounts.find((row) => row.email === MAX_EMAIL);
  assert.equal(maxRow?.switchTo, "apex");
  assert.equal(maxRow?.usage, "ok");
  assert.deepEqual(seen.filter((dir) => dir !== TEAM), [SITE]);
});

// The row `id` the client acts on must name the directory switchTo names.
test("the bridge id follows switchTo, not the lowest accountId, when the lowest member cannot be switched to", async () => {
  const view = await createOverview(
    deps({
      discover: async () => [
        account(DEFAULT_DIR, { loggedIn: false }),
        account(TEAM, { email: TEAM_EMAIL, orgName: "Acme", subscriptionType: "team" }),
        // `apex` sorts lowest but cannot be switched to.
        account(APEX, { email: MAX_EMAIL, subscriptionType: "max", loggedIn: false }),
        account(SITE, { email: MAX_EMAIL, subscriptionType: "max" }),
        account(TOOLS, { email: MAX_EMAIL, subscriptionType: "max" }),
        account(BETA, { email: MAX_EMAIL, subscriptionType: "max" }),
      ],
      readRegistry: async () => groupedRegistry(),
    }),
  )(paseo);
  const maxRow = view.accounts.find((row) => row.email === MAX_EMAIL);
  assert.equal(maxRow?.switchTo, "beta"); // the lowest of the three that are logged in
  assert.equal(maxRow?.id, "beta");
});

function rowDeps(over: Partial<UsageRowDeps> = {}): UsageRowDeps {
  return {
    knownHomes: async () => [WORK, PERSONAL],
    identify: async () => ({ loggedIn: true, email: "bob@example.com", orgName: "Acme", subscriptionType: "team" }),
    usage: usageReader(),
    defaultDir: () => "/Users/me/.claude",
    ...over,
  };
}

test("a measured row carries the identity and the meter together", async () => {
  const manual: boolean[] = [];
  const fresh: boolean[] = [];
  const row = await createUsageRow(
    rowDeps({
      identify: async (_dir, refresh) => {
        fresh.push(refresh);
        return { loggedIn: true, email: "bob@example.com", orgName: "Acme", subscriptionType: "team" };
      },
      usage: usageReader({
        measure: async (_dir, _default, isManual) => {
          manual.push(isManual);
          return meter();
        },
      }),
    }),
  )(paseo, WORK);
  assert.equal(row.id, WORK);
  assert.equal(row.name, "work");
  assert.equal(row.email, "bob@example.com");
  assert.equal(row.usage, "ok");
  assert.equal(row.usageErrorCode, "");
  // A manual read waits for the Keychain dialog and bypasses the identity cache.
  assert.deepEqual(manual, [true]);
  assert.deepEqual(fresh, [true]);
  // One directory, no grouping: accountIds and switchTo are attached by the caller.
  assert.equal(row.key, loginKey({ email: "bob@example.com", orgName: "Acme" }, WORK));
  assert.equal(row.subscriptionType, "team");
  assert.deepEqual(row.accountIds, []);
  assert.equal(row.switchTo, "");
});

test("a directory nobody discovered answers a case, not a measurement", async () => {
  let measured = false;
  const row = await createUsageRow(
    rowDeps({
      usage: usageReader({
        measure: async () => {
          measured = true;
          return meter();
        },
      }),
    }),
  )(paseo, "/Users/me/.claude-gone");
  assert.equal(row.usageErrorCode, "unknown-account");
  assert.equal(row.usage, "error");
  // A case the client can translate, not a sentence in the daemon's language.
  assert.equal(row.usageError, "");
  assert.equal(row.loggedIn, false);
  assert.equal(measured, false);
  assert.deepEqual(row.accountIds, []);
  assert.equal(row.switchTo, "");
});

test("a per-job directory is its own account, not an unknown one", async () => {
  const job = "/Users/me/Work/acme/.claude-data";
  const row = await createUsageRow(rowDeps({ knownHomes: async () => [WORK, job] }))(paseo, job);
  assert.equal(row.usageErrorCode, "");
  assert.equal(row.name, "acme");
});

test("a registered directory outside both discovery families is measurable, not a ghost", async () => {
  // Connect accepts any absolute path, such as one on an external disk.
  const external = "/Volumes/Work/claude-data";
  const row = await createUsageRow(rowDeps({ knownHomes: async () => [WORK, PERSONAL, external] }))(paseo, external);
  assert.equal(row.usageErrorCode, "");
  assert.equal(row.loggedIn, true);
});

// Providers

const CODEX = "/Users/me/.codex-work";
const codexAccount = { id: "cdx", label: "Codex", provider: "codex" as const, home: CODEX };

test("a registered codex row can be switched to whenever it is logged in", async () => {
  const view = await createOverview(
    deps({
      discover: async () => [account(CODEX, { provider: "codex", email: "bob@example.com" })],
      readRegistry: async () => registry({ accounts: [codexAccount] }),
    }),
  )(paseo);
  const row = view.accounts.find((row) => row.accountIds.includes("cdx"));
  assert.equal(row?.provider, "codex");
  assert.equal(row?.switchTo, "cdx");
  assert.equal(row?.usage, "unsupported");
});

test("a registered row that is logged out cannot be switched to", async () => {
  const view = await createOverview(
    deps({
      discover: async () => [account(CODEX, { provider: "codex", loggedIn: false })],
      readRegistry: async () => registry({ accounts: [codexAccount] }),
    }),
  )(paseo);
  assert.equal(view.accounts.find((row) => row.accountIds.includes("cdx"))?.switchTo, "");
});

test("a registered claude row can be switched to whenever it is logged in", async () => {
  const view = await createOverview(
    deps({
      discover: async () => [
        account(WORK, { email: "alice@example.com" }),
        account(PERSONAL, { email: "bob@example.com" }),
      ],
      readRegistry: async () => registry({ accounts: [workAccount, personalAccount] }),
    }),
  )(paseo);
  assert.equal(view.accounts.find((row) => row.accountIds.includes("work"))?.switchTo, "work");
  assert.equal(view.accounts.find((row) => row.accountIds.includes("personal"))?.switchTo, "personal");
});

// A chat running on another account rewrites the login cached in its project's `.claude.json`,
// so discovery (which reads that cache) can report another project's login for a directory.
test("a project whose cached login was rewritten keeps its own row", async () => {
  const rewritten = () => [
    account(WORK, { email: "bob@example.com", orgName: "Personal" }),
    account(PERSONAL, { email: "bob@example.com", orgName: "Personal" }),
  ];
  const merged = await createOverview(deps({ discover: async () => rewritten() }))(paseo);
  assert.equal(merged.accounts.filter((row) => row.registered).length, 1, "without its own login the two read as one");

  const view = await createOverview(
    deps({
      discover: async () => rewritten(),
      profile: async (home) => (home === WORK ? { email: "alice@example.com", orgName: "Acme", orgId: "org-acme", rateLimitTier: "" } : null),
    }),
  )(paseo);
  const registered = view.accounts.filter((row) => row.registered);
  assert.equal(registered.length, 2);
  assert.equal(registered.find((row) => row.accountIds.includes("work"))?.orgName, "Acme");
  assert.equal(registered.find((row) => row.accountIds.includes("personal"))?.orgName, "Personal");
});

test("Reload asks each login again rather than answering from memory", async () => {
  const refreshes: boolean[] = [];
  const overview = createOverview(
    deps({
      profile: async (_home, refresh) => {
        refreshes.push(refresh);
        return null;
      },
    }),
  );
  await overview(paseo);
  await overview(paseo, false, true);
  assert.deepEqual(refreshes, [false, false, true, true]);
});

test("a row says when its numbers were measured, from the directory that gave them", async () => {
  const shared = { email: "a@x", orgName: "Acme" };
  const rows = createOverview(
    deps({
      discover: async () => [account(WORK, shared), account(PERSONAL, shared)],
      readRegistry: async () => registry(),
      usage: usageReader({
        measure: async (dir) => (dir === WORK ? meter({ state: "expired", fiveHour: null }) : meter()),
        info: (dir) => (dir === WORK ? { measuredAt: 111, heldUntil: null } : { measuredAt: 222, heldUntil: 999 }),
      }),
    }),
  );
  const view = await rows(paseo);
  assert.equal(view.accounts.length, 1);
  assert.equal(view.accounts[0]?.usage, "ok");
  assert.equal(view.accounts[0]?.usageAt, 222);
  assert.equal(view.accounts[0]?.heldUntil, 999);
});

test("a row carries the login's rate limit tier", async () => {
  const view = await createOverview(
    deps({
      discover: async () => [account(WORK, { email: "a@x", orgName: "Acme" })],
      readRegistry: async () => registry({ accounts: [workAccount] }),
      profile: async () => ({ email: "a@x", orgName: "Acme", orgId: "o", rateLimitTier: "default_claude_max_20x" }),
    }),
  )(paseo);
  assert.equal(view.accounts[0]?.rateLimitTier, "default_claude_max_20x");
});

test("only logins Anthropic itself named are reported as seen, never the rewritable cache", async () => {
  const seen: Array<{ accountId: string; login: { email: string; orgName: string; orgId?: string } }>[] = [];
  await createOverview(
    deps({
      discover: async () => [account(WORK, { email: "cache@example.com" }), account(PERSONAL, { email: "cache2@example.com" })],
      profile: async (home) => (home === WORK ? { email: "alice@example.com", orgName: "Acme", orgId: "org-acme", rateLimitTier: "" } : null),
      onVerified: (list) => seen.push(list),
    }),
  )(paseo);
  assert.deepEqual(seen, [[{ accountId: "work", login: { email: "alice@example.com", orgName: "Acme", orgId: "org-acme" } }]]);
});

test("a row with no login is named after the login its account remembers", async () => {
  const anna = { email: "anna@example.com", orgName: "" };
  const view = await createOverview(
    deps({
      discover: async () => [account(WORK, { loggedIn: false }), account(PERSONAL, { email: "bob@example.com" })],
      readRegistry: async () => registry({ accounts: [{ ...workAccount, login: anna }, personalAccount] }),
    }),
  )(paseo);
  const work = view.accounts.find((row) => row.accountIds.includes("work"))!;
  assert.equal(work.loggedIn, false);
  assert.deepEqual(work.lastLogin, anna);
  assert.equal(work.email, "", "the row is still not logged in");
  assert.equal(view.accounts.find((row) => row.accountIds.includes("personal"))!.lastLogin, null);
});

test("a registered directory discovery does not scan is identified on its own", async () => {
  const fresh = "/Users/me/.paseo-claude-accounts/logins/x";
  const asked: string[] = [];
  const view = await createOverview(
    deps({
      readRegistry: async () => registry({ accounts: [{ ...workAccount, home: fresh }, personalAccount] }),
      identify: async (dir) => {
        asked.push(dir);
        return { loggedIn: true, email: "anna@example.com", orgName: "", subscriptionType: "max" };
      },
    }),
  )(paseo);
  assert.deepEqual(asked, [fresh], "a directory discovery found is not asked twice");
  const work = view.accounts.find((row) => row.accountIds.includes("work"))!;
  assert.equal(work.loggedIn, true);
  assert.equal(work.email, "anna@example.com");
});

test("a remembered login that another account holds live gets no row of its own to sign in again", async () => {
  const anna = { email: "anna@example.com", orgName: "" };
  const view = await createOverview(
    deps({
      discover: async () => [account(WORK, { loggedIn: false }), account(PERSONAL, { email: "anna@example.com" })],
      readRegistry: async () => registry({ accounts: [{ ...workAccount, login: anna }, personalAccount] }),
    }),
  )(paseo);
  assert.equal(view.accounts.find((row) => row.accountIds.includes("work"))!.lastLogin, null);
});

test("a row carries when its login ends, from the directory its usage was read from", async () => {
  const view = await createOverview(
    deps({ usage: usageReader({ info: () => ({ measuredAt: 1, heldUntil: null, loginEndsAt: 77 }) }) }),
  )(paseo);
  assert.equal(view.accounts[0]!.loginEndsAt, 77);
});
