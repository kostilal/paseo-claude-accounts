import { canonical } from "../shared/path.ts";
import type { Identity } from "../shared/parse.ts";
import { PROVIDERS } from "../shared/providers.ts";
import { accountById, type Registry, resolveAccount } from "../shared/registry.ts";
import type { PillState } from "../shared/switch.ts";
import { isClaudeNotFound } from "./discover.ts";
import { chooseUsageHome, groupByLogin, type LoginCandidate } from "./groupLogins.ts";
import { usageForLogin, usageOrder } from "./groupUsage.ts";
import { type ProfileIdentity, ownLogin } from "./profile.ts";
import type { UsageInfo } from "./limits.ts";
import type { UsageResult } from "./usage.ts";

export interface PillInput {
  agentId: string;
  cwd: string;
  manual: boolean;
}

export interface PillDeps {
  readRegistry(): Promise<Registry>;
  /** Who a directory is logged in as; grouping needs the email and org, not just a flag. */
  identify(home: string): Promise<Identity>;
  /** This project's own `.claude-data` directory, or null. Preferred when a login is held
   *  in several directories; see chooseCandidate. */
  projectHome(): Promise<string | null>;
  /** Whether a directory's Keychain read has been authorised. Synchronous, so choosing
   *  which member to read never waits. */
  authorised(home: string): boolean;
  /** The allowance for one account's directory, or a blank result when it is not known. */
  usageFor(home: string, manual: boolean): Promise<UsageResult>;
  /** When a directory's reading was measured, for the row's age. */
  info?(home: string): UsageInfo | null;
  /** Who a Claude directory's own login belongs to, asked of Anthropic; see server/profile.ts.
   *  Absent, or null: the identity `identify` reported stands. */
  profile?(home: string): Promise<ProfileIdentity | null>;
  /** The directory whose login the chat's running process uses, or null when none runs. Absent:
   *  the binding stands. */
  running?(): Promise<string | null>;
  /** Whether a subagent holds the chat between turns (see `PillState.held`). Absent: it does not. */
  held?(): Promise<boolean>;
}

/** A logged-out login's usage: nothing to read. */
const noUsage: UsageResult = { state: "unauthorised", fiveHour: null, sevenDay: null, error: "" };

/** A provider with no usage meter. Distinct from `noUsage` so the row does not offer an
 *  authorise button that can never work. */
const unmeterable: UsageResult = { state: "unsupported", fiveHour: null, sevenDay: null, error: "" };

/** Used when the `claude` binary is missing; the pill reports that once for the list. */
const unidentified: Identity = { loggedIn: false, email: "", orgName: "", subscriptionType: "" };

/** The higher of the two utilizations (0–100), since the fuller window decides whether to
 *  switch. Null when neither is known, rather than a misleading 0%. */
function tightestOf(usage: UsageResult): number | null {
  const values = [usage.fiveHour?.utilization, usage.sevenDay?.utilization].filter(
    (value): value is number => typeof value === "number",
  );
  return values.length === 0 ? null : Math.max(...values);
}

/** Everything one agent's pill draws: which login it is on and what each login has left.
 *  Logged-out logins are listed too (disabled, with the reason), so none seems to vanish. */
export async function pillStateFor(input: PillInput, deps: PillDeps): Promise<PillState> {
  const registry = await deps.readRegistry();
  const bound = resolveAccount(registry, { agentId: input.agentId });

  // This project's own registered directory, if any. It is the fallback for "which account
  // is this chat on" when nothing is bound, and a preference for where a press lands; it
  // never overrides a binding.
  const projectHome = await deps.projectHome();
  const projectAccountId =
    projectHome === null
      ? null
      : (registry.accounts.find((account) => account.home === projectHome)?.id ?? null);
  // A running process is what the chat is on now: a binding only takes effect when its session
  // next opens, so the two differ until then, and the pill names the one doing the work.
  const runningDir = input.agentId === "" || deps.running === undefined ? null : await deps.running().catch(() => null);
  const runningOn =
    runningDir === null
      ? null
      : (registry.accounts.find(
          (account) => canonical(account.home) === canonical(runningDir) || (account.formerHomes ?? []).some((dir) => canonical(dir) === canonical(runningDir)),
        ) ?? null);
  const current = runningOn ?? bound ?? (projectAccountId === null ? null : accountById(registry, projectAccountId));

  // A missing `claude` binary affects every directory, so it is reported once for the list
  // rather than as a column of "Not logged in". Other failures reject the call.
  let claudeMissing = false;
  const candidates: LoginCandidate[] = await Promise.all(
    registry.accounts.map(async (account) => {
      const discovered = await deps.identify(account.home).catch((error: unknown) => {
        if (!isClaudeNotFound(error)) throw error;
        claudeMissing = true;
        return unidentified;
      });
      return { accountId: account.id, home: account.home, identity: await ownLogin(account, discovered, deps.profile) };
    }),
  );

  const groups = groupByLogin(candidates, {
    boundAccountId: bound?.id ?? null,
    resolvedAccountId: current?.id ?? null,
    projectAccountId,
  });

  const accounts = await Promise.all(
    groups.map(async (group) => {
      const homeOf = (id: string) => accountById(registry, id)?.home ?? null;
      const preferred = chooseUsageHome(group, homeOf, deps.authorised);
      // The account a press lands on (the lowest member when the login cannot be switched
      // to). Its provider decides whether there is a meter at all.
      const landsOn = group.switchTo !== "" ? group.switchTo : group.accountIds[0]!;
      const landsOnAccount = accountById(registry, landsOn);
      const mechanism = PROVIDERS[landsOnAccount?.provider ?? "claude"];
      // The directory that answered, whose reading the row's age is.
      const answered = new Map<UsageResult, string>();
      const usage = !(mechanism?.meterable ?? true)
        ? unmeterable
        : !group.loggedIn
          ? noUsage
          : await usageForLogin(usageOrder(group, homeOf, preferred), async (home) => {
              const reading = await deps.usageFor(home, input.manual);
              answered.set(reading, home);
              return reading;
            });
      const from = answered.get(usage);
      const info = from === undefined ? null : (deps.info?.(from) ?? null);
      return {
        label: landsOnAccount?.label ?? landsOn,
        provider: landsOnAccount?.provider ?? "claude",
        home: landsOnAccount?.home ?? "",
        key: group.key,
        email: group.email,
        orgName: group.orgName,
        plan: group.plan,
        tier: group.rateLimitTier,
        accountIds: group.accountIds,
        switchTo: group.switchTo,
        loggedIn: group.loggedIn,
        // Any member counts, not only switchTo: it is the same subscription.
        current: current !== null && group.accountIds.includes(current.id),
        usage: usage.state,
        fiveHour: usage.fiveHour,
        sevenDay: usage.sevenDay,
        usageAt: info?.measuredAt ?? null,
        heldUntil: info?.heldUntil ?? null,
      };
    }),
  );

  const currentRow = accounts.find((row) => row.current) ?? null;
  return {
    currentId: current?.id ?? "",
    pendingId: runningOn !== null && bound !== null && bound.id !== runningOn.id ? bound.id : "",
    // A failed look holds nothing: the server still waits for the subagent before restarting.
    held: input.agentId === "" || deps.held === undefined ? false : await deps.held().catch(() => false),
    error: claudeMissing ? ("claude-not-found" as const) : ("" as const),
    overridingVar: "",
    tightest:
      currentRow === null
        ? null
        : tightestOf({
            state: currentRow.usage,
            fiveHour: currentRow.fiveHour,
            sevenDay: currentRow.sevenDay,
            error: "",
          }),
    accounts,
  };
}
