import type { Identity } from "../shared/parse.ts";
import { PROVIDERS, isProviderId } from "../shared/providers.ts";
import type { Account, Registry } from "../shared/registry.ts";
import { bounded } from "./bounded.ts";
import type { ChatRow, ChatState, ChatsAnswer, ChatsInput } from "./capabilities.ts";
import { type ChatFacts, type ChatLookup, type ResolveDeps, chatFactsOf, resolveChatAccount } from "./chatAccount.ts";
import { type LimitsView, humanDuration, viewLimits } from "./limits.ts";

/** Paseo's statuses behind each state a caller asks for. */
const STATUSES: Record<ChatState, string[]> = {
  working: ["running", "initializing"],
  idle: ["idle"],
  closed: ["closed"],
  error: ["error"],
};

/** The window a caller gets when they ask for more than the working chats and name none. */
export const DEFAULT_WINDOW_HOURS = 24;

/** How long the logins and usage of the listed accounts may take before the rows go out without
 *  them. A plugin call is abandoned by its caller at 30 s. */
export const CHATS_BUDGET_MS = 12_000;

/** Chats asked of Paseo per page. */
const PAGE = 100;

const HOUR_MS = 60 * 60 * 1000;

/** One page of Paseo's chats, newest activity first, with the cursor of the next or null. */
export interface ChatsPage {
  entries: ChatLookup[];
  nextCursor: string | null;
}

export interface ChatsDeps extends ResolveDeps {
  /** Paseo's chats in these statuses, not archived, newest `updatedAt` first. */
  list(statuses: string[], cursor: string | null, limit: number): Promise<ChatsPage>;
  /** The provider a profile extends; see `chatFactsOf`. */
  family(provider: string): Promise<{ family: string; configDir: string | null } | null>;
  identity(account: Account): Promise<Identity | null>;
  /** The account's usage from the cache, measured only when it is due. */
  limits(account: Account): Promise<LimitsView>;
  now?(): number;
  budgetMs?: number;
}

function stateOf(status: string): ChatState {
  if (status === "running" || status === "initializing") return "working";
  if (status === "closed" || status === "error") return status;
  return "idle";
}

/** The window as the earliest activity time let through, in ms, or the reason it is unusable. */
function cutoffOf(input: ChatsInput, now: number): { cutoff: number | null; words: string } | { error: string } {
  if (input.activeWithinHours !== undefined && input.activeSince !== undefined) {
    return { error: "give activeWithinHours or activeSince, not both" };
  }
  if (input.activeSince !== undefined) {
    const since = Date.parse(input.activeSince);
    if (Number.isNaN(since)) return { error: `activeSince is not a date: ${input.activeSince}` };
    return { cutoff: since, words: `active since ${new Date(since).toISOString()}` };
  }
  const onlyWorking = input.states.every((state) => state === "working");
  const hours = input.activeWithinHours ?? (onlyWorking ? null : DEFAULT_WINDOW_HOURS);
  if (hours === null) return { cutoff: null, words: "" };
  return { cutoff: now - hours * HOUR_MS, words: `active in the last ${humanDuration(hours * 3600)}` };
}

function appliedText(input: ChatsInput, window: string): string {
  const states = [...new Set(input.states)].join(", ");
  return [`${states} chats`, window, `newest ${input.limit}`].filter(Boolean).join(", ");
}

const empty = (applied: string, error: string): ChatsAnswer => ({ chats: [], total: 0, more: 0, applied, error });

/** Whether this plugin can tell the account of a chat of this provider at all. */
const managed = (chat: ChatFacts) => isProviderId(chat.provider) && PROVIDERS[chat.provider].supported;

/**
 * The accounts of the chats a filter lets through, newest activity first. Paseo filters by status
 * and sorts by activity itself, so the reading stops at the first chat older than the window. Only
 * the newest `limit` are resolved: one process listing serves them all, and each account's login
 * and usage are read once, in parallel, within the time budget.
 */
export async function readChatsAccounts(input: ChatsInput, deps: ChatsDeps): Promise<ChatsAnswer> {
  const now = (deps.now ?? Date.now)();
  const window = cutoffOf(input, now);
  if ("error" in window) return empty(appliedText(input, ""), window.error);
  const applied = appliedText(input, window.words);

  const statuses = [...new Set(input.states.flatMap((state) => STATUSES[state]))];
  const matched: ChatFacts[] = [];
  let cursor: string | null = null;
  reading: do {
    const page: ChatsPage = await deps.list(statuses, cursor, PAGE);
    for (const entry of page.entries) {
      const active = Date.parse(entry.agent.updatedAt ?? "");
      if (window.cutoff !== null) {
        // Newest first: the first chat older than the window ends the reading.
        if (active < window.cutoff) break reading;
        if (Number.isNaN(active)) continue;
      }
      const chat = await chatFactsOf(entry, entry.agent.id, deps.family);
      if (chat !== null && !chat.archived && managed(chat)) matched.push(chat);
    }
    // A cursor that does not move would read the same page forever.
    cursor = page.nextCursor === cursor ? null : page.nextCursor;
  } while (cursor !== null);

  const picked = matched.slice(0, input.limit);
  // One registry for every chat of the call, so the rows agree with each other.
  let registry: Promise<Registry> | null = null;
  const once: ResolveDeps = { ...deps, readRegistry: () => (registry ??= deps.readRegistry()) };
  const resolved = await Promise.all(picked.map((chat) => resolveChatAccount(chat, once)));

  const deadline = now + (deps.budgetMs ?? CHATS_BUDGET_MS);
  const accounts = new Map<string, Promise<{ who: Identity | null; limits: LimitsView }>>();
  const readAccount = (account: Account) => {
    const known = accounts.get(account.id);
    if (known !== undefined) return known;
    const left = () => Math.max(0, deadline - (deps.now ?? Date.now)());
    const meterable = PROVIDERS[account.provider].meterable;
    const reading = Promise.all([
      bounded(deps.identity(account), left(), null),
      meterable ? bounded(deps.limits(account), left(), viewLimits(null, null)) : Promise.resolve({ ...viewLimits(null, null), usage: "unsupported" as const }),
    ]).then(([who, limits]) => ({
      who,
      limits:
        meterable && who !== null && !who.loggedIn
          ? { ...viewLimits(null, null), usage: "unauthorised" as const, usageError: "nobody is logged in to this account's directory" }
          : limits,
    }));
    accounts.set(account.id, reading);
    return reading;
  };

  const chats = await Promise.all(
    picked.map(async (chat, index): Promise<ChatRow> => {
      const { account, basis, note } = resolved[index]!;
      const read = account === null ? null : await readAccount(account);
      const active = Date.parse(chat.lastActivityAt ?? "");
      const limits = read?.limits ?? viewLimits(null, null);
      return {
        agentId: chat.id,
        title: chat.title,
        project: chat.project,
        state: stateOf(chat.status),
        provider: chat.provider,
        lastActivityAt: chat.lastActivityAt ?? "",
        lastActivityAgo: Number.isNaN(active) ? "" : `${humanDuration((now - active) / 1000)} ago`,
        account: account?.id ?? "",
        accountName: account?.label ?? "",
        email: read?.who?.email ?? "",
        orgName: read?.who?.orgName ?? "",
        subscriptionType: read?.who?.subscriptionType ?? "",
        basis,
        note,
        usage: limits.usage,
        fiveHourLeft: limits.fiveHour?.left ?? null,
        fiveHourResetsIn: limits.fiveHour?.resetsIn ?? "",
        sevenDayLeft: limits.sevenDay?.left ?? null,
        sevenDayResetsIn: limits.sevenDay?.resetsIn ?? "",
        usageAgeSeconds: limits.usageAgeSeconds,
        usageStale: limits.usageStale,
      };
    }),
  );

  return { chats, total: matched.length, more: matched.length - chats.length, applied, error: "" };
}
