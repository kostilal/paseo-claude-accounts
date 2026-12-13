import { test } from "node:test";
import assert from "node:assert/strict";
import type { Registry } from "../shared/registry.ts";
import { AUTO } from "../shared/registry.ts";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRefused, type SessionRequest, directoryExists, loginCommand, sessionEnv, withAskedAccount } from "./hook.ts";

/** A default directory none of the test accounts live in, so a credential value is the account's
 *  path rather than the empty string that selects the default item. */
const DEFAULT_DIR = "/root/.claude";

const work = { id: "work", label: "Work", provider: "claude" as const, home: "/w/acme/.claude-data" };

function registry(overrides: Partial<Registry> = {}): Registry {
  return {
    version: 2,
    accounts: [work],
    // Both agent ids the requests below use.
    agents: { ag1: "work", a1: "work" },
    ...overrides,
  };
}

function request(overrides: Partial<SessionRequest> = {}): SessionRequest {
  return {
    agentId: "ag1",
    workspaceId: "wks_1",
    provider: "claude",
    cwd: "/w/acme/app",
    env: { PATH: "/usr/bin" },
    ...overrides,
  };
}

type Deps = Parameters<typeof sessionEnv>[1];

function deps(overrides: Partial<Deps> = {}): Deps {
  let stored = registry();
  return {
    readRegistry: async () => stored,
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
    directoryExists: async () => true,
    defaultDir: () => DEFAULT_DIR,
    ...overrides,
  } as Deps;
}

test("a bound account points the session at its credential directory, keeping its own config dir", async () => {
  const env = await sessionEnv(
    { agentId: "ag1", workspaceId: "w1", provider: "claude", cwd: "/w/acme", env: { PATH: "/bin" } },
    deps(),
  );
  // Only the credential variable is set; the session keeps its own config directory.
  assert.deepEqual(env, { PATH: "/bin", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/w/acme/.claude-data" });
});

test("a bound account whose directory is gone is passed over like no binding, never its folder's login", async () => {
  const fake = defaulted({ agents: { ag1: "work" } });
  const env = await sessionEnv(request({ reason: "resume" }), { ...fake.deps, directoryExists: async (path) => path !== work.home });
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/Users/me/.claude-team", "the default takes it");
  assert.equal(fake.stored().agents.ag1, "keyed");
  assert.match(fake.lines.join("\n"), /bound to work, whose folder is gone/);
  const gone = { directoryExists: async () => false };
  assert.equal(await sessionEnv(request({ reason: "resume" }), deps(gone)), undefined, "an existing chat with nothing to give it opens as Paseo built it");
  const fresh = deps({ ...gone, refusalText: (code) => code, log: () => {} });
  assert.equal((await refusal(sessionEnv(request({ reason: "create" }), fresh))).code, "not-set", "a new one is refused");
});

// The default account: set in the settings or by "Move all chats here"; new chats open on it.

const keyed = { ...work, id: "keyed", label: "Team", home: "/Users/me/.claude-team" };

function defaulted(
  options: {
    agents?: Record<string, string>;
    defaults?: Record<string, string>;
    accounts?: Registry["accounts"];
    exists?: boolean;
    own?: { dir: string; loggedIn: boolean | null };
  } = {},
) {
  let stored: Registry = registry({
    accounts: options.accounts ?? [work, keyed],
    agents: options.agents ?? {},
    defaults: options.defaults ?? { claude: "keyed" },
  });
  const lines: string[] = [];
  const d: Deps = {
    readRegistry: async () => stored,
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
    directoryExists: async () => options.exists ?? true,
    defaultDir: () => DEFAULT_DIR,
    refusalText: (code, values) => `${code}|${values.label ?? ""}`,
    log: (line) => lines.push(line),
  } as Deps;
  return { deps: d, stored: () => stored, lines };
}

const created = (overrides: Partial<SessionRequest> = {}) => request({ agentId: "new", reason: "create", ...overrides });

async function refusal(promise: Promise<unknown>): Promise<SessionRefused> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SessionRefused, `expected a refusal, got ${String(error)}`);
    return error;
  }
  assert.fail("the session was not refused");
}

test("a new chat with no binding opens on the default account and is bound to it", async () => {
  const fake = defaulted();
  const env = await sessionEnv(created(), fake.deps);
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/Users/me/.claude-team");
  assert.equal(env?.PATH, "/usr/bin", "Paseo's own environment is kept");
  assert.equal(fake.stored().agents.new, "keyed");
});

test("the default wins over a logged-in project directory for a new chat", async () => {
  const fake = defaulted();
  assert.equal((await sessionEnv(created(), fake.deps))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/Users/me/.claude-team");
});

test("an existing chat with no binding opens on the default and is bound to it, like a new one", async () => {
  for (const reason of ["resume", "refresh", "import"] as const) {
    const fake = defaulted();
    const env = await sessionEnv(request({ agentId: "old", reason, purpose: "interactive" }), fake.deps);
    assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/Users/me/.claude-team", reason);
    assert.equal(fake.stored().agents.old, "keyed", reason);
  }
});

test("a read of a chat's history is left alone: nothing is bound and nothing is refused", async () => {
  const fake = defaulted({ defaults: {} });
  assert.equal(await sessionEnv(request({ agentId: "old", reason: "resume", purpose: "history" }), fake.deps), undefined);
  assert.equal("old" in fake.stored().agents, false);
});

test("an existing chat with no binding whose default is broken is left as Paseo built it, never refused", async () => {
  const fake = defaulted({ exists: false });
  assert.equal(await sessionEnv(request({ agentId: "old", reason: "resume" }), fake.deps), undefined);
  assert.equal("old" in fake.stored().agents, false);
});

test("a chat bound by hand keeps its account over the default", async () => {
  const fake = defaulted({ agents: { mine: "work" } });
  const env = await sessionEnv(request({ agentId: "mine", reason: "create" }), fake.deps);
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/w/acme/.claude-data");
  assert.equal(fake.stored().agents.mine, "work");
});

test("with several accounts each new chat lands on the one chosen as default", async () => {
  const other = { ...keyed, id: "other", label: "Other", home: "/Users/me/.claude-bob" };
  for (const [chosen, dir] of [["keyed", "/Users/me/.claude-team"], ["other", "/Users/me/.claude-bob"]] as const) {
    const fake = defaulted({ accounts: [work, keyed, other], defaults: { claude: chosen } });
    const env = await sessionEnv(created(), fake.deps);
    assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, dir);
    assert.equal(fake.stored().agents.new, chosen);
  }
});

test("a default whose directory is gone refuses the new chat and binds nothing", async () => {
  const fake = defaulted({ exists: false });
  const refused = await refusal(sessionEnv(created(), fake.deps));
  assert.equal(refused.code, "missing-directory");
  assert.equal(refused.message, "missing-directory|Team");
  assert.equal("new" in fake.stored().agents, false);
});

test("a default naming a removed account refuses the new chat", async () => {
  const fake = defaulted({ defaults: { claude: "gone" } });
  assert.equal((await refusal(sessionEnv(created(), fake.deps))).code, "unknown-account");
});

test("a default for another provider is not applied", async () => {
  const fake = defaulted({ defaults: { codex: "keyed" } });
  assert.equal((await refusal(sessionEnv(created(), fake.deps))).code, "not-set");
  assert.equal("new" in fake.stored().agents, false);
});

test("no default: a new chat is refused and asked to choose, whatever login its project folder holds", async () => {
  const fake = defaulted({ defaults: {} });
  const refused = await refusal(sessionEnv(created(), fake.deps));
  assert.equal(refused.code, "not-set");
  assert.equal(refused.message, "not-set|");
  assert.equal("new" in fake.stored().agents, false);
  assert.match(fake.lines.join("\n"), /refused to start new \(not-set\)/);
});

test("no accounts: the refusal says to add one", async () => {
  const fake = defaulted({ defaults: {}, accounts: [] });
  assert.equal((await refusal(sessionEnv(created(), fake.deps))).code, "no-accounts");
});

test("a provider this plugin does not know is left alone", async () => {
  assert.equal(await sessionEnv(request({ provider: "copilot" }), deps()), undefined);
});

test("an unrecognised provider is rejected before the registry is ever read", async () => {
  let asked = false;
  const answer = await sessionEnv(request({ provider: "copilot" }), {
    ...deps(),
    readRegistry: async () => {
      asked = true;
      return registry();
    },
  });
  assert.equal(answer, undefined);
  assert.equal(asked, false);
});

test("an account for another provider cannot apply to this session", async () => {
  const codex = { ...work, id: "cdx", provider: "codex" as const, home: "/w/.codex" };
  const mixed = registry({ accounts: [codex], agents: { ag1: "cdx" } });
  assert.equal(await sessionEnv(request(), deps({ readRegistry: async () => mixed })), undefined);
});

test("nothing bound and no default: an existing chat opens as before, a new one is refused", async () => {
  const bare = registry({ agents: {} });
  assert.equal(await sessionEnv(request(), deps({ readRegistry: async () => bare })), undefined);
  const quiet = deps({ readRegistry: async () => bare, log: () => {} });
  assert.equal((await refusal(sessionEnv(request({ reason: "create" }), quiet))).code, "not-set");
});

test("a failure anywhere is a no-op, not a session that will not start", async () => {
  const boom = deps({
    readRegistry: async () => {
      throw new Error("disk on fire");
    },
  });
  assert.equal(await sessionEnv(request(), boom), undefined);
});

test("every failure the hook can hit says so once and leaves the session alone", async () => {
  const lines: string[] = [];
  const failures: Array<Partial<Deps>> = [
    {
      readRegistry: async () => {
        throw new Error("disk on fire");
      },
    },
    {
      directoryExists: async () => {
        throw new Error("the disk will not answer");
      },
    },
  ];
  for (const failure of failures) {
    const answer = await sessionEnv(request(), deps({ ...failure, log: (line) => lines.push(line) }));
    // A session on the wrong account beats a session that does not start.
    assert.equal(answer, undefined);
  }
  assert.equal(lines.length, failures.length);
  for (const line of lines) assert.match(line, /leaving the session alone/);
});

const codexAccount = { id: "cdx", label: "Codex", provider: "codex" as const, home: "/w/.codex-work" };

test("a codex session is pointed at its directory", async () => {
  const bound = registry({ accounts: [codexAccount], agents: { ag1: "cdx" } });
  const answer = await sessionEnv(request({ provider: "codex" }), deps({ readRegistry: async () => bound }));
  assert.deepEqual(answer, { PATH: "/usr/bin", CODEX_HOME: "/w/.codex-work" });
});

test("a codex directory that is gone leaves the session alone", async () => {
  const gone = { ...codexAccount, home: "/w/gone" };
  const answer = await sessionEnv(request({ provider: "codex" }), {
    ...deps({ readRegistry: async () => registry({ accounts: [gone], agents: { ag1: "cdx" } }) }),
    directoryExists: async () => false,
  });
  assert.equal(answer, undefined);
});

// Choosing the account at the start: the environment, the workspace, an automatic default.

const home = { ...work, id: "home", label: "Home", home: "/Users/me/.claude" };

function starting(
  options: {
    defaults?: Record<string, string>;
    workspaces?: Registry["workspaces"];
    exists?: (path: string) => boolean;
    pick?: string | null;
  } = {},
) {
  let stored: Registry = registry({
    accounts: [work, keyed, home],
    agents: {},
    defaults: options.defaults ?? {},
    ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
  });
  const picks: string[] = [];
  const d: Deps = {
    readRegistry: async () => stored,
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
    directoryExists: async (path) => options.exists?.(path) ?? true,
    defaultDir: () => DEFAULT_DIR,
    autoPick: async (provider) => {
      picks.push(provider);
      const id = options.pick === undefined ? "home" : options.pick;
      return id === null ? null : (stored.accounts.find((account) => account.id === id) ?? null);
    },
    refusalText: (code, values) => `${code}|${values.label ?? ""}`,
    log: () => {},
  } as Deps;
  return { deps: d, stored: () => stored, picks };
}

const credentialOf = (env: Record<string, string> | undefined) => env?.CLAUDE_SECURESTORAGE_CONFIG_DIR;

test("an automatic default opens a new chat on the picked account and gives it to the workspace", async () => {
  const fake = starting({ defaults: { claude: "@auto" } });
  const env = await sessionEnv(created(), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude");
  assert.equal(fake.stored().agents.new, "home");
  assert.deepEqual(fake.stored().workspaces, { wks_1: { claude: "home" } });
});

test("the next chat in the workspace follows the first one rather than a fresh pick", async () => {
  const fake = starting({ defaults: { claude: "@auto" }, workspaces: { wks_1: { claude: "keyed" } }, pick: "home" });
  const env = await sessionEnv(created({ agentId: "second" }), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude-team");
  assert.equal(fake.stored().agents.second, "keyed");
  assert.deepEqual(fake.picks, [], "no pick is made while the workspace has an account");
});

test("a chat in another workspace is picked afresh", async () => {
  const fake = starting({ defaults: { claude: "@auto" }, workspaces: { wks_1: { claude: "keyed" } }, pick: "home" });
  const env = await sessionEnv(created({ workspaceId: "wks_2" }), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude");
  assert.equal(fake.stored().workspaces?.wks_2?.claude, "home");
  assert.equal(fake.stored().workspaces?.wks_1?.claude, "keyed", "the other workspace keeps its account");
});

test("the workspace's account wins over a fixed default too", async () => {
  const fake = starting({ defaults: { claude: "keyed" }, workspaces: { wks_1: { claude: "home" } } });
  assert.equal(credentialOf(await sessionEnv(created(), fake.deps)), "/Users/me/.claude");
});

test("a fixed default does not pin the workspace: changing the default still moves new chats", async () => {
  const fake = starting({ defaults: { claude: "keyed" } });
  await sessionEnv(created(), fake.deps);
  assert.equal(fake.stored().workspaces, undefined);
});

test("a workspace account whose directory is gone is passed over, not refused", async () => {
  const fake = starting({
    defaults: { claude: "keyed" },
    workspaces: { wks_1: { claude: "home" } },
    exists: (path) => path !== "/Users/me/.claude",
  });
  assert.equal(credentialOf(await sessionEnv(created(), fake.deps)), "/Users/me/.claude-team");
});

test("a workspace account of another provider is not applied to this chat", async () => {
  const fake = starting({ defaults: { claude: "keyed" }, workspaces: { wks_1: { codex: "home" } } });
  assert.equal(credentialOf(await sessionEnv(created(), fake.deps)), "/Users/me/.claude-team");
});

test("a chat with no workspace is picked but pins nothing", async () => {
  const fake = starting({ defaults: { claude: "@auto" } });
  const env = await sessionEnv(created({ workspaceId: null }), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude");
  assert.equal(fake.stored().workspaces, undefined);
});

test("an automatic default with nothing to pick refuses the chat rather than run it on its own folder", async () => {
  const fake = starting({ defaults: { claude: "@auto" }, pick: null });
  assert.equal((await refusal(sessionEnv(created(), fake.deps))).code, "auto-none");
  assert.equal("new" in fake.stored().agents, false);
});

test("the environment's account wins over the workspace and the default, and pins the workspace", async () => {
  const fake = starting({ defaults: { claude: "home" } });
  const env = await sessionEnv(created({ env: { PATH: "/usr/bin", PASEO_CLAUDE_ACCOUNT: "keyed" } }), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude-team");
  assert.equal(env?.PASEO_CLAUDE_ACCOUNT, "keyed", "kept, so chats the agent starts follow it");
  assert.equal(fake.stored().workspaces?.wks_1?.claude, "keyed");
});

test("the environment's account wins over a workspace that already has one, without repinning it", async () => {
  const fake = starting({ workspaces: { wks_1: { claude: "home" } } });
  const env = await sessionEnv(created({ env: { PASEO_CLAUDE_ACCOUNT: "keyed" } }), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude-team");
  assert.equal(fake.stored().workspaces?.wks_1?.claude, "home");
});

test("the environment can ask for an automatic pick whatever the default", async () => {
  const fake = starting({ defaults: { claude: "keyed" } });
  const env = await sessionEnv(created({ env: { PASEO_CLAUDE_ACCOUNT: "@auto" } }), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude");
  assert.deepEqual(fake.picks, ["claude"]);
  assert.equal(fake.stored().workspaces?.wks_1?.claude, "home");
});

test("an automatic pick asked for by the environment still follows a pinned workspace", async () => {
  const fake = starting({ workspaces: { wks_1: { claude: "keyed" } } });
  const env = await sessionEnv(created({ env: { PASEO_CLAUDE_ACCOUNT: "@auto" } }), fake.deps);
  assert.equal(credentialOf(env), "/Users/me/.claude-team");
  assert.deepEqual(fake.picks, []);
});

test("the environment's account is ignored by chats of other providers", async () => {
  const fake = starting();
  const env = await sessionEnv(created({ provider: "codex", env: { PASEO_CLAUDE_ACCOUNT: "keyed" } }), fake.deps);
  assert.equal(env, undefined, "not refused: a Claude account means nothing to a Codex chat");
});

test("a workspace account that is logged out is passed over", async () => {
  const fake = starting({ defaults: { claude: "keyed" }, workspaces: { wks_1: { claude: "home" } } });
  const deps = { ...fake.deps, loggedIn: async (dir: string) => dir !== "/Users/me/.claude" };
  assert.equal(credentialOf(await sessionEnv(created(), deps)), "/Users/me/.claude-team");
});

test("an automatic default with nothing to pick says so, not that no default is set", async () => {
  const fake = starting({ defaults: { claude: "@auto" }, pick: null });
  assert.equal((await refusal(sessionEnv(created(), fake.deps))).code, "auto-none");
});

test("two chats picked at once in one workspace land on one account", async () => {
  // Each pick waits, so both start before either writes; the second pick would differ.
  const fake = starting({ defaults: { claude: "@auto" } });
  let stored = fake.stored();
  let queue: Promise<unknown> = Promise.resolve();
  const answers = ["home", "keyed"];
  const deps: Deps = {
    ...fake.deps,
    // A read that takes a moment, as the state file's does: without one queue for the
    // read-modify-write, both chats read before either writes, and one binding is lost.
    readRegistry: async () => {
      const seen = stored;
      await new Promise((resolve) => setImmediate(resolve));
      return seen;
    },
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
    autoPick: async () => {
      const id = answers.shift()!;
      await new Promise((resolve) => setImmediate(resolve));
      return stored.accounts.find((account) => account.id === id) ?? null;
    },
    update: (change) => {
      const run = queue.then(async () => {
        stored = change(stored);
        return stored;
      });
      queue = run;
      return run;
    },
  };
  const [first, second] = await Promise.all([
    sessionEnv(created({ agentId: "first" }), deps),
    sessionEnv(created({ agentId: "second" }), deps),
  ]);
  assert.equal(credentialOf(first), credentialOf(second));
  assert.ok(stored.agents.first !== undefined && stored.agents.second !== undefined, "both bindings kept");
  assert.equal(stored.agents.first, stored.agents.second);
  assert.equal(stored.workspaces?.wks_1?.claude, stored.agents.first);
});

test("two chats picked one after the other in a workspace land on the first pick", async () => {
  const fake = starting({ defaults: { claude: "@auto" }, pick: "home" });
  await sessionEnv(created({ agentId: "first" }), fake.deps);
  const later = { ...fake.deps, autoPick: async () => fake.stored().accounts.find((account) => account.id === "keyed")! };
  assert.equal(credentialOf(await sessionEnv(created({ agentId: "second" }), later)), "/Users/me/.claude");
  assert.equal(fake.stored().agents.second, "home");
});

test("an account the environment names but cannot be used refuses the chat", async () => {
  const unknown = starting();
  const refused = await refusal(sessionEnv(created({ env: { PASEO_CLAUDE_ACCOUNT: "nope" } }), unknown.deps));
  assert.equal(refused.code, "asked-unknown");
  assert.equal("new" in unknown.stored().agents, false, "nothing is written");

  const gone = starting({ exists: (path) => path !== "/Users/me/.claude-team" });
  const missing = await refusal(sessionEnv(created({ env: { PASEO_CLAUDE_ACCOUNT: "keyed" } }), gone.deps));
  assert.equal(missing.code, "asked-missing-directory");
});

test("an existing chat with no binding is placed like a new one: its environment's account first", async () => {
  for (const reason of ["resume", "refresh", "import"] as const) {
    const fake = starting({ defaults: { claude: "@auto" }, workspaces: { wks_1: { claude: "home" } } });
    const env = await sessionEnv(request({ agentId: "old", reason, env: { PASEO_CLAUDE_ACCOUNT: "keyed" } }), fake.deps);
    assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/Users/me/.claude-team", reason);
    assert.equal(fake.stored().agents.old, "keyed", reason);
  }
});

test("under Auto, a workspace pinned to a logged-out account gets the pick, and the pin is replaced", async () => {
  const fake = starting({ defaults: { claude: "@auto" }, workspaces: { wks_1: { claude: "keyed" } }, pick: "home" });
  const deps = { ...fake.deps, loggedIn: async (dir: string) => dir !== "/Users/me/.claude-team" };
  assert.equal(credentialOf(await sessionEnv(created(), deps)), "/Users/me/.claude");
  assert.equal(fake.stored().agents.new, "home");
  assert.equal(fake.stored().workspaces?.wks_1?.claude, "home");
});

// The new-workspace screen: a "Claude account" attachment becomes the first chat's environment.

const attachment = (id: string) => ({
  type: "text",
  mimeType: "text/plain",
  text: "…",
  externalResource: { provider: "claude-accounts", resourceType: "claude-account", id, identifier: id, title: id, url: "https://claude.ai" },
});

test("an attachment on the first chat of a new workspace puts the account in its environment", () => {
  const next = withAskedAccount({ title: "t", agent: { env: { PATH: "/bin" }, attachments: [attachment("keyed")] } });
  assert.deepEqual(next?.agent?.env, { PATH: "/bin", PASEO_CLAUDE_ACCOUNT: "keyed" });
  assert.equal(next?.title, "t", "the rest of the request is kept");
});

test("the attachment is also found in the first chat's context", () => {
  const next = withAskedAccount({ agent: { env: {} as Record<string, string> }, firstAgentContext: { attachments: [attachment("@auto")] } });
  assert.equal(next?.agent?.env?.PASEO_CLAUDE_ACCOUNT, "@auto");
});

test("no attachment, no first chat, or an environment that already names an account: left alone", () => {
  assert.equal(withAskedAccount({ agent: { attachments: [] } }), undefined);
  assert.equal(withAskedAccount({ firstAgentContext: { attachments: [attachment("keyed")] } }), undefined);
  assert.equal(
    withAskedAccount({ agent: { env: { PASEO_CLAUDE_ACCOUNT: "home" }, attachments: [attachment("keyed")] } }),
    undefined,
  );
});

test("a workspace pinned by an automatic pick is marked automatic; one pinned by the environment is not", async () => {
  const auto = starting({ defaults: { claude: "@auto" } });
  await sessionEnv(created(), auto.deps);
  assert.deepEqual(auto.stored().autoPins, ["wks_1\nclaude"]);

  const asked = starting();
  await sessionEnv(created({ env: { PASEO_CLAUDE_ACCOUNT: "keyed" } }), asked.deps);
  assert.deepEqual(asked.stored().autoPins ?? [], []);
});

test("with one account per task off, a new chat is picked on its own and no workspace is pinned", async () => {
  const fake = starting({ defaults: { claude: "@auto" }, workspaces: { wks_1: { claude: "keyed" } }, pick: "home" });
  const deps = { ...fake.deps, oneAccountPerWorkspace: async () => false };
  const env = await sessionEnv(created(), deps);
  assert.equal(credentialOf(env), "/Users/me/.claude", "the pin is ignored");
  assert.deepEqual(fake.picks, ["claude"]);
  assert.deepEqual(fake.stored().workspaces, {}, "pins left from before are dropped");
  assert.deepEqual(fake.stored().autoPins, []);
  await sessionEnv(created({ agentId: "second" }), deps);
  assert.deepEqual(fake.stored().workspaces, {}, "and none are made");
});

// Profiles: a custom provider extending Claude ("Claude (Work)" with its own CLAUDE_CONFIG_DIR).

const personal = { id: "default", label: "Personal", provider: "claude" as const, home: DEFAULT_DIR };
const workDir = { id: "work", label: "Work", provider: "claude" as const, home: "/Users/me/.claude-work" };
const workProfile = async (provider: string) =>
  provider === "claude-work" ? { family: "claude" as const, configDir: "/Users/me/.claude-work/" } : null;

function profiled(overrides: Partial<Registry> = {}) {
  let stored: Registry = registry({ accounts: [personal, workDir], agents: {}, defaults: { claude: "default" }, ...overrides });
  const d = deps({
    readRegistry: async () => stored,
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
    family: workProfile,
  });
  return { deps: d, stored: () => stored };
}

test("a new chat of a profile opens on the account of the profile's directory, not the default, and is bound to it", async () => {
  const { deps: d, stored } = profiled();
  const env = await sessionEnv(request({ provider: "claude-work", reason: "create" }), d);
  assert.deepEqual(env, { PATH: "/usr/bin", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/Users/me/.claude-work" });
  assert.equal(stored().agents.ag1, "work");
  // The profile chose the login; it does not pin the workspace for chats of other providers.
  assert.equal(stored().workspaces, undefined);
});

test("a profile chat switched to another account opens on that account's login", async () => {
  const { deps: d } = profiled({ agents: { ag1: "default" } });
  const env = await sessionEnv(request({ provider: "claude-work", reason: "resume" }), d);
  // The default directory's login is the unsuffixed Keychain item, whatever the profile's config dir.
  assert.deepEqual(env, { PATH: "/usr/bin", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" });
});

test("the environment's account wins over the profile's directory", async () => {
  const { deps: d, stored } = profiled();
  const env = await sessionEnv(
    request({ provider: "claude-work", reason: "create", env: { PATH: "/usr/bin", PASEO_CLAUDE_ACCOUNT: "default" } }),
    d,
  );
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "");
  assert.equal(stored().agents.ag1, "default");
});

test("a profile's chat is not refused for the account choices of Claude's own chats", async () => {
  const quiet = { log: () => {} };
  const create = (env: Record<string, string> = {}) => request({ provider: "claude-work", reason: "create", env });
  const noPin = async () => ({ family: "claude" as const, configDir: null });

  const unset = profiled({ accounts: [personal], defaults: {} });
  assert.equal(await sessionEnv(create(), { ...unset.deps, ...quiet, family: noPin }), undefined);

  const removed = profiled({ accounts: [personal], defaults: { claude: "gone" } });
  assert.equal(await sessionEnv(create(), { ...removed.deps, ...quiet, family: noPin }), undefined);

  const asked = profiled();
  assert.equal(await sessionEnv(create({ PASEO_CLAUDE_ACCOUNT: "gone" }), { ...asked.deps, ...quiet }), undefined);

  const auto = profiled({ accounts: [personal] });
  const empty = { ...auto.deps, ...quiet, autoPick: async () => null };
  assert.equal(await sessionEnv(create({ PASEO_CLAUDE_ACCOUNT: AUTO }), empty), undefined);

});

test("Claude's own chat is still refused rather than started without a login", async () => {
  const { deps: d } = profiled({ accounts: [personal], defaults: {} });
  const refused = sessionEnv(request({ provider: "claude", reason: "create" }), {
    ...d,
    log: () => {},
  });
  await assert.rejects(refused, (error: Error) => error.name === "SessionRefused");
});

test("a profile whose directory is not a registered account opens the profile's way, unbound", async () => {
  const { deps: d, stored } = profiled({ accounts: [personal] });
  assert.equal(await sessionEnv(request({ provider: "claude-work", reason: "create" }), d), undefined);
  assert.deepEqual(stored().agents, {});
});

test("an existing, never-bound profile chat is left alone", async () => {
  const { deps: d } = profiled();
  assert.equal(await sessionEnv(request({ provider: "claude-work", reason: "resume" }), d), undefined);
});

test("a profile pinning no directory is placed like a Claude chat", async () => {
  const { deps: d, stored } = profiled();
  const env = await sessionEnv(request({ provider: "claude-fast", reason: "create" }), {
    ...d,
    family: async () => ({ family: "claude", configDir: null }),
  });
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "");
  assert.equal(stored().agents.ag1, "default");
});

test("a provider whose family cannot be read is left alone", async () => {
  const { deps: d } = profiled();
  const failing = { ...d, family: async () => Promise.reject(new Error("config unreadable")), log: () => {} };
  assert.equal(await sessionEnv(request({ provider: "claude-work", reason: "create" }), failing), undefined);
});

// An existing chat: placed when it can be, never refused; a Codex one never moves.

test("an existing Codex chat with no binding is left alone, whatever the Codex default", async () => {
  for (const reason of ["resume", "refresh", "import"] as const) {
    let stored = registry({ accounts: [work, codexAccount], agents: {}, defaults: { codex: "cdx" } });
    const d = deps({
      readRegistry: async () => stored,
      writeRegistry: async (next: Registry) => {
        stored = next;
      },
    });
    assert.equal(await sessionEnv(request({ agentId: "old", provider: "codex", reason }), d), undefined, reason);
    assert.equal("old" in stored.agents, false, reason);
  }
});

test("a Codex chat whose account's folder is gone keeps its binding and opens as Paseo built it", async () => {
  let stored = registry({ accounts: [codexAccount, { ...codexAccount, id: "cdx2", home: "/w/.codex-2" }], agents: { ag1: "cdx" }, defaults: { codex: "cdx2" } });
  const d = deps({
    readRegistry: async () => stored,
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
    directoryExists: async (path) => path !== codexAccount.home,
  });
  assert.equal(await sessionEnv(request({ provider: "codex", reason: "resume" }), d), undefined);
  assert.equal(stored.agents.ag1, "cdx");
});

test("a new Codex chat is still placed on the Codex default", async () => {
  let stored = registry({ accounts: [codexAccount], agents: {}, defaults: { codex: "cdx" } });
  const d = deps({
    readRegistry: async () => stored,
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
  });
  const env = await sessionEnv(request({ agentId: "new", provider: "codex", reason: "create" }), d);
  assert.equal(env?.CODEX_HOME, "/w/.codex-work");
  assert.equal(stored.agents.new, "cdx");
});

test("an existing chat started with an account that is gone since is placed as if it named none", async () => {
  const fake = defaulted();
  const env = await sessionEnv(request({ agentId: "old", reason: "resume", env: { PASEO_CLAUDE_ACCOUNT: "removed" } }), fake.deps);
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/Users/me/.claude-team");
  assert.equal(fake.stored().agents.old, "keyed");
  assert.match(fake.lines.join("\n"), /PASEO_CLAUDE_ACCOUNT=removed, which can no longer be used/);
  const fresh = defaulted();
  assert.equal((await refusal(sessionEnv(created({ env: { PASEO_CLAUDE_ACCOUNT: "removed" } }), fresh.deps))).code, "asked-unknown", "a new chat is still refused");
});

test("a read of the history of a chat whose account's folder is gone changes nothing", async () => {
  const fake = defaulted({ agents: { ag1: "work" } });
  const env = await sessionEnv(request({ reason: "resume", purpose: "history" }), { ...fake.deps, directoryExists: async (path) => path !== work.home });
  assert.equal(env, undefined);
  assert.equal(fake.stored().agents.ag1, "work");
});

test("an existing chat of a profile that pins no directory is placed like a Claude chat", async () => {
  const { deps: d, stored } = profiled();
  const env = await sessionEnv(request({ provider: "claude-fast", reason: "resume" }), {
    ...d,
    family: async () => ({ family: "claude", configDir: null }),
  });
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, "");
  assert.equal(stored().agents.ag1, "default");
});

test("a binding written while the hook was placing the chat is kept", async () => {
  let stored = registry({ accounts: [work, keyed], agents: {}, defaults: { claude: "keyed" } });
  const d = deps({
    readRegistry: async () => stored,
    writeRegistry: async (next: Registry) => {
      stored = next;
    },
    update: async (change: (current: Registry) => Registry) => {
      // A switch from the chat's pill lands first.
      stored = change({ ...stored, agents: { ...stored.agents, old: "work" } });
      return stored;
    },
  });
  const env = await sessionEnv(request({ agentId: "old", reason: "resume" }), d);
  assert.equal(stored.agents.old, "work");
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, work.home, "and the session opens on it");
});

test("only a folder that is not there counts as gone; one that cannot be read does not", async () => {
  const root = await mkdtemp(join(tmpdir(), "accounts-hook-"));
  const locked = join(root, "locked");
  await mkdir(join(locked, "inside"), { recursive: true });
  await chmod(locked, 0o000);
  try {
    assert.equal(await directoryExists(join(root, "missing")), false);
    assert.equal(await directoryExists(join(locked, "inside")), true);
  } finally {
    await chmod(locked, 0o700);
    await rm(root, { recursive: true, force: true });
  }
});

// A profile whose own directory's login has ended: Claude Code would fail the chat's first turn.

const team = { email: "dev@example.com", orgName: "Example Co", orgId: "org-example" };
/** The profile's directory, registered, and the login it held when it was last seen. */
const deadWork = { ...workDir, login: team };
/** Another directory signed in to the same person in the same organisation. */
const twin = { id: "twin", label: "Twin", provider: "claude" as const, home: "/Users/me/.claude-twin", login: team };

function deadProfile(
  accounts: Registry["accounts"],
  alive: Record<string, boolean | null>,
  overrides: Partial<Deps> = {},
) {
  const lines: string[] = [];
  const fake = profiled({ accounts: [personal, ...accounts] });
  const d: Deps = {
    ...fake.deps,
    // A directory left out is logged in; null is "could not be told".
    loggedIn: async (home) => {
      const key = home.replace(/\/+$/, "");
      return Object.hasOwn(alive, key) ? alive[key]! : true;
    },
    refusalText: (code, values) => `${code}: ${values.label} ${values.dir}`,
    log: (line) => lines.push(line),
    ...overrides,
  };
  return { deps: d, stored: fake.stored, lines };
}

const createWork = (env: Record<string, string> = { PATH: "/usr/bin" }) =>
  request({ provider: "claude-work", reason: "create", env });

test("a profile whose directory is logged in opens on it, as before", async () => {
  const { deps: d, stored } = deadProfile([deadWork, twin], { [workDir.home]: true });
  const env = await sessionEnv(createWork(), d);
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, workDir.home);
  assert.equal(stored().agents.ag1, "work");
});

test("a profile whose directory is logged out opens on another directory of the same login, bound to it", async () => {
  const { deps: d, stored, lines } = deadProfile([deadWork, twin], { [workDir.home]: false, [twin.home]: true });
  const env = await sessionEnv(createWork(), d);
  // Only the login moves: the profile's own CLAUDE_CONFIG_DIR (settings, transcript) is left as it is.
  assert.deepEqual(env, { PATH: "/usr/bin", CLAUDE_SECURESTORAGE_CONFIG_DIR: twin.home });
  assert.equal(stored().agents.ag1, "twin", "the pill names the account the chat really runs on");
  assert.match(lines.join("\n"), /ag1 of claude-work opens on twin: \/Users\/me\/\.claude-work is logged out/);
});

test("a directory an account signed in again away from still finds that account's new directory", async () => {
  const moved = { ...twin, formerHomes: [workDir.home] };
  const { deps: d, stored } = deadProfile([moved], { [workDir.home]: false, [twin.home]: true });
  const env = await sessionEnv(createWork(), d);
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, twin.home);
  assert.equal(stored().agents.ag1, "twin");
});

test("a logged-out profile with no other directory of its login is refused before its first turn, and not bound", async () => {
  const { deps: d, stored } = deadProfile([deadWork, twin], { [workDir.home]: false, [twin.home]: false });
  const refused = await refusal(sessionEnv(createWork(), d));
  assert.equal(refused.code, "profile-logged-out");
  assert.equal(refused.message, "profile-logged-out: claude-work /Users/me/.claude-work");
  assert.equal(stored().agents.ag1, undefined);
});

test("the same address in another organisation is never taken for the profile's login", async () => {
  const otherOrg = { ...twin, login: { ...team, orgName: "Other Co", orgId: "org-other" } };
  const sameNameOtherId = { ...twin, id: "renamed", home: "/Users/me/.claude-renamed", login: { ...team, orgId: "org-other" } };
  const { deps: d, stored } = deadProfile([deadWork, otherOrg, sameNameOtherId], {
    [workDir.home]: false,
    [otherOrg.home]: true,
    [sameNameOtherId.home]: true,
  });
  assert.equal((await refusal(sessionEnv(createWork(), d))).code, "profile-logged-out");
  assert.equal(stored().agents.ag1, undefined);
});

test("a login whose organisation is not known matches nothing", async () => {
  const blank = { email: team.email, orgName: "" };
  const unknownOrg = { ...twin, login: blank };
  const { deps: d } = deadProfile([{ ...deadWork, login: blank }, unknownOrg], { [workDir.home]: false, [twin.home]: true });
  assert.equal((await refusal(sessionEnv(createWork(), d))).code, "profile-logged-out");
});

test("a logged-out directory whose own login was never seen is refused, whatever other directories hold", async () => {
  // Unregistered: its .claude.json names whichever login a chat there last ran on, not its own.
  const { deps: d } = deadProfile([twin], { [workDir.home]: false, [twin.home]: true });
  assert.equal((await refusal(sessionEnv(createWork(), d))).code, "profile-logged-out");
});

test("a profile that may log in its own way is not refused for its directory's login", async () => {
  const dead = { [workDir.home]: false };
  const wrapped = deadProfile([deadWork], dead, {
    family: async () => ({ family: "claude", configDir: workDir.home, ownCommand: true }),
  });
  const env = await sessionEnv(createWork(), wrapped.deps);
  assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, workDir.home, "opened as before: on the registered directory");
  assert.equal(wrapped.stored().agents.ag1, "work");

  const keyed = deadProfile([], dead);
  assert.equal(await sessionEnv(createWork({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" }), keyed.deps), undefined);

  const inherited = deadProfile([], dead, { inheritedEnv: () => ({ CLAUDE_CODE_OAUTH_TOKEN: "t" }) });
  assert.equal(await sessionEnv(createWork(), inherited.deps), undefined);
});

test("when a login cannot be told, the profile's chat opens as before and is never refused", async () => {
  const unknownOwn = deadProfile([deadWork, twin], { [workDir.home]: null, [twin.home]: true });
  assert.equal((await sessionEnv(createWork(), unknownOwn.deps))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, workDir.home);
  assert.equal(unknownOwn.stored().agents.ag1, "work");

  const failing = deadProfile([deadWork], {}, { loggedIn: async () => Promise.reject(new Error("keychain locked")) });
  assert.equal((await sessionEnv(createWork(), failing.deps))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, workDir.home);

  const unknownTwin = deadProfile([deadWork, twin], { [workDir.home]: false, [twin.home]: null });
  assert.equal((await sessionEnv(createWork(), unknownTwin.deps))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, workDir.home);
  assert.equal(unknownTwin.stored().agents.ag1, "work");
  assert.match(unknownTwin.lines.join("\n"), /could not be told; opening it as it is/);

  const unregistered = deadProfile([], { [workDir.home]: null });
  assert.equal(await sessionEnv(createWork(), unregistered.deps), undefined);
});

test("a live directory of the login is preferred over one that cannot be told", async () => {
  const slow = { ...twin, id: "slow", home: "/Users/me/.claude-slow" };
  const { deps: d, stored } = deadProfile([deadWork, slow, twin], { [workDir.home]: false, [slow.home]: null, [twin.home]: true });
  assert.equal((await sessionEnv(createWork(), d))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, twin.home);
  assert.equal(stored().agents.ag1, "twin");
});

test("an existing profile chat is not checked: only a new one is placed", async () => {
  const { deps: d } = deadProfile([deadWork, twin], { [workDir.home]: false, [twin.home]: true });
  assert.equal(await sessionEnv(request({ provider: "claude-work", reason: "resume" }), d), undefined);
});

test("a profile that names its own login store is not judged by its directory's login", async () => {
  const unregistered = deadProfile([], { [workDir.home]: false });
  const named = createWork({ PATH: "/usr/bin", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" });
  assert.equal(await sessionEnv(named, unregistered.deps), undefined, "opened as before, on the store it names");
  const inherited = deadProfile([], { [workDir.home]: false }, { inheritedEnv: () => ({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "/Users/me/.claude-x" }) });
  assert.equal(await sessionEnv(createWork(), inherited.deps), undefined);
});

test("a profile directory that is not an absolute path, or is not there, is not checked", async () => {
  const relative = deadProfile([], { "~/.claude-work": false }, {
    family: async () => ({ family: "claude", configDir: "~/.claude-work" }),
  });
  assert.equal(await sessionEnv(createWork(), relative.deps), undefined);
  const missing = deadProfile([], { [workDir.home]: false }, { directoryExists: async (path) => path !== workDir.home });
  assert.equal(await sessionEnv(createWork(), missing.deps), undefined);
});

test("a remembered \"logged out\" is asked once more, so a folder just logged in again is not refused", async () => {
  const asked: boolean[] = [];
  const { deps: d, stored } = deadProfile([deadWork], {}, {
    loggedIn: async (_home, fresh) => {
      asked.push(fresh === true);
      return fresh === true;
    },
  });
  assert.equal((await sessionEnv(createWork(), d))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, workDir.home);
  assert.deepEqual(asked, [false, true]);
  assert.equal(stored().agents.ag1, "work");
});

test("the login can be found on the default directory, reached by its unsuffixed Keychain item", async () => {
  const main = { ...personal, login: team };
  let current: Registry = registry({ accounts: [main, deadWork], agents: {} });
  const { deps: d } = deadProfile([], { [workDir.home]: false }, {
    readRegistry: async () => current,
    writeRegistry: async (next: Registry) => {
      current = next;
    },
  });
  assert.deepEqual(await sessionEnv(createWork(), d), { PATH: "/usr/bin", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" });
  assert.equal(current.agents.ag1, "default");
});

test("a directory of the login that is gone is not opened on", async () => {
  const { deps: d } = deadProfile([deadWork, twin], { [workDir.home]: false, [twin.home]: true }, {
    directoryExists: async (path) => path !== twin.home,
  });
  assert.equal((await refusal(sessionEnv(createWork(), d))).code, "profile-logged-out");
});

test("an organisation id on one side only is not taken for the other side's organisation", async () => {
  const noId = { ...twin, login: { email: team.email, orgName: team.orgName } };
  const { deps: d } = deadProfile([deadWork, noId], { [workDir.home]: false, [twin.home]: true });
  assert.equal((await refusal(sessionEnv(createWork(), d))).code, "profile-logged-out");
});

test("the refusal names the profile as Paseo shows it", async () => {
  const { deps: d } = deadProfile([deadWork], { [workDir.home]: false }, {
    family: async () => ({ family: "claude", configDir: workDir.home, label: "Claude (Work)" }),
  });
  assert.equal((await refusal(sessionEnv(createWork(), d))).message, "profile-logged-out: Claude (Work) /Users/me/.claude-work");
});

test("the login command names the folder, quoted for a shell, and none for the default one", () => {
  assert.equal(loginCommand("/Users/me/.claude-work", DEFAULT_DIR), "CLAUDE_CONFIG_DIR=/Users/me/.claude-work claude auth login");
  assert.equal(loginCommand(`${DEFAULT_DIR}/`, DEFAULT_DIR), "claude auth login");
  assert.equal(loginCommand("/Users/me/My Claude", DEFAULT_DIR), "CLAUDE_CONFIG_DIR='/Users/me/My Claude' claude auth login");
  assert.equal(loginCommand("/Users/me/it's", DEFAULT_DIR), "CLAUDE_CONFIG_DIR='/Users/me/it'\\''s' claude auth login");
});

test("a directory of the login remembered as logged out is asked once more before the chat is refused", async () => {
  const { deps: d, stored } = deadProfile([deadWork, twin], {}, {
    loggedIn: async (home, fresh) => home === twin.home && fresh === true,
  });
  assert.equal((await sessionEnv(createWork(), d))?.CLAUDE_SECURESTORAGE_CONFIG_DIR, twin.home);
  assert.equal(stored().agents.ag1, "twin");
});

test("an unregistered profile on the default directory is not checked: its chat reads another Keychain item", async () => {
  let current: Registry = registry({ accounts: [twin], agents: {} });
  const { deps: d } = deadProfile([], { [DEFAULT_DIR]: false }, {
    family: async () => ({ family: "claude", configDir: DEFAULT_DIR }),
    readRegistry: async () => current,
    writeRegistry: async (next: Registry) => {
      current = next;
    },
  });
  assert.equal(await sessionEnv(createWork(), d), undefined);
  assert.equal(current.agents.ag1, undefined);
});

test("an inherited empty login store is a store of its own too", async () => {
  const { deps: d } = deadProfile([], { [workDir.home]: false }, { inheritedEnv: () => ({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }) });
  assert.equal(await sessionEnv(createWork(), d), undefined);
});
