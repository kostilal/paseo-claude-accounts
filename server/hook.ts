import { stat } from "node:fs/promises";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { askedAccount } from "../shared/attach.ts";
import type { RefusalCode } from "../shared/defaults.ts";
import { canonical } from "../shared/path.ts";
import { OWN_AUTH_VARS, PROVIDERS, type ProviderFamily, envFor, familyOf, isProviderId } from "../shared/providers.ts";
import {
  AUTO,
  type Account,
  type Registry,
  type RememberedLogin,
  accountById,
  applyBinding,
  bindWorkspace,
  resolveAccount,
  workspaceAccount,
} from "../shared/registry.ts";
import { checkDefault, defaultOptions } from "./defaults.ts";

/** The part of the session-open request the hook reads. A `Pick` of the SDK type, so an
 *  upstream shape change fails the typecheck instead of quietly reading undefined. */
export type SessionRequest = Pick<
  PluginSessionOpenRequest,
  "agentId" | "workspaceId" | "provider" | "cwd" | "env"
> &
  // Optional so a caller that predates them (and every older test) reads as an existing chat
  // opened to work in.
  Partial<Pick<PluginSessionOpenRequest, "reason" | "purpose">>;

export interface HookDeps {
  readRegistry(): Promise<Registry>;
  /** Records the binding of a chat that opened on the provider's default account. */
  writeRegistry(value: Registry): Promise<void>;
  /** Whether a config directory exists. A session is pointed at a directory; a stale binding
   *  to a directory that is gone must not be injected. */
  directoryExists(path: string): Promise<boolean>;
  /** The provider's default config directory, reached with an empty credential variable
   *  (see `envFor`). */
  defaultDir(): string;
  /** The account an automatic pick chooses for a new chat of `provider` now (see
   *  shared/auto.ts), or null when there is none. Absent: an automatic default is treated as
   *  no default. */
  autoPick?(provider: string): Promise<Account | null>;
  /** Applies `change` to the registry as one step against other writers, and returns what was
   *  written. Absent: a plain read, then write. */
  update?(change: (registry: Registry) => Registry): Promise<Registry>;
  /** Whether a config directory is logged in; null when it could not be told. Absent: assumed
   *  logged in. A workspace account that is not is passed over, and a profile's directory that
   *  is not has its chat opened on another directory of the same login, or refused. */
  loggedIn?(home: string, fresh?: boolean): Promise<boolean | null>;
  /** The environment the daemon itself runs with, which a chat may inherit beyond `env`. Only
   *  read for variables that bring a login of their own. Absent: none. */
  inheritedEnv?(): Record<string, string | undefined>;
  /** Whether Auto's first pick in a workspace holds for the workspace's later chats (the
   *  "one account per task" setting). Absent: yes. */
  oneAccountPerWorkspace?(): Promise<boolean>;
  /** What a provider that is not one of ours runs on: a profile extending one (see
   *  `providerFamilies`), or null. Absent: such chats are left alone. */
  family?(provider: string): Promise<ProviderFamily | null>;
  /** The message a refused chat shows. */
  refusalText?(code: RefusalCode, values: { label?: string; dir?: string; command?: string }): string;
  log?(line: string): void;
}

/** Names the account a new Claude chat opens on, or `AUTO`, for whoever starts chats by script
 *  (`paseo run --env PASEO_CLAUDE_ACCOUNT=work`). Chats of other providers ignore it. */
export const ACCOUNT_VAR = "PASEO_CLAUDE_ACCOUNT";

/** The workspace-create request with the account its first chat's "Claude account" attachment
 *  asks for put into that chat's environment, where `sessionEnv` reads it; undefined to leave the
 *  request alone. This is how a chat started from the new-workspace screen, which has no
 *  workspace (and so no header button) yet, chooses its account. An environment that already
 *  names an account wins. */
export function withAskedAccount<
  Request extends {
    agent?: { env?: Record<string, string>; attachments?: readonly unknown[] };
    firstAgentContext?: { attachments?: unknown };
  },
>(request: Request): Request | undefined {
  const agent = request.agent;
  if (agent === undefined || (agent.env?.[ACCOUNT_VAR] ?? "") !== "") return undefined;
  const context = request.firstAgentContext?.attachments;
  const asked = askedAccount([...(agent.attachments ?? []), ...(Array.isArray(context) ? context : [])]);
  if (asked === null) return undefined;
  return { ...request, agent: { ...agent, env: { ...agent.env, [ACCOUNT_VAR]: asked } } };
}

/** Thrown to stop a new chat before Claude Code starts on a login that is not an account of the
 *  plugin. Paseo fails the chat's creation with this message, so the person sees what to choose
 *  instead. Never thrown for an existing chat. */
export class SessionRefused extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.name = "SessionRefused";
    this.code = code;
  }
}

/** Whether a directory is there. Only a path that is not there (or is not a directory) says no:
 *  a folder that cannot be read right now is not taken for gone, or its chats would be moved. */
export async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** The environment a session should open with, or undefined to leave it as Paseo built it.
 *  Runs on every session open regardless of `reason`: a switch is a reload, and it must open
 *  on whatever account is bound now.
 *
 *  A Claude chat runs on an account of the plugin: the one bound to it, else the account its
 *  environment asks for, its workspace's, or the provider's default (an automatic pick
 *  included), and it is bound to it, so the pill names it. That holds for an existing chat that
 *  was never bound too, and for one whose bound account's folder is gone. Only a new chat is
 *  refused (`SessionRefused`) when none of these can be used, rather than started on whatever
 *  login its project's config folder holds; an existing one then opens as Paseo built it, so it
 *  can at least be read. A read of a chat's history binds nothing.
 *
 *  A Codex chat keeps its conversation in its account's folder, so an existing one never moves:
 *  only a new Codex chat is placed. A profile may run on anything, whatever its env says, so
 *  its chat is refused only when its own directory is known to be logged out and nothing else
 *  can log it in (see `profileChatEnv`). Anything else that cannot apply is a no-op: a session
 *  on the wrong account is a nuisance, one that cannot start is worse. */
export async function sessionEnv(
  request: SessionRequest,
  deps: HookDeps,
): Promise<Record<string, string> | undefined> {
  const log = deps.log ?? ((line: string) => console.error(line));
  try {
    const resolved = isProviderId(request.provider)
      ? familyOf(request.provider, {})
      : ((await deps.family?.(request.provider)) ?? null);
    if (resolved === null) return undefined;
    const provider = resolved.family;
    const registry = await deps.readRegistry();
    const isNew = request.reason === "create";
    // One variable holds both the login and the conversation (Codex): moving an existing chat
    // would leave its conversation behind.
    const keepsHistory = isProviderId(provider) && PROVIDERS[provider].credVar === PROVIDERS[provider].configVar;
    const bound = resolveAccount(registry, { agentId: request.agentId });
    if (bound !== null) {
      const env = await accountEnv(bound, provider, request, deps);
      // A bound account whose folder is gone is passed over like no binding at all.
      if (env !== undefined || keepsHistory) return env;
    }
    if (keepsHistory && !isNew) return undefined;
    if (resolved.configDir !== null) {
      return isNew ? await profileChatEnv(registry, provider, { ...resolved, configDir: resolved.configDir }, request, deps) : undefined;
    }
    if (!isNew && request.purpose === "history") return undefined;
    if (bound !== null) log(`accounts: ${request.agentId} is bound to ${bound.id}, whose folder is gone; placing it again`);
    return await newChatEnv(registry, provider, request, deps);
  } catch (error) {
    if (error instanceof SessionRefused) {
      if (!isProviderId(request.provider) && error.code !== "profile-logged-out") {
        log(`accounts: leaving the profile chat ${request.agentId} alone (${error.code})`);
        return undefined;
      }
      log(`accounts: refused to start ${request.agentId} (${error.code})`);
      throw error;
    }
    // Say so once and let Paseo open the session its own way.
    log(`accounts: leaving the session alone: ${String(error)}`);
    return undefined;
  }
}

/** A new chat of a profile that pins its own config directory ("Claude (Work)" with
 *  `CLAUDE_CONFIG_DIR=~/.claude-work`). Choosing the profile chose its login, so the chat opens
 *  on the account registered for that directory and is bound to it, so the pill names it; an
 *  account its environment asks for still wins. With neither, the chat opens the profile's way.
 *
 *  A directory known to be logged out would fail the chat's first turn. Its chat opens instead on
 *  another registered directory logged in as the same person in the same organisation, bound to
 *  that account, with the profile's directory still holding its settings and transcript. With no
 *  such directory the chat is refused, unless something the plugin cannot see may log it in (a
 *  command of the profile's own, a key in the environment). Whenever a login could not be told,
 *  the chat opens as it would have without this check. */
async function profileChatEnv(
  registry: Registry,
  provider: string,
  profile: ProviderFamily & { configDir: string },
  request: SessionRequest,
  deps: HookDeps,
): Promise<Record<string, string> | undefined> {
  const asked = request.env[ACCOUNT_VAR]?.trim() ?? "";
  if (asked !== "") return await newChatEnv(registry, provider, request, deps);
  const log = deps.log ?? ((line: string) => console.error(line));
  const dir = canonical(profile.configDir);
  const own = registry.accounts.find((account) => account.provider === provider && canonical(account.home) === dir) ?? null;
  const ownEnv = async (): Promise<Record<string, string> | undefined> => {
    if (own === null) return undefined;
    const env = await accountEnv(own, provider, request, deps);
    if (env === undefined) return undefined;
    await bindNewChat(own, provider, request, deps, { mode: "plain", seen: registry.agents[request.agentId] });
    return env;
  };
  // The check reads the directory's own Keychain item. A profile that names another store, a path
  // that is not absolute, or a directory that is not there is not what the check would read; nor
  // is an unregistered default directory, whose chat reads the item its path hashes to rather than
  // the bare one the check reads (see `claudeEnv`).
  const credVar = isProviderId(provider) ? PROVIDERS[provider].credVar : "";
  const inherited = deps.inheritedEnv?.() ?? {};
  if (
    !dir.startsWith("/") ||
    Object.hasOwn(request.env, credVar) ||
    Object.hasOwn(inherited, credVar) ||
    (own === null && dir === canonical(deps.defaultDir())) ||
    !(await deps.directoryExists(dir))
  ) {
    return await ownEnv();
  }
  if ((await loggedInNow(dir, deps)) !== false) return await ownEnv();

  const login = loginOfDirectory(registry, provider, dir);
  const twin = login === null ? ({ state: "none" } as const) : await sameLoginElsewhere(registry, provider, dir, login, deps);
  if (twin.state === "unknown") {
    log(`accounts: ${request.agentId} of ${request.provider}: ${dir} is logged out, and whether another directory holds its login could not be told; opening it as it is`);
    return await ownEnv();
  }
  if (twin.state === "found") {
    const env = await accountEnv(twin.account, provider, request, deps);
    if (env !== undefined) {
      const landed = await bindNewChat(twin.account, provider, request, deps, { mode: "plain", seen: registry.agents[request.agentId] });
      log(`accounts: ${request.agentId} of ${request.provider} opens on ${landed.id}: ${dir} is logged out`);
      return landed.id === twin.account.id ? env : ((await accountEnv(landed, provider, request, deps)) ?? env);
    }
  }
  if (profile.ownCommand === true || bringsOwnLogin(request.env) || bringsOwnLogin(inherited)) {
    log(`accounts: ${request.agentId} of ${request.provider}: ${dir} is logged out, but the profile may log in its own way; opening it as it is`);
    return await ownEnv();
  }
  const values = { label: profile.label ?? request.provider, dir, command: loginCommand(dir, deps.defaultDir()) };
  throw new SessionRefused(
    "profile-logged-out",
    deps.refusalText?.("profile-logged-out", values) ?? `the login of ${dir} has ended (profile-logged-out)`,
  );
}

/** Whether a directory is logged in, a remembered "no" asked once more: one logged in a moment
 *  ago must not be refused. Null when it could not be told. */
async function loggedInNow(dir: string, deps: HookDeps): Promise<boolean | null> {
  const ask = async (fresh: boolean) => (deps.loggedIn === undefined ? true : await deps.loggedIn(dir, fresh).catch(() => null));
  const cached = await ask(false);
  return cached === false ? await ask(true) : cached;
}

/** The terminal command that logs `dir` in. The default directory's login is the Keychain item
 *  Claude Code reads with no `CLAUDE_CONFIG_DIR` set (see `envFor`), so it is named by none. */
export function loginCommand(dir: string, defaultDir: string): string {
  if (canonical(dir) === canonical(defaultDir)) return "claude auth login";
  const quoted = /^[\w./-]+$/.test(dir) ? dir : `'${dir.replaceAll("'", `'\\''`)}'`;
  return `CLAUDE_CONFIG_DIR=${quoted} claude auth login`;
}

/** Whether an environment carries a key, token or endpoint that a chat runs on instead of its
 *  directory's login. */
function bringsOwnLogin(env: Record<string, string | undefined>): boolean {
  return OWN_AUTH_VARS.some((name) => (env[name] ?? "") !== "");
}

/** Whose login a directory held, as the plugin remembered it from Anthropic's answer to the
 *  directory's own token: the account registered there, else an account that signed in again
 *  elsewhere and left it behind. Null when neither is known. Not the directory's `.claude.json`:
 *  Claude Code rewrites it to whatever login a chat in the directory last ran on. */
function loginOfDirectory(registry: Registry, provider: string, dir: string): RememberedLogin | null {
  const accounts = registry.accounts.filter((account) => account.provider === provider);
  const own = accounts.find((account) => canonical(account.home) === dir);
  if (own !== undefined) return own.login ?? null;
  const left = accounts.find((account) => (account.formerHomes ?? []).some((home) => canonical(home) === dir));
  return left?.login ?? null;
}

/** One person in one organisation. Unlike `sameLogin` in logins.ts, an organisation that is not
 *  known on either side matches nothing, and an id on one side only is not taken for the other's
 *  name: a chat is never moved onto a login that may be another organisation's allowance. */
function sameAccountLogin(a: RememberedLogin, b: RememberedLogin): boolean {
  if (a.email === "" || a.email.toLowerCase() !== b.email.toLowerCase()) return false;
  if (a.orgId || b.orgId) return Boolean(a.orgId) && a.orgId === b.orgId;
  return a.orgName !== "" && a.orgName === b.orgName;
}

/** A registered directory other than `dir` that is logged in now with the same login, in
 *  registry order. `unknown` when none is but one that may be could not be told. */
async function sameLoginElsewhere(
  registry: Registry,
  provider: string,
  dir: string,
  login: RememberedLogin,
  deps: HookDeps,
): Promise<{ state: "found"; account: Account } | { state: "unknown" } | { state: "none" }> {
  const candidates = registry.accounts.filter(
    (account) =>
      account.provider === provider &&
      canonical(account.home) !== dir &&
      account.login !== undefined &&
      sameAccountLogin(account.login, login),
  );
  const answers = await Promise.all(
    candidates.map(async (account) => {
      if (!(await deps.directoryExists(account.home))) return false;
      return await loggedInNow(account.home, deps);
    }),
  );
  const index = answers.indexOf(true);
  if (index >= 0) return { state: "found", account: candidates[index]! };
  return answers.includes(null) ? { state: "unknown" } : { state: "none" };
}

/** An unbound chat, in this order: the account its environment asks for, the workspace's
 *  account, the provider's default (an account, or an automatic pick). An account the
 *  environment or the default names but cannot be used, or no account at all, refuses a new
 *  Claude chat; an existing one is left as Paseo built it (its environment is the one it was
 *  created with, so an account it names may have been removed since). A workspace account that
 *  cannot be used is passed over. */
async function newChatEnv(
  registry: Registry,
  provider: string,
  workspaceRequest: SessionRequest,
  deps: HookDeps,
): Promise<Record<string, string> | undefined> {
  // With one account per workspace off, the chat is placed as if it had no workspace: nothing
  // is read from or written to the workspace accounts. Any left from when it was on are
  // dropped, so turning it on again starts clean.
  const perWorkspace = (await deps.oneAccountPerWorkspace?.()) ?? true;
  const request = perWorkspace ? workspaceRequest : { ...workspaceRequest, workspaceId: null };
  if (!perWorkspace && Object.keys(registry.workspaces ?? {}).length > 0) {
    const clear = (current: Registry): Registry => ({ ...current, workspaces: {}, autoPins: [] });
    if (deps.update !== undefined) await deps.update(clear);
    else await deps.writeRegistry(clear(await deps.readRegistry()));
  }
  const isNew = request.reason === "create";
  const refuse = (code: RefusalCode, values: { label?: string; dir?: string }) =>
    new SessionRefused(code, deps.refusalText?.(code, values) ?? `no account for this chat (${code})`);
  const log = deps.log ?? ((line: string) => console.error(line));
  /** What the hook saw bound when it started: a binding written meanwhile (a switch) wins. */
  const seen = registry.agents[request.agentId];
  const bind = (account: Account, mode: BindMode, stale: string | null = null) =>
    bindNewChat(account, provider, request, deps, { mode, stale, seen });
  /** Binds the chat and answers the environment of the account it landed on. */
  const place = async (account: Account, env: Record<string, string>, mode: BindMode) => {
    const landed = await bind(account, mode);
    return landed.id === account.id ? env : ((await accountEnv(landed, provider, request, deps)) ?? env);
  };

  let asked = provider === "claude" ? (request.env[ACCOUNT_VAR]?.trim() ?? "") : "";
  if (asked !== "" && asked !== AUTO) {
    const account = accountById(registry, asked);
    const env = account === null || account.provider !== provider ? undefined : await accountEnv(account, provider, request, deps);
    if (account !== null && env !== undefined) return await place(account, env, "explicit");
    if (isNew) {
      if (account === null || account.provider !== provider) throw refuse("asked-unknown", { label: asked });
      throw refuse("asked-missing-directory", { label: account.label });
    }
    log(`accounts: ${request.agentId} was started with ${ACCOUNT_VAR}=${asked}, which can no longer be used; placing it as if it had none`);
    asked = "";
  }

  // `AUTO` asks for no account in particular, so a workspace that has one keeps it.
  // A workspace account that cannot open the chat; an automatic pick replaces it.
  let stale: string | null = null;
  if (request.workspaceId !== null) {
    const shared = workspaceAccount(registry, request.workspaceId, provider);
    if (shared !== null) stale = shared.id;
    const env = shared === null ? undefined : await usableEnv(shared, provider, request, deps);
    if (shared !== null && env !== undefined) return await place(shared, env, "plain");
  }

  const checked = asked === AUTO ? ({ state: "auto" } as const) : await checkDefault(registry, provider, { directoryExists: deps.directoryExists });
  if (checked.state === "broken") {
    if (isNew) throw refuse(checked.problem, { label: checked.label });
    return undefined;
  }
  if (checked.state === "ok") {
    const env = { ...request.env, ...envFor(checked.account, deps.defaultDir()) };
    return await place(checked.account, env, "plain");
  }
  if (checked.state === "auto") {
    const picked = (await deps.autoPick?.(provider)) ?? null;
    const env = picked === null ? undefined : await accountEnv(picked, provider, request, deps);
    if (picked !== null && env !== undefined) {
      const landed = await bind(picked, "auto", stale);
      const landedEnv = landed.id === picked.id ? env : await accountEnv(landed, provider, request, deps);
      if (landedEnv !== undefined) {
        log(`accounts: ${request.agentId} opens on ${landed.id} (automatic)`);
        return landedEnv;
      }
      // The workspace was pinned meanwhile to an account that cannot open the chat: keep the pick.
      await bind(picked, "plain");
      log(`accounts: ${request.agentId} opens on ${picked.id} (automatic)`);
      return env;
    }
  }

  // No account chosen anywhere: a new Claude chat is refused and asked to choose one rather than
  // run on whatever login its project's config folder holds. An existing one, or a profile's,
  // opens its own way.
  if (!isNew || provider !== "claude" || !isProviderId(request.provider)) return undefined;
  if (checked.state === "auto") throw refuse("auto-none", {});
  throw refuse(defaultOptions(registry, provider).length > 0 ? "not-set" : "no-accounts", {});
}

/**
 * Binds a new chat to the account it opens on, so the pill names it, and returns that account.
 * One step against other writers, so chats starting together cannot drop each other's binding.
 *
 * `explicit` and `auto` also give the account to the chat's workspace when it has none yet, so
 * the task's next chats follow this one. An `auto` pick yields to an account another chat of the
 * workspace pinned while this one was picking: chats started together stay on one account.
 * `stale` names a workspace account that could not open the chat; it is replaced, not adopted.
 */
type BindMode = "plain" | "explicit" | "auto";

async function bindNewChat(
  account: Account,
  provider: string,
  request: SessionRequest,
  deps: HookDeps,
  options: {
    mode: BindMode;
    /** A workspace account already found unusable: treated as no account, and replaced. */
    stale?: string | null;
    /** The chat's binding when the hook read the registry. Absent: not guarded. */
    seen?: string | undefined;
  },
): Promise<Account> {
  const { mode, stale = null } = options;
  const workspaceId = request.workspaceId;
  let landed = account;
  const change = (registry: Registry): Registry => {
    // Somebody bound the chat while the hook was placing it (a switch from its pill): theirs wins,
    // and the session opens on it.
    if ("seen" in options && registry.agents[request.agentId] !== options.seen) {
      const theirs = accountById(registry, registry.agents[request.agentId] ?? "");
      if (theirs !== null) landed = theirs;
      return registry;
    }
    const found = workspaceId === null ? null : workspaceAccount(registry, workspaceId, provider);
    const pinned = found !== null && found.id === stale ? null : found;
    landed = mode === "auto" && pinned !== null ? pinned : account;
    let next = applyBinding(registry, { agentId: request.agentId, account: landed.id });
    if (mode !== "plain" && workspaceId !== null && pinned === null) {
      next = bindWorkspace(next, { workspaceId, provider, account: landed.id, auto: mode === "auto" });
    }
    return next;
  };
  if (deps.update !== undefined) await deps.update(change);
  else await deps.writeRegistry(change(await deps.readRegistry()));
  return landed;
}

/** `accountEnv`, and passed over as well when the account is known to be logged out. */
async function usableEnv(
  account: Account,
  provider: string,
  request: SessionRequest,
  deps: HookDeps,
): Promise<Record<string, string> | undefined> {
  const env = await accountEnv(account, provider, request, deps);
  if (env === undefined) return undefined;
  return (await deps.loggedIn?.(account.home)) === false ? undefined : env;
}

/** What `account` contributes to a session of `provider`, or undefined when it cannot. The
 *  session is pointed at the account's directory, whose own login it then runs on. */
async function accountEnv(
  account: Account,
  provider: string,
  request: SessionRequest,
  deps: HookDeps,
): Promise<Record<string, string> | undefined> {
  if (account.provider !== provider) return undefined;
  if (!PROVIDERS[account.provider].supported) return undefined;
  // A stale binding to a directory that is gone: leave the session as Paseo built it rather
  // than point it at nothing.
  if (!(await deps.directoryExists(account.home))) return undefined;
  return { ...request.env, ...envFor(account, deps.defaultDir()) };
}
