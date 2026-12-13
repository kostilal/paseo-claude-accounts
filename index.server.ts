import type { PaseoApi } from "./server/paseo.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  type AccountView,
  connectAccount,
  fetchUsage,
  listAccounts,
  loginAccount,
  loginCodeRpc,
  loginLinkRpc,
  refreshAccountRpc,
  removeAccount,
  snapshotRpc,
} from "./shared/accounts.ts";
import { type RefusalCode, getDefaultRpc, refusalText, setDefaultRpc } from "./shared/defaults.ts";
import { detectLocale, t } from "./shared/i18n.ts";
import { uniqueId } from "./shared/naming.ts";
import { canonical } from "./shared/path.ts";
import { PROVIDERS, type ProviderId, familyOf, isProviderId, providerForHome } from "./shared/providers.ts";
import { type Candidate, pickAuto } from "./shared/auto.ts";
import {
  AUTO,
  type Account,
  type Registry,
  accountById,
  applyBinding,
  bindWorkspace,
  forgetWorkspace,
  registerAccount,
  removeAccounts,
  setDefault,
  unpinAutomatic,
  workspaceAccount,
} from "./shared/registry.ts";
import { defaultPreferences, preferences } from "./shared/settings.ts";
import { computeForecast, forecastRpc, withLatestReading } from "./shared/forecast.ts";
import { claudeProvidersRpc, pillStateRpc, switchAccountRpc, switchAllRpc } from "./shared/switch.ts";
import { workspaceStateRpc } from "./shared/workspace.ts";
import { ACCOUNT_RESOURCE, accountSearchRpc } from "./shared/attach.ts";
import { loginKey, loginLabel } from "./shared/identity.ts";
import type { Identity } from "./shared/parse.ts";
import { judgeApplied } from "./server/applied.ts";
import { createApiKeyCheck } from "./server/apiKey.ts";
import { bounded } from "./server/bounded.ts";
import { chatRpc, chatsRpc, describeAccounts, describeRpc, moveCheckRpc } from "./server/capabilities.ts";
import { type ChatFacts, chatFactsOf, readChatAccount, resolveChatAccount } from "./server/chatAccount.ts";
import { readChatsAccounts } from "./server/chatsAccounts.ts";
import { checkDefault, defaultOptions } from "./server/defaults.ts";
import { createFamilies } from "./server/families.ts";
import { allConfigDirs, createDiscovery, defaultDir, displayName, jobDirFor, toView } from "./server/discover.ts";
import { ACCOUNT_VAR, directoryExists, sessionEnv, withAskedAccount } from "./server/hook.ts";
import { openLogin } from "./server/login.ts";
import { cleanLoginCode, loginLinkIn } from "./server/loginLink.ts";
import { createChatLimits } from "./server/chatLimits.ts";
import { createHistory } from "./server/history.ts";
import { FRESH_FOR_MS, usedSummary } from "./server/limits.ts";
import { migrateFromTokens } from "./server/migrate.ts";
import { readMoveCheck } from "./server/moveCheck.ts";
import { createOverview, createUsageRow } from "./server/overview.ts";
import { pillStateFor } from "./server/pill.ts";
import { createProfiles, ownLogin } from "./server/profile.ts";
import { createEventRing } from "./server/pulse-events.ts";
import { createPulse, pulseEventsRpc, pulseLoginsOf, pulseManifestRpc, pulseSnapshotRpc } from "./server/pulse.ts";
import { createPulseRefresh } from "./server/pulseRefresh.ts";
import { type CliProvider, createSessionDirs, liveLoginDir } from "./server/sessionDir.ts";
import { createSessionLedger } from "./server/sessionLedger.ts";
import { createProjects } from "./server/projects.ts";
import { createReadings } from "./server/readings.ts";
import { createRefreshOne } from "./server/refreshOne.ts";
import { reloadAgent } from "./server/reload.ts";
import { createSerial } from "./server/serial.ts";
import { createSnapshot } from "./server/snapshot.ts";
import { OVERVIEW_SNAPSHOT_FILE, STATE_FILE, USAGE_HISTORY_FILE, USAGE_READINGS_FILE, loadRegistry, readRegistry, writeRegistry } from "./server/store.ts";
import { switchAccount } from "./server/switchAccount.ts";
import { createDeferredRestarts } from "./server/deferred.ts";
import { subagentsWorking } from "./server/subagents.ts";
import { transcriptExists, unsavedSession } from "./server/transcript.ts";
import { listChats, switchAll } from "./server/switchAll.ts";
import { createLoginKeeper, followRenames, reloginHomes } from "./server/logins.ts";
import { createUsage, liveDeps } from "./server/usage.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const projects = createProjects();
  // How long a usage reading stands, from the settings; the next poll goes by a changed value.
  let freshForMs = FRESH_FOR_MS;
  // Every reading taken anyway goes into the history the forecast reads; none is taken for it.
  const history = createHistory({ path: USAGE_HISTORY_FILE });
  const usage = createUsage(
    {
      ...liveDeps,
      onReading: (dir, result, measuredAt) => void history.record(dir, result, measuredAt),
      saved: createReadings({ path: USAGE_READINGS_FILE }),
    },
    () => freshForMs,
  );
  // Who each account's own login belongs to; discovery's answer comes from a cache that chats
  // running on another account rewrite.
  const profiles = createProfiles();
  const discovery = createDiscovery();
  const log = (line: string) => console.error(line);
  const snapshot = createSnapshot({ path: OVERVIEW_SNAPSHOT_FILE, log });
  const overridingVar = createApiKeyCheck();
  const sessionDir = createSessionDirs();
  const families = createFamilies();
  // What the session-open hook gave each chat the last time it opened: the one thing that says
  // which account a restarted session took before its process exists.
  const ledger = createSessionLedger();

  // One-time upgrade from 0.1.x: delete the old switching keys and drop their registry fields.
  void migrateFromTokens(STATE_FILE, log);

  /** Where a chat that nobody has switched runs: the config directory the daemon would
   *  hand Claude Code, which is `~/.claude` unless the daemon itself was started with
   *  `CLAUDE_CONFIG_DIR` set. */
  const unboundDir = () => process.env.CLAUDE_CONFIG_DIR || defaultDir();

  /** The config directory a chat runs in when nobody has switched it: what its running
   *  process says, else a guess from its working directory, else the daemon's default. */
  async function homeOfChat(agentId: string, cwd: string, paseo: PaseoApi): Promise<string> {
    const live = await sessionDir(agentId);
    if (live.found) {
      if (live.configDir === null) return defaultDir();
      if (await directoryExists(live.configDir)) return canonical(live.configDir);
    }
    // A closed chat of a profile that pins its directory ("Claude (Work)") runs there.
    const agent = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const pinned = agent === null ? null : (await families.of(paseo, agent.agent.provider))?.configDir;
    if (typeof pinned === "string" && (await directoryExists(pinned))) return canonical(pinned);
    return (await jobDirFor(cwd)) ?? unboundDir();
  }

  const persist = (registry: Registry) => writeRegistry(registry, STATE_FILE, log);
  /** How the pill and the workspace popover read each login and its allowance, so the two never
   *  disagree. */
  const loginDeps = {
    identify: (home: string) => discovery.identify(home),
    authorised: (home: string) => usage.authorised(home),
    usageFor: async (home: string, manual: boolean) => {
      const cached = usage.cached(home);
      if (cached !== null && !usage.stale(home)) return cached;
      return usage.measure(home, defaultDir(), manual);
    },
    info: (home: string) => usage.info(home),
    profile: (home: string) => profiles.identityOf(home, defaultDir()),
  };
  /** One queue for the read-modify-writes this feature adds, so chats starting together and a
   *  workspace being set or archived never write over each other. */
  const serial = createSerial();
  /** Accounts renamed from their directory's random name, old id to new: a writer that read the
   *  registry before the rename still writes the old id, and is pointed at the new one. */
  const renames = new Map<string, string>();
  const update = (change: (registry: Registry) => Registry) =>
    serial(async () => {
      const next = followRenames(change(await readRegistry()), renames);
      await persist(next);
      return next;
    });

  /** One account as an automatic pick sees it: null when its directory is gone or it is logged
   *  out, else what is known of its allowance. */
  async function candidateFor(account: Account, meterable: boolean): Promise<Candidate | null> {
    if (!(await directoryExists(account.home))) return null;
    const loggedIn = await discovery.identify(account.home).then((who) => who.loggedIn, () => false);
    if (!loggedIn) return null;
    const cached = usage.cached(account.home);
    const reading = !meterable
      ? null
      : cached !== null && !usage.stale(account.home)
        ? cached
        : await usage.measure(account.home, defaultDir(), false).catch(() => null);
    const known = reading !== null && reading.state === "ok";
    return { account, known, fiveHour: known ? reading.fiveHour : null, sevenDay: known ? reading.sevenDay : null };
  }

  /** The account an automatic pick chooses for a new chat of `provider` now. Each account gets
   *  `AUTO_READ_MS` in all (login check and allowance reading); one that takes longer counts as
   *  unknown, so a slow Keychain, `claude` or network never holds a new chat back for longer. */
  async function autoPick(provider: string): Promise<Account | null> {
    if (!isProviderId(provider) || !PROVIDERS[provider].supported) return null;
    const registry = await readRegistry();
    const meterable = PROVIDERS[provider].meterable;
    const candidates = await Promise.all(
      registry.accounts
        .filter((account) => account.provider === provider)
        .map((account) => {
          const unknown: Candidate = { account, known: false, fiveHour: null, sevenDay: null };
          const gaveUp = new Promise<Candidate>((resolve) => setTimeout(() => resolve(unknown), AUTO_READ_MS).unref?.());
          return Promise.race([candidateFor(account, meterable).catch(() => null), gaveUp]);
        }),
    );
    const policy = (await prefs()).autoPolicy;
    return pickAuto(candidates.filter((candidate): candidate is Candidate => candidate !== null), policy);
  }

  /** The plugin's preferences, or their defaults while they cannot be read. */
  async function prefs() {
    const state = await settings.read().catch(() => null);
    return state !== null && state.status === "ready" ? state.values : defaultPreferences;
  }

  // Paseo Pulse (server/pulse.ts): the logins of the last overview with the usage cache laid
  // over them. A read answers from those and nudges the auto-refresh (server/pulseRefresh.ts),
  // so the numbers stay fresh at the user's interval while no Paseo window polls them.
  const pulseRefresh = createPulseRefresh({
    rows: async () => ({ rows: (await snapshot.read()).overview?.accounts ?? [], registry: await readRegistry() }),
    usage,
    defaultDir,
    intervalMs: () => freshForMs,
    log,
  });
  const pulse = createPulse({
    ring: createEventRing(),
    logins: async () => pulseLoginsOf((await snapshot.read()).overview?.accounts ?? [], { registry: await readRegistry(), cached: usage.cached, info: usage.info }),
    refresh: () => pulseRefresh.kick(),
  });

  void prefs().then((values) => {
    freshForMs = values.refreshMinutes * MINUTE_MS;
    pulse.setShown(values.pulse);
  });
  const stopFollowingSettings = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    freshForMs = state.values.refreshMinutes * MINUTE_MS;
    pulse.setShown(state.values.pulse);
  });

  /** The language the daemon writes messages in: the plugin's setting, else the daemon's. */
  async function serverStrings() {
    const language = (await prefs()).language;
    return t(language === "auto" ? detectLocale() : language);
  }

  const overviewFor = createOverview({
    // The registered directories only: nothing is looked for on the machine.
    discover: async (_paths, refresh) => {
      const registry = await readRegistry();
      return Promise.all(
        registry.accounts.map(async (account) => toView(account.home, await discovery.identify(account.home, refresh), account.provider)),
      );
    },
    identify: (dir, refresh) => discovery.identify(dir, refresh),
    readRegistry,
    projects,
    usage,
    defaultDir,
    profile: (home, refresh) => profiles.identityOf(home, defaultDir(), { refresh }),
    onVerified: (seen) => void keeper.remember(seen).catch((error: unknown) => log(`accounts: could not remember logins: ${String(error)}`)),
    log,
  });

  /** Remembers whose login each account is and finishes sign-ins into fresh directories. */
  const keeper = createLoginKeeper({
    readRegistry,
    update,
    profile: async (home) => {
      const answer = await profiles.identityOf(home, defaultDir(), { refresh: true });
      return answer === null ? null : { email: answer.email, orgName: answer.orgName, ...(answer.orgId === "" ? {} : { orgId: answer.orgId }) };
    },
    // Under the plugin's own folder and random, so two sign-ins never share one.
    newHome: () => join(dirname(STATE_FILE), "logins", randomUUID()),
    makeDir: async (path) => {
      await mkdir(path, { recursive: true, mode: 0o700 });
    },
    moveHistory: (from, to) => history.move(from, to),
    onRenamed: (from, to) => {
      renames.set(from, to);
      log(`accounts: ${from} is named ${to} after its login`);
    },
    log,
  });

  /** Every config directory the plugin treats as real: everything discovery finds, plus
   *  every registered directory, which may live outside both discovery families. */
  async function knownHomes(api: PaseoApi): Promise<string[]> {
    const [registry, rows] = await Promise.all([readRegistry(), projects.list(api)]);
    const discovered = await allConfigDirs(rows.map((row) => row.path));
    return [...new Set([...registry.accounts.map((account) => account.home), ...discovered])];
  }

  /** Whether a session's transcript is on disk, looked for in every config directory a chat can
   *  run in: the known ones, the daemon's own and, for one chat, the one its process runs in.
   *  The directories are worked out once per check. Anything that fails counts as found: the
   *  guard must never block a switch because of an error of its own. */
  function transcriptCheck(api: PaseoApi, agentId: string | null) {
    let homes: Promise<string[]> | null = null;
    const homesOnce = () =>
      (homes ??= (async () => {
        const live = agentId === null ? null : await sessionDir(agentId);
        const own = live?.found ? (live.configDir ?? defaultDir()) : null;
        // A profile's pinned directory holds its chats' transcripts, registered or not.
        const pins = Object.values(await families.all(api)).flatMap((family) => (family.configDir === null ? [] : [family.configDir]));
        return [...new Set([...(await knownHomes(api)), unboundDir(), ...pins, ...(own === null ? [] : [own])])];
      })());
    return (sessionId: string) => homesOnce().then((found) => transcriptExists(sessionId, found)).catch(() => true);
  }

  const usageRowFor = createUsageRow({
    knownHomes,
    identify: (dir, refresh) => discovery.identify(dir, refresh),
    usage,
    defaultDir,
  });

  /** The directory an account id names, or an absolute path as given. */
  async function homeFor(id: string): Promise<{ home: string; provider: ProviderId } | null> {
    if (id.startsWith("/")) return { home: id, provider: providerForHome(id) ?? "claude" };
    const account = accountById(await readRegistry(), id);
    return account === null ? null : { home: account.home, provider: account.provider };
  }

  /** A new directory for an account added from the screen: Claude's under the plugin's own
   *  folder, Codex's named so discovery finds it, never one the registry names. */
  async function freshHome(provider: ProviderId): Promise<string> {
    // A Claude account lives under the plugin's own folder, never where a terminal's `/login`
    // could write over it.
    if (provider === "claude") {
      const home = join(dirname(STATE_FILE), "logins", randomUUID());
      await mkdir(home, { recursive: true, mode: 0o700 });
      return home;
    }
    const stem = provider === "codex" ? ".codex-account-" : ".claude-account-";
    const registry = await readRegistry();
    const taken = new Set([...registry.accounts.map((account) => account.home), ...reloginHomes(registry)]);
    for (let n = 1; ; n += 1) {
      const candidate = join(homedir(), `${stem}${n}`);
      if (taken.has(candidate)) continue;
      // Created here, not only looked for: two requests at once never get the same one.
      try {
        await mkdir(candidate);
        return candidate;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }


  /** The chat with exactly this id as Paseo has it, or null. */
  const chatLookup = async (paseo: PaseoApi, agentId: string): Promise<ChatFacts | null> =>
    chatFactsOf(await paseo.agents.ref(agentId).refresh().catch(() => null), agentId, (provider) => families.of(paseo, provider));

  /** Whether restarting the chat now would lose it: its first turn is not on disk yet. */
  const unsavedOf = (paseo: PaseoApi) => (agentId: string, chat: ChatFacts | null) =>
    chat === null
      ? Promise.resolve(false)
      : unsavedSession({ provider: chat.provider, sessionId: chat.sessionId, createdAt: chat.createdAt }, transcriptCheck(paseo, agentId));

  /** What the resolver reads to tell which account a chat is on. */
  const resolveDeps = {
    readRegistry,
    live: (agentId: string, provider: CliProvider) => sessionDir(agentId, { provider }),
    ledger: (agentId: string) => ledger.last(agentId),
    defaultDir,
  };

  /** Whose login an account holds, from Anthropic and not from the cache a chat rewrites. Bounded:
   *  a slow Keychain or `claude` must not hold a read that a person is waiting on. */
  const identityOf = (account: Account, refresh = false): Promise<Identity | null> =>
    bounded(
      discovery
        .identify(account.home, refresh)
        .then((discovered) => ownLogin(account, discovered, (home) => profiles.identityOf(home, defaultDir(), { refresh }))),
      IDENTITY_READ_MS,
      null,
    );

  /** Other registered directories logged in to the same account, the way the Accounts screen
   *  groups them: same email under the same organisation. */
  async function sameLogin(account: Account): Promise<Account[]> {
    const mine = await identityOf(account);
    if (mine === null || mine.email === "") return [];
    const key = loginKey(mine, account.home);
    const others = (await readRegistry()).accounts.filter((other) => other.provider === account.provider && other.id !== account.id);
    const known = await Promise.all(others.map(async (other) => ({ other, who: await identityOf(other) })));
    return known.filter(({ other, who }) => who !== null && loginKey(who, other.home) === key).map(({ other }) => other);
  }

  /** The allowance of the account a chat runs on, and how old it is. */
  const limitsOf = createChatLimits({ usage, defaultDir, siblings: sameLogin, readMs: LIMITS_READ_MS, freshForMs: () => freshForMs });

  const refreshOne = createRefreshOne({
    usage,
    defaultDir,
    account: async (id) => accountById(await readRegistry(), id),
    siblings: sameLogin,
  });

  server.handle(listAccounts, async (input, { paseo }) => {
    const settled = await keeper.settle().catch((error: unknown) => {
      log(`accounts: could not apply a sign-in: ${String(error)}`);
      return false;
    });
    // A finished sign-in moved an account: what was read of its directories is stale.
    const [overview, override] = await Promise.all([overviewFor(paseo, input.refresh || settled, input.force), overridingVar(paseo)]);
    // Under Auto there is no default account to badge; the one Auto would pick now is shown.
    const registry = await readRegistry();
    const now = registry.defaults?.claude === AUTO ? ((await autoPick("claude"))?.id ?? "") : "";
    const accounts = overview.accounts.map((row) => ({ ...row, autoNow: now !== "" && row.accountIds.includes(now) }));
    const answer = { ...overview, accounts, overridingVar: override };
    // Not awaited: the answer does not wait for the disk, and a failed save only logs.
    if (answer.error === "") void snapshot.save(answer);
    return answer;
  });

  server.handle(snapshotRpc, () => snapshot.read());

  // For Paseo Pulse: what the accounts show there, the readings, and what happened since a cursor.
  server.handle(pulseManifestRpc, () => pulse.manifest());
  server.handle(pulseSnapshotRpc, (input) => pulse.snapshot(input));
  server.handle(pulseEventsRpc, (input) => pulse.events(input));

  server.handle(refreshAccountRpc, (input) => refreshOne(input.account));

  // From the accounts the screen last showed, each with its newest reading in the history: the
  // forecast asks the usage endpoint nothing itself.
  server.handle(forecastRpc, async (input) => {
    const [saved, registry] = await Promise.all([snapshot.read(), readRegistry()]);
    const rows = saved.overview?.accounts ?? [];
    const readings = new Map(
      await Promise.all(
        rows.map(async (row) => {
          const homes = row.accountIds.map((id) => accountById(registry, id)?.home ?? "").filter((home) => home !== "");
          return [row.key, await history.samplesOf(homes)] as const;
        }),
      ),
    );
    const samplesOf = (row: AccountView) => readings.get(row.key) ?? [];
    return computeForecast({ ...input, rows: rows.map((row) => withLatestReading(row, samplesOf(row))), samples: samplesOf, now: Date.now() });
  });

  server.handle(fetchUsage, async (input, { paseo }) => {
    const found = await homeFor(input.account);
    if (found === null) return usageRowFor(paseo, input.account);
    const row = await usageRowFor(paseo, found.home);
    // `id` is the key the client merges this answer back on, so it is the id that asked.
    // Grouping fields stay empty: this answer is about one directory, and the client merges
    // only the meters and usage errors from it.
    return {
      ...row,
      id: input.account,
      home: found.home,
      provider: found.provider,
      registered: !input.account.startsWith("/"),
    };
  });

  // Registers a directory. With `login`, also creates it and opens a login terminal.
  server.handle(connectAccount, async (input, { paseo }) => {
    const nothing = { account: "", terminal: "" };
    if (!isProviderId(input.provider) || !PROVIDERS[input.provider].supported) {
      return { ...nothing, code: "unsupported-provider" as const, error: "" };
    }
    // Trimmed, because the home is matched against discovery and hashed into a Keychain name.
    const home = input.home === "" ? await freshHome(input.provider) : canonical(input.home);
    if (!home.startsWith("/")) return { ...nothing, code: "not-absolute" as const, error: "" };
    if ((await readRegistry()).accounts.some((account) => account.home === home)) {
      return { ...nothing, code: "already-registered" as const, error: "" };
    }
    await mkdir(home, { recursive: true });
    // Checked and named again inside the queue, where nothing else adds an account meanwhile.
    let account = null as { id: string; label: string; provider: ProviderId; home: string } | null;
    await update((current) => {
      if (current.accounts.some((existing) => existing.home === home)) return current;
      const id = uniqueId(displayName(home), new Set([AUTO, ...current.accounts.map((a) => a.id)]));
      account = { id, label: input.label === "" ? id : input.label, provider: input.provider as ProviderId, home };
      return registerAccount(current, account);
    });
    if (account === null) return { ...nothing, code: "already-registered" as const, error: "" };
    const { id } = account;
    if (!input.login) return { account: id, terminal: "", code: "" as const, error: "" };
    const opened = signIn(await openLogin(paseo, input.provider, account.home, account.label));
    return { account: id, terminal: opened.terminal, code: opened.code, error: opened.error };
  });

  // Forgets accounts. Never deletes a directory, logs anybody out or touches the Keychain.
  server.handle(removeAccount, async (input) => {
    const nothing = { removed: [], hidden: [], error: "" };
    const read = await loadRegistry();
    if (read.state === "unreadable") return { ...nothing, code: "registry-unreadable" as const };
    let result = removeAccounts(read.registry, input.accounts);
    if (!result.ok) return { ...nothing, code: "unknown-account" as const };
    await update((current) => {
      const again = removeAccounts(current, input.accounts);
      if (again.ok) result = again;
      return again.ok ? again.registry : current;
    });
    return { removed: result.removed, hidden: result.hidden, code: "" as const, error: "" };
  });

  /** Login terminals this plugin opened: the only ones whose link is read or that take a code. */
  const signIns = new Set<string>();
  function signIn<T extends { terminal: string }>(opened: T): T {
    if (opened.terminal !== "") signIns.add(opened.terminal);
    return opened;
  }

  // For a sign-in from a phone: the link to open in its browser, and the code the page shows.
  server.handle(loginLinkRpc, async (input, { paseo }) => {
    if (!signIns.has(input.terminal)) return { url: "", known: false };
    const captured = await paseo.terminals.ref(input.terminal).capture({ stripAnsi: true }).catch(() => null);
    return { url: captured === null ? "" : loginLinkIn(captured.lines.join("\n")), known: true };
  });

  server.handle(loginCodeRpc, async (input, { paseo }) => {
    if (!signIns.has(input.terminal)) return { code: "unknown-terminal" as const };
    const code = cleanLoginCode(input.code);
    if (code === null) return { code: "bad-code" as const };
    // The code is typed into the prompt and never logged or kept.
    paseo.terminals.ref(input.terminal).write(`${code}\r`);
    return { code: "" as const };
  });

  // Reports that the login terminal started, not that the login finished.
  server.handle(loginAccount, async (input, { paseo }) => {
    const found = await homeFor(input.account);
    if (found === null) return { terminal: "", code: "unknown-account" as const, error: "" };
    try {
      // A registered Claude account signs in into a fresh directory and moves there once the
      // login is checked, so a sign-in never writes over the login another account holds.
      if (found.provider === "claude" && !input.account.startsWith("/")) {
        const home = await keeper.start(input.account);
        if (home === null) return { terminal: "", code: "unknown-account" as const, error: "" };
        const opened = signIn(await openLogin(paseo, "claude", home, input.account).catch(async (error: unknown) => {
          await keeper.cancel(input.account);
          throw error;
        }));
        if (opened.terminal === "") await keeper.cancel(input.account);
        return opened;
      }
      return signIn(await openLogin(paseo, found.provider, found.home, displayName(found.home)));
    } catch (error) {
      return { terminal: "", code: "" as const, error: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(switchAccountRpc, async (input, { paseo }) => {
    const result = await switchAccount(
      { agentId: input.agentId, accountId: input.account, afterTurn: input.afterTurn },
      {
        readRegistry,
        writeRegistry: persist,
        // Through the queue the hook writes by, so a chat bound during the restart is not lost.
        update,
        exists: directoryExists,
        identify: (home) => discovery.identify(home),
        chat: (agentId) => chatLookup(paseo, agentId),
        unsaved: unsavedOf(paseo),
        reload: (agentId) => reloadAgent(agentId),
        working: (chat) => subagentsBusy(chat.id, chat.sessionId),
        defer: (agentId, account, previous) => deferred.defer(paseo, agentId, account, previous),
        // Right after a restart there may be no process yet, so the hook's own record counts first.
        verify: async (_chat, target, since) =>
          judgeApplied({
            record: ledger.last(input.agentId),
            live: await sessionDir(input.agentId, { provider: target.provider, fresh: true }),
            provider: target.provider,
            target,
            defaultDir: defaultDir(),
            since,
          }),
      },
    );
    // A switch that restarted the chat (or will on its next open) replaces one waiting for its work.
    if (result.code === "" && result.applied !== "after-turn") deferred.drop(input.agentId);
    // The popover has closed by the time this answers; the log keeps the reason.
    if (result.code !== "") log(`accounts: switching ${input.agentId} to ${input.account} failed (${result.code}) ${result.error}`.trimEnd());
    else if (result.applied === "pending" || result.applied === "unverified") {
      log(`accounts: switching ${input.agentId} to ${input.account} is ${result.applied}`);
    }
    return result;
  });

  /** The directory whose login a chat's open session uses: its process's, else the one the hook
   *  gave it when it opened (the process only starts with the first turn). "" when neither says. */
  async function loginDirOf(agentId: string, provider: CliProvider): Promise<string> {
    const live = await sessionDir(agentId, { provider });
    if (live.found) return liveLoginDir(live, provider, defaultDir());
    const opened = ledger.last(agentId);
    if (opened === undefined || opened.injected === undefined) return "";
    return canonical(opened.injected === "" ? defaultDir() : opened.injected);
  }

  /** Whether a subagent still runs in a chat's process (see server/subagents.ts). Subagents live in
   *  the process, so a chat with none running has none working. */
  async function subagentsBusy(agentId: string, sessionId: string | null | undefined): Promise<boolean> {
    if (sessionId === null || sessionId === undefined || sessionId === "") return false;
    // The process listing shared for a few seconds is enough: a subagent lives for minutes.
    const live = await sessionDir(agentId, { provider: "claude" });
    if (!live.found) return false;
    return subagentsWorking(sessionId, live.configDir ?? defaultDir()).catch(() => false);
  }

  /** Chats moved while they were working, restarted on the account once that work is done (see
   *  server/deferred.ts). */
  const deferred = createDeferredRestarts<PaseoApi>({
    chat: (api, agentId) => chatLookup(api, agentId),
    subagentsWorking: (chat) => subagentsBusy(chat.id, chat.sessionId),
    readRegistry,
    update,
    resolveId: (id) => renames.get(id) ?? id,
    loginDir: (agentId, provider) => loginDirOf(agentId, provider === "codex" ? "codex" : "claude"),
    unsaved: (api, agentId, chat) => unsavedOf(api)(agentId, chat),
    reload: (agentId) => reloadAgent(agentId),
    log,
  });

  server.on("agent.turn_ended", ({ agent }, { paseo }) => deferred.turnEnded(paseo, agent.id));
  server.on("agent.archived", ({ agent }) => deferred.drop(agent.id));
  server.on("agent.closed", ({ agent }) => deferred.drop(agent.id));

  server.handle(switchAllRpc, async (input, { paseo }) => {
    const result = await switchAll(input.account, {
      readRegistry,
      update,
      exists: directoryExists,
      identify: (home) => discovery.identify(home),
      chats: async () => {
        // Fresh: a person pressing this means every chat, a profile added a moment ago included.
        const known = await families.all(paseo, true);
        return (await listChats(paseo)).map((chat) => ({ ...chat, provider: familyOf(chat.provider, known)?.family ?? chat.provider }));
      },
      running: (chat) => loginDirOf(chat.id, chat.provider === "codex" ? "codex" : "claude"),
      busyNow: async (agentId) => {
        const chat = await chatLookup(paseo, agentId);
        return chat !== null && (chat.busy || (await subagentsBusy(agentId, chat.sessionId)));
      },
      subagentsWorking: (chat) => subagentsBusy(chat.id, chat.sessionId),
      reload: (agentId) => reloadAgent(agentId),
      defer: (agentId, account, previous) => deferred.defer(paseo, agentId, account, previous),
      hasTranscript: transcriptCheck(paseo, null),
    });
    // The screen only has room for counts; the reasons go here.
    if (result.code !== "") log(`accounts: moving all chats to ${input.account} refused (${result.code})`);
    if (result.failed > 0) log(`accounts: ${result.failed} chats kept their account: ${result.error}`);
    return result;
  });

  server.handle(pillStateRpc, async (input, { paseo }) => {
    const override = await overridingVar(paseo);
    const state = await pillStateFor(
      { agentId: input.agentId, cwd: input.cwd, manual: input.manual },
      {
        ...loginDeps,
        readRegistry,
        projectHome: () => homeOfChat(input.agentId, input.cwd, paseo),
        running: async () => (await loginDirOf(input.agentId, "claude")) || null,
        // Only between turns: during one the pill already waits for the turn.
        held: async () => {
          const chat = await chatLookup(paseo, input.agentId);
          return chat !== null && !chat.busy && (await subagentsBusy(chat.id, chat.sessionId));
        },
      },
    );
    return { ...state, overridingVar: override };
  });

  server.handle(getDefaultRpc, async (input) => {
    const registry = await readRegistry();
    const options = defaultOptions(registry, input.provider);
    const checked = await checkDefault(registry, input.provider, { directoryExists });
    if (checked.state === "unset") return { account: "", problem: "" as const, label: "", options };
    if (checked.state === "auto") return { account: AUTO, problem: "" as const, label: "", options };
    if (checked.state === "ok") return { account: checked.account.id, problem: "" as const, label: checked.account.label, options };
    return { account: checked.id, problem: checked.problem, label: checked.label, options };
  });

  // Only decides where chats opened from now on land; no binding is touched.
  server.handle(setDefaultRpc, async (input) => {
    if (!isProviderId(input.provider) || !PROVIDERS[input.provider].supported) return { code: "unsupported-provider" as const };
    const read = await loadRegistry();
    if (read.state === "unreadable") return { code: "registry-unreadable" as const };
    const account = input.account === "" ? null : input.account;
    // The same default again changes nothing: releasing Auto's workspaces now would quietly
    // move their tasks onto a fresh pick.
    if ((read.registry.defaults?.[input.provider] ?? null) === account) return { code: "" as const };
    if (account !== null) {
      // Refuse a default the hook could not use, before anything is written.
      const checked = await checkDefault(setDefault(read.registry, input.provider, account), input.provider, { directoryExists });
      if (checked.state === "broken") return { code: checked.problem };
    }
    // Workspaces an automatic pick placed follow the new default; a person's choice stays.
    await update((registry) => unpinAutomatic(setDefault(registry, input.provider, account), input.provider));
    return { code: "" as const };
  });

  // For God Mode: what an assistant outside Paseo may read and do here, and the chat a switch
  // would restart, so its confirmation names the chat rather than an id.
  server.handle(describeRpc, () => describeAccounts());
  server.handle(chatRpc, (input, { paseo }) =>
    readChatAccount(input, {
      ...resolveDeps,
      chat: (agentId) => chatLookup(paseo, agentId),
      identity: (account) => identityOf(account, input.force),
      limits: limitsOf,
    }),
  );
  server.handle(chatsRpc, (input, { paseo }) =>
    readChatsAccounts(input, {
      ...resolveDeps,
      list: async (statuses, cursor, limit) => {
        const page = await paseo.agents.list({
          filter: { statuses: statuses as ("running" | "initializing" | "idle" | "closed" | "error")[], includeArchived: false },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: cursor === null ? { limit } : { limit, cursor },
        });
        return {
          entries: page.entries,
          nextCursor: page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? null) : null,
        };
      },
      family: (provider) => families.of(paseo, provider),
      identity: (account) => identityOf(account),
      limits: (account) => limitsOf(account, false),
    }),
  );
  server.handle(moveCheckRpc, (input, { paseo }) =>
    readMoveCheck(
      { agentId: input.agentId, accountId: input.account },
      {
        readRegistry,
        chat: (agentId) => chatLookup(paseo, agentId),
        exists: directoryExists,
        identify: (home) => discovery.identify(home),
        unsaved: unsavedOf(paseo),
        current: (chat) => resolveChatAccount(chat, resolveDeps),
        identity: (account) => identityOf(account),
      },
    ),
  );

  // The pill's chats: Claude's own and those of every profile extending it. Rejects when the config
  // cannot be read, so the client asks again rather than taking "no profiles" for an answer.
  server.handle(claudeProvidersRpc, async (_input, { paseo }) => {
    const known = await families.read(paseo);
    return { providers: ["claude", ...Object.keys(known)] };
  });

  server.before("agent.session_open", async (input, { paseo }) => {
    const strings = await serverStrings();
    const env = await sessionEnv(input.request, {
      // A file this version cannot read is not "no accounts": every chat would be refused or
      // placed anew. Throwing makes the hook leave the session as Paseo built it.
      readRegistry: async () => {
        const read = await loadRegistry();
        if (read.state === "unreadable") throw new Error(`${STATE_FILE} could not be read`);
        return read.registry;
      },
      writeRegistry: persist,
      directoryExists,
      defaultDir,
      autoPick,
      update,
      family: (provider) => families.of(paseo, provider),
      oneAccountPerWorkspace: async () => (await prefs()).oneAccountPerWorkspace,
      // Bounded like a pick: an answer that takes longer is "could not be told".
      loggedIn: (home, fresh = false) =>
        Promise.race([
          discovery.identify(home, fresh).then((who) => who.loggedIn, () => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), AUTO_READ_MS).unref?.()),
        ]),
      inheritedEnv: () => process.env,
      refusalText: (code: RefusalCode, values) => refusalText(strings, code, values),
      log,
    });
    // Under the provider a profile extends, or its opens would go unrecorded and a switch of its
    // chat could never be told to have taken.
    ledger.note({ ...input.request, provider: await families.name(paseo, input.request.provider) }, env);
    return env === undefined ? undefined : { ...input.request, env };
  });

  /** Every login with its allowance, as the pill lists them, with no chat behind them: `current`
   *  is false throughout, for the caller to set. */
  async function loginRows(registry: Registry, manual: boolean) {
    const state = await pillStateFor(
      { agentId: "", cwd: "", manual },
      { ...loginDeps, readRegistry: async () => registry, projectHome: async () => null },
    );
    return state.accounts;
  }

  // The composer's "Claude account" attachment: Auto, then every logged-in Claude login.
  server.handle(accountSearchRpc, async (input) => {
    const strings = await serverStrings();
    const query = input.query.trim().toLowerCase();
    const rows = (await loginRows(await readRegistry(), false)).filter((row) => row.provider === "claude" && row.loggedIn);
    const items = [
      {
        id: AUTO,
        identifier: strings.workspaceAutoNone,
        title: strings.attachAutoTitle,
        url: USAGE_URL,
        text: strings.attachAutoText,
        resourceType: ACCOUNT_RESOURCE,
      },
      ...rows.map((row) => {
        const name = loginLabel({ email: row.email, orgName: row.orgName, plan: "" }, row.label);
        return {
          id: row.switchTo,
          identifier: row.label,
          title: name,
          subtitle: usedSummary(row.fiveHour, row.sevenDay, strings),
          url: USAGE_URL,
          // The label rather than the login: this text goes into the chat's prompt.
          text: strings.attachAccountText.replace("{label}", row.label),
          resourceType: ACCOUNT_RESOURCE,
        };
      }),
    ];
    const matching = query === "" ? items : items.filter((item) => `${item.identifier} ${item.title}`.toLowerCase().includes(query));
    return { items: matching };
  });

  // A new workspace's first chat: its "Claude account" attachment becomes its environment.
  server.before("workspace.create", ({ request }) => {
    const next = withAskedAccount(request);
    if (next !== undefined) log(`accounts: a new workspace's first chat asks for ${next.agent?.env?.[ACCOUNT_VAR] ?? ""}`);
    return next;
  });

  server.handle(workspaceStateRpc, async (input) => {
    const registry = await readRegistry();
    const own = workspaceAccount(registry, input.workspaceId, input.provider);
    const checked = await checkDefault(registry, input.provider, { directoryExists });
    const next =
      checked.state === "auto"
        ? { source: "auto" as const, account: (await autoPick(input.provider))?.id ?? "" }
        : checked.state === "ok"
          ? { source: "default" as const, account: checked.account.id }
          : checked.state === "broken"
            ? { source: "default" as const, account: checked.id }
            : { source: "folder" as const, account: "" };
    const accounts = (await loginRows(registry, input.manual))
      .filter((row) => row.provider === input.provider)
      .map((row) => ({ ...row, current: own !== null && row.accountIds.includes(own.id) }));
    return { account: own?.id ?? "", default: registry.defaults?.[input.provider] ?? "", next, accounts };
  });

  // An archived workspace takes no new chats, so its accounts would only pile up.
  server.on("workspace.archived", async ({ workspace }) => {
    const read = await loadRegistry();
    if (read.state === "unreadable" || read.registry.workspaces?.[workspace.id] === undefined) return;
    await update((registry) => forgetWorkspace(registry, workspace.id));
  });

  return () => stopFollowingSettings();
}

/** Where a "Claude account" attachment links to: the subscription's own usage page. */
const USAGE_URL = "https://claude.ai/settings/usage";

/** How long an automatic pick waits on one account before treating its allowance as unknown. */
const AUTO_READ_MS = 3_000;

/** How long a chat's account waits for whose login it holds, and for one reading of its
 *  allowance, before answering with what it has. A plugin call is abandoned at 30 s. */
const IDENTITY_READ_MS = 4_000;
const LIMITS_READ_MS = 9_000;

const MINUTE_MS = 60_000;
