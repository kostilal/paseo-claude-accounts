import { RANDOM_NAME, uniqueId } from "../shared/naming.ts";
import { AUTO, type Account, type Registry, type RememberedLogin } from "../shared/registry.ts";

/** How long a sign-in may stay unfinished before it is given up. Its directory stays on disk. */
export const RELOGIN_TTL_MS = 24 * 3_600_000;

/** How many directories an account keeps as former ones. */
const FORMER_HOMES = 3;

/** One login: the same address in the same organisation. The organisation's id decides when both
 *  sides have one; otherwise its name, where a blank name (not read) matches any. */
export function sameLogin(a: RememberedLogin, b: RememberedLogin): boolean {
  if (a.email.toLowerCase() !== b.email.toLowerCase()) return false;
  if (a.orgId && b.orgId) return a.orgId === b.orgId;
  return a.orgName === b.orgName || a.orgName === "" || b.orgName === "";
}

/** What a poll found in one account's own directory, as Anthropic named it. */
export interface Seen {
  accountId: string;
  login: RememberedLogin;
}

/** A remembered login that is no longer in any registered directory, and the account it came from. */
export interface Lost {
  from: string;
  login: RememberedLogin;
}

function withAccount(registry: Registry, id: string, change: (account: Account) => Account): Registry {
  return { ...registry, accounts: registry.accounts.map((account) => (account.id === id ? change(account) : account)) };
}

/** A new account id from a login's address: `anna` for anna@example.com. */
function idFor(registry: Registry, email: string): string {
  const local = email.split("@")[0]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return uniqueId(local === "" ? "account" : local, new Set([AUTO, ...registry.accounts.map((account) => account.id)]));
}

/** An account renamed everywhere the registry names it: its chats, defaults and workspaces. */
function renameAccount(registry: Registry, from: string, to: string): Registry {
  const swap = (id: string) => (id === from ? to : id);
  const map = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).map(([key, id]) => [key, swap(id)]));
  return {
    ...registry,
    accounts: registry.accounts.map((account) => (account.id === from ? { ...account, id: to, label: account.label === from ? to : account.label } : account)),
    agents: map(registry.agents),
    ...(registry.defaults === undefined ? {} : { defaults: map(registry.defaults) }),
    ...(registry.workspaces === undefined
      ? {}
      : { workspaces: Object.fromEntries(Object.entries(registry.workspaces).map(([key, record]) => [key, map(record)])) }),
  };
}

/** References to accounts renamed since a writer read the registry, pointed at the new names:
 *  a binding or default written with an old id would otherwise name no account. Nothing to
 *  follow returns the same object. */
export function followRenames(registry: Registry, renames: ReadonlyMap<string, string>): Registry {
  const ids = new Set(registry.accounts.map((account) => account.id));
  const stale = (id: string) => !ids.has(id) && renames.has(id);
  const refs = [
    ...Object.values(registry.agents),
    ...Object.values(registry.defaults ?? {}),
    ...Object.values(registry.workspaces ?? {}).flatMap((record) => Object.values(record)),
  ];
  if (!refs.some(stale)) return registry;
  const swap = (id: string) => (stale(id) ? renames.get(id)! : id);
  const map = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).map(([key, id]) => [key, swap(id)]));
  return {
    ...registry,
    agents: map(registry.agents),
    ...(registry.defaults === undefined ? {} : { defaults: map(registry.defaults) }),
    ...(registry.workspaces === undefined
      ? {}
      : { workspaces: Object.fromEntries(Object.entries(registry.workspaces).map(([key, record]) => [key, map(record)])) }),
  };
}

/**
 * Accounts updated with the logins their directories hold now. An account with no remembered
 * login remembers this one. An account whose directory now holds another login was written over
 * from outside, by a `/login` in a terminal pointed at that directory: the directory and the
 * chats bound to it stay with the account, which now remembers the newcomer, and the login that
 * was there is returned in `lost` unless another directory still holds it or another account
 * already remembers it. Nothing changed returns the same registry object.
 */
export function observeLogins(
  registry: Registry,
  seen: readonly Seen[],
): { registry: Registry; lost: Lost[]; renamed: Array<{ from: string; to: string }> } {
  let next = registry;
  const lost: Lost[] = [];
  const renamed: Array<{ from: string; to: string }> = [];
  for (const { accountId, login } of seen) {
    const account = next.accounts.find((candidate) => candidate.id === accountId);
    if (account === undefined) continue;
    // An account added under a random directory name takes its login's name once it is known.
    if (RANDOM_NAME.test(accountId)) {
      const to = idFor(next, login.email);
      next = renameAccount(next, accountId, to);
      renamed.push({ from: accountId, to });
    }
    const own = next.accounts.find((candidate) => candidate.home === account.home && candidate.provider === account.provider)!;
    if (account.login !== undefined && sameLogin(account.login, login)) continue;
    const before = account.login;
    next = withAccount(next, own.id, (current) => ({ ...current, login }));
    if (before === undefined) continue;
    const stillHeld = seen.some((other) => sameLogin(other.login, before));
    const remembered = next.accounts.some((other) => other.login !== undefined && sameLogin(other.login, before));
    if (!stillHeld && !remembered) lost.push({ from: own.id, login: before });
  }
  return { registry: next, lost, renamed };
}

/** A logged-out account for a login that lost its directory, at `home`, so the list keeps it and
 *  offers to sign it in again. Named after the login's address. */
export function addLostAccount(registry: Registry, lost: Lost, home: string): Registry {
  const from = registry.accounts.find((account) => account.id === lost.from);
  const id = idFor(registry, lost.login.email);
  const account: Account = { id, label: id, provider: from?.provider ?? "claude", home, login: lost.login };
  return { ...registry, accounts: [...registry.accounts, account] };
}

/** A sign-in into `home` started for an account. */
export function startRelogin(registry: Registry, accountId: string, home: string, now: number): Registry {
  return withAccount(registry, accountId, (account) => ({ ...account, relogin: { home, since: now } }));
}

/** The sign-in under way for an account dropped. */
export function cancelRelogin(registry: Registry, accountId: string): Registry {
  return withAccount(registry, accountId, ({ relogin: _dropped, ...rest }) => rest);
}

export type ReloginOutcome = "moved" | "new-account" | "none";

/**
 * A finished sign-in into `home` applied. The login there is the account's own (or the account
 * remembers none yet): the account moves there, keeps its old directory among its former ones,
 * and the old one is marked hidden. Another login: the account
 * keeps its directory and the fresh one becomes a new account, so signing in as somebody else
 * never takes the place of the login a person meant to renew. Nothing happens unless the account
 * is still waiting on exactly `home`: a second Log in may have replaced it meanwhile.
 */
export function settleRelogin(
  registry: Registry,
  accountId: string,
  home: string,
  login: RememberedLogin,
): { registry: Registry; outcome: ReloginOutcome; oldHome: string } {
  const account = registry.accounts.find((candidate) => candidate.id === accountId);
  const relogin = account?.relogin;
  if (account === undefined || relogin === undefined || relogin.home !== home) return { registry, outcome: "none", oldHome: "" };
  const oldHome = account.home;
  if (account.login === undefined || sameLogin(account.login, login)) {
    const formerHomes = [...(account.formerHomes ?? []).filter((dir) => dir !== oldHome && dir !== home), oldHome].slice(-FORMER_HOMES);
    const moved = withAccount(registry, accountId, ({ relogin: _done, ...rest }) => ({ ...rest, home, login, formerHomes }));
    const shared = moved.accounts.some((other) => other.home === oldHome);
    const hidden = moved.hidden ?? [];
    return {
      registry: shared || hidden.includes(oldHome) ? moved : { ...moved, hidden: [...hidden, oldHome] },
      outcome: "moved",
      oldHome,
    };
  }
  const kept = cancelRelogin(registry, accountId);
  // Somebody else's login that another account already remembers is not added a second time.
  if (kept.accounts.some((other) => other.login !== undefined && sameLogin(other.login, login))) {
    return { registry: kept, outcome: "none", oldHome };
  }
  const id = idFor(kept, login.email);
  const added: Account = { id, label: id, provider: account.provider, home, login };
  return { registry: { ...kept, accounts: [...kept.accounts, added] }, outcome: "new-account", oldHome };
}

/** Sign-ins older than `RELOGIN_TTL_MS` given up. Nothing to give up returns the same object. */
export function dropStaleRelogins(registry: Registry, now: number): Registry {
  const stale = (account: Account) => account.relogin !== undefined && now - account.relogin.since > RELOGIN_TTL_MS;
  if (!registry.accounts.some(stale)) return registry;
  return {
    ...registry,
    accounts: registry.accounts.map((account) => {
      if (!stale(account)) return account;
      const { relogin: _stale, ...rest } = account;
      return rest;
    }),
  };
}

/** Every directory a sign-in is waiting on: never handed out as a new account's directory. */
export function reloginHomes(registry: Registry): Set<string> {
  return new Set(registry.accounts.flatMap((account) => (account.relogin === undefined ? [] : [account.relogin.home])));
}

export interface KeeperDeps {
  readRegistry(): Promise<Registry>;
  /** A read-modify-write through the queue every registry writer shares. */
  update(change: (registry: Registry) => Registry): Promise<Registry>;
  /** Whose login a directory holds, asked of Anthropic with that directory's own token, now.
   *  Null when it holds none (yet) or the answer did not come. */
  profile(home: string): Promise<RememberedLogin | null>;
  /** A directory for a new sign-in, never used before: the caller makes it unique. */
  newHome(): string;
  makeDir(path: string): Promise<void>;
  moveHistory(from: string, to: string): Promise<void>;
  /** An account renamed from the random name of its directory to its login's. */
  onRenamed?(from: string, to: string): void;
  now?(): number;
  log?(line: string): void;
}

/** Remembering logins and finishing sign-ins, against the registry. */
export function createLoginKeeper(deps: KeeperDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.error(line));

  /** The logins Anthropic named, remembered on their accounts, and every login written over kept
   *  as a logged-out account of its own, in one write. */
  async function remember(seen: readonly Seen[]): Promise<void> {
    const current = await deps.readRegistry();
    if (observeLogins(current, seen).registry === current) return;
    const made: string[] = [];
    await deps.update((registry) => {
      const observed = observeLogins(registry, seen);
      let next = observed.registry;
      for (const { from, to } of observed.renamed) deps.onRenamed?.(from, to);
      made.length = 0;
      for (const lost of observed.lost) {
        const home = deps.newHome();
        made.push(home);
        next = addLostAccount(next, lost, home);
        log(`accounts: the directory of ${lost.from} now holds another login; the one it held is kept as an account of its own`);
      }
      return next;
    });
    for (const home of made) await deps.makeDir(home);
  }

  /** Sign-ins applied once their directory holds a login, and given up after a day. True when a
   *  sign-in was applied, so what was read of the old directories is out of date. */
  async function settle(): Promise<boolean> {
    let applied = false;
    const at = now();
    let registry = await deps.readRegistry();
    if (dropStaleRelogins(registry, at) !== registry) registry = await deps.update((current) => dropStaleRelogins(current, at));
    for (const account of registry.accounts) {
      const home = account.relogin?.home;
      if (home === undefined || account.provider !== "claude") continue;
      const login = await deps.profile(home).catch(() => null);
      if (login === null) continue;
      let outcome = "none" as ReloginOutcome;
      let oldHome = "";
      await deps.update((current) => {
        const settled = settleRelogin(current, account.id, home, login);
        outcome = settled.outcome;
        oldHome = settled.oldHome;
        return settled.registry;
      });
      if (outcome === "moved" && oldHome !== "") await deps.moveHistory(oldHome, home);
      if (outcome !== "none") {
        applied = true;
        log(`accounts: the sign-in for ${account.id} finished: ${outcome}`);
      }
    }
    return applied;
  }

  /** The directory a new sign-in for this account goes to: the one a sign-in under way already
   *  waits on, else a new one. Null for an unknown account. */
  async function start(accountId: string): Promise<string | null> {
    const at = now();
    const fresh = deps.newHome();
    let chosen: string | null = null;
    // Chosen inside the queue, so a sign-in that settled a moment ago (its directory now the
    // account's own) is never handed out again.
    await deps.update((registry) => {
      const account = registry.accounts.find((candidate) => candidate.id === accountId);
      if (account === undefined) return registry;
      const pending = account.relogin;
      if (pending !== undefined && at - pending.since <= RELOGIN_TTL_MS && pending.home !== account.home) {
        chosen = pending.home;
        return registry;
      }
      chosen = fresh;
      return startRelogin(registry, accountId, fresh, at);
    });
    if (chosen === fresh) await deps.makeDir(fresh);
    return chosen;
  }

  async function cancel(accountId: string): Promise<void> {
    await deps.update((registry) => cancelRelogin(registry, accountId));
  }

  return { remember, settle, start, cancel };
}
