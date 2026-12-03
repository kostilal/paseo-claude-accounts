import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const bar = z.object({ utilization: z.number(), resetsAt: z.string() });

/** `unauthorised`: the Keychain has not been read for this account yet; the row shows a
 *  button instead of a meter. `unsupported`: the provider has no usage endpoint (Codex
 *  reports limits only in live response headers). `none`: the endpoint answered with no
 *  usage windows. */
export const usageState = z.enum(["unauthorised", "ok", "expired", "none", "error", "unsupported"]);

export const accountView = z.object({
  /** Unique row id. For a registered row, `switchTo` (or the lowest member of `accountIds`
   *  when the login cannot be switched to). Actions on the login itself address `switchTo`. */
  id: z.string(),
  /** The registry's label for the directory `id` points at. Rows are titled by their
   *  login (`loginName`); this is the fallback when the login is unknown. */
  name: z.string(),
  /** The config directory: one of possibly several holding this login (see `accountIds`). */
  home: z.string().default(""),
  provider: z.string().default("claude"),
  /** False for a discovered directory not yet added. Its `id` is an absolute path, which
   *  cannot collide with a registry id (a slug never starts with a slash). */
  registered: z.boolean().default(true),
  /** The login key from shared/identity.ts. */
  key: z.string().default(""),
  loggedIn: z.boolean(),
  /** The parts a row is titled by, joined with `loginName`. */
  email: z.string().default(""),
  orgName: z.string().default(""),
  subscriptionType: z.string().default(""),
  /** Every registry account whose directory holds this login, sorted. */
  accountIds: z.array(z.string()).default([]),
  /** The account id a press switches to, chosen deterministically by the server. Empty exactly
   *  when `loggedIn` is false. */
  switchTo: z.string().default(""),
  /** Whether new chats of this provider open on this login ("Move all chats here" chose it). */
  isDefault: z.boolean().default(false),
  /** Under Auto: whether this is the login Auto would pick for a new chat now. */
  autoNow: z.boolean().default(false),
  usage: usageState.default("unauthorised"),
  fiveHour: bar.nullable().default(null),
  sevenDay: bar.nullable().default(null),
  /** A code the client translates (the daemon does not know the locale). Empty when
   *  `usageError` carries raw text instead. */
  usageErrorCode: z.enum(["", "unknown-account"]).default(""),
  usageError: z.string().default(""),
  /** When the shown numbers were measured, ms since the epoch; null when nothing was. */
  usageAt: z.number().nullable().default(null),
  /** While the usage endpoint rate-limits, when it may be asked again; null otherwise. */
  heldUntil: z.number().nullable().default(null),
  /** The organisation's `rate_limit_tier` from the login's profile, such as
   *  `default_claude_max_20x`; "" when it is not known. */
  rateLimitTier: z.string().default(""),
  /** When the login ends, ms since the epoch: Claude Code cannot renew it past this, so it
   *  takes a new sign-in. Null when it is not known. */
  loginEndsAt: z.number().nullable().default(null),
  /** For a row that is not logged in: the login its account remembers, so the row is still
   *  named after it. Null when there is none, and for a logged-in row. */
  lastLogin: z.object({ email: z.string(), orgName: z.string() }).nullable().default(null),
});

/** A directory the user removed from the list, shown under "Show hidden" so it can be
 *  brought back. Named by its login when discovery still finds it, else by its folder. */
export const hiddenView = z.object({
  home: z.string(),
  name: z.string(),
  loggedIn: z.boolean().default(false),
  email: z.string().default(""),
  orgName: z.string().default(""),
});

export const overview = z.object({
  accounts: z.array(accountView),
  /** Every home in the registry's `hidden`, in the order it was hidden. */
  hidden: z.array(hiddenView).default([]),
  /** `claude-not-found`: no `claude` command, so no directory could be identified. */
  error: z.enum(["", "claude-not-found"]).default(""),
  /** A variable such as `ANTHROPIC_API_KEY` that makes Claude Code ignore the account
   *  token, so switching has no effect; "" when there is none. */
  overridingVar: z.string().default(""),
});

export type Bar = z.output<typeof bar>;
export type UsageState = z.output<typeof usageState>;
export type AccountView = z.output<typeof accountView>;
export type HiddenView = z.output<typeof hiddenView>;
export type Overview = z.output<typeof overview>;

export const listAccounts = defineRpc({
  name: "accounts.list",
  input: z.object({
    refresh: z.boolean().default(false),
    /** The Reload button: `refresh`, plus usage re-measured instead of read from cache. */
    force: z.boolean().default(false),
  }),
  output: overview,
});

export const fetchUsage = defineRpc({
  name: "accounts.usage",
  input: z.object({ account: z.string() }),
  output: accountView,
});

/** The last overview the Accounts screen was given, kept by the daemon so the screen can open
 *  on it at once. `overview` is null when there is none yet. */
export const snapshotRpc = defineRpc({
  name: "accounts.snapshot",
  input: z.object({}),
  output: z.object({ overview: overview.nullable(), savedAt: z.number().nullable() }),
});

/** Measures one account now, for the Refresh button in the pill's popover. Respects the
 *  floor between readings and a 429's wait, so a repeated press cannot reach the rate-limited
 *  endpoint: `recent` and `held` answer with the numbers there are. */
export const refreshAccountRpc = defineRpc({
  name: "accounts.refresh-one",
  input: z.object({ account: z.string() }),
  output: z.object({
    outcome: z.enum(["updated", "recent", "held", "failed"]),
    usage: usageState,
    fiveHour: bar.nullable(),
    sevenDay: bar.nullable(),
    measuredAt: z.number().nullable(),
    heldUntil: z.number().nullable(),
    error: z.string().default(""),
    code: z.enum(["", "unknown-account"]).default(""),
  }),
});

export type RefreshAccountAnswer = z.output<typeof refreshAccountRpc.output>;

export const loginAccount = defineRpc({
  name: "accounts.login",
  input: z.object({ account: z.string() }),
  output: z.object({
    terminal: z.string(),
    /** A case the client can translate. Empty when `error` carries raw text instead. */
    code: z.enum(["", "no-workspace", "unknown-account"]).default(""),
    /** Free text for unanticipated failures. */
    error: z.string().default(""),
  }),
});

/** The sign-in link a login terminal shows, so it can be opened on another device (a phone)
 *  whose browser cannot reach the Mac's own sign-in page. "" until the terminal shows one. */
export const loginLinkRpc = defineRpc({
  name: "accounts.login-link",
  input: z.object({ terminal: z.string() }),
  /** `known: false` once the terminal is not a sign-in this plugin runs: asking again is pointless. */
  output: z.object({ url: z.string(), known: z.boolean().default(true) }),
});

/** Types the code the sign-in page showed into the login terminal. Only terminals this plugin
 *  opened for a sign-in take it. */
export const loginCodeRpc = defineRpc({
  name: "accounts.login-code",
  input: z.object({ terminal: z.string(), code: z.string() }),
  output: z.object({ code: z.enum(["", "unknown-terminal", "bad-code"]).default("") }),
});

/** Registers an account. With `login: true` it also creates the directory if needed and
 *  opens a login terminal; with `login: false` it registers an already logged-in directory. */
export const connectAccount = defineRpc({
  name: "accounts.connect",
  input: z.object({
    provider: z.string(),
    /** An absolute path, or "" to let the daemon create a fresh directory in the home
     *  folder. It need not exist yet; the login fills it. */
    home: z.string().default(""),
    /** Empty to name it after its directory. */
    label: z.string().default(""),
    login: z.boolean().default(true),
  }),
  output: z.object({
    /** The registered account's id, empty when `code` is set. */
    account: z.string().default(""),
    terminal: z.string().default(""),
    code: z
      .enum(["", "not-absolute", "unsupported-provider", "already-registered", "no-workspace"])
      .default(""),
    error: z.string().default(""),
  }),
});

/** Takes accounts off the list. Non-destructive: no directory is deleted, no Keychain item
 *  touched, nobody logged out. Bound chats are unbound and the directories are hidden so
 *  discovery does not offer them straight back. `accounts` may mix registry ids and absolute
 *  paths (a row can span several directories). All or nothing. */
export const removeAccount = defineRpc({
  name: "accounts.remove",
  input: z.object({ accounts: z.array(z.string()).min(1) }),
  output: z.object({
    /** Registry ids deleted, sorted. Empty on a code. */
    removed: z.array(z.string()).default([]),
    /** Homes of the forgotten accounts newly marked hidden, sorted. */
    hidden: z.array(z.string()).default([]),
    /** `unknown-account`: a target named nothing; nothing was written.
     *  `registry-unreadable`: the state file exists but cannot be read, so writing would
     *  replace it with an almost empty one. */
    code: z.enum(["", "unknown-account", "registry-unreadable"]).default(""),
    error: z.string().default(""),
  }),
});

