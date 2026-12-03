import type { PaseoApi } from "./paseo.ts";
import { type Registry, applyBinding, unpinWorkspaces } from "../shared/registry.ts";
import { canonical } from "../shared/path.ts";
import { PROVIDERS } from "../shared/providers.ts";
import type { SwitchCode } from "../shared/switch.ts";
import type { ReloadCode } from "./reload.ts";
import { type SwitchDeps, switchTarget } from "./switchAccount.ts";
import { unsavedSession } from "./transcript.ts";

/** One chat as the switch-all needs it. */
export interface Chat {
  id: string;
  provider: string;
  status: string;
  /** The provider session Paseo has recorded, or null before the chat ever started. */
  sessionId?: string | null;
  /** When the chat was created; a chat this young may still be in its first turn. */
  createdAt?: string | null;
}

export interface SwitchAllDeps extends Pick<SwitchDeps, "readRegistry" | "exists" | "identify"> {
  /** A read-modify-write through the queue every registry writer shares. */
  update(change: (registry: Registry) => Registry): Promise<Registry>;
  /** Every chat that is not archived, in every workspace. */
  chats(): Promise<Chat[]>;
  /** The directory whose login the chat's open session uses: its process's, else the one the
   *  hook gave it when it opened. "" when that cannot be told: the chat is restarted to be sure. */
  running(chat: Chat): Promise<string>;
  /** Whether the chat is in the middle of a turn now, asked again right before its restart. */
  busyNow?(agentId: string): Promise<boolean>;
  /** Whether a subagent still runs in the chat's process. Background subagents outlive the turn
   *  that started them and die with a restart, so such a chat waits like a busy one. */
  subagentsWorking?(chat: Chat): Promise<boolean>;
  reload(agentId: string): Promise<{ code: ReloadCode; error: string }>;
  /** A busy chat to restart once its turn ends, with the binding to put back if that fails. */
  defer(agentId: string, account: string, previous: string | null): void;
  /** Whether a session's transcript is on disk (see server/transcript.ts). Absent: assumed so. */
  hasTranscript?(sessionId: string): Promise<boolean>;
}

export interface SwitchAllResult {
  code: SwitchCode;
  /** Chats now bound to the account. */
  moved: number;
  /** Running chats restarted on it now. */
  restarted: number;
  /** Running chats whose restart failed. Their bindings were put back. */
  failed: number;
  /** Running chats whose first turn is not saved yet: a restart would break them, so they take
   *  the account when their session next opens. */
  skipped: number;
  /** Chats in the middle of a turn: restarted on the account as soon as the turn ends. */
  deferred: number;
  /** The first failed restart's message, or "". */
  error: string;
}

/** A chat in one of these states is working; a restart would cut its turn off. */
const BUSY = new Set(["running", "initializing"]);

/** What `paseo agent reload` says about a chat the daemon lists but has not loaded: it is
 *  not running, so like a closed chat it takes the account when it next opens. */
const NOT_LOADED = /Agent not found/;

/** Restarts run this many at a time: one by one would outlast the RPC with a few dozen
 *  open chats, all at once would start every Claude Code process together. */
const RELOAD_CONCURRENCY = 6;

/** Every chat that is not archived, page by page. */
export async function listChats(paseo: PaseoApi): Promise<Chat[]> {
  const chats: Chat[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 100, cursor } });
    for (const { agent } of page.entries) {
      if (agent.archivedAt) continue;
      chats.push({ id: agent.id, provider: agent.provider, status: agent.status, sessionId: agent.persistence?.sessionId ?? null, createdAt: agent.createdAt ?? null });
    }
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor !== undefined);
  return chats;
}

/**
 * Moves every chat of the account's provider onto it, in every workspace. Refuses before
 * writing, then writes every binding at once. A chat only changes login when its session opens,
 * so the chats whose running process uses another login are restarted now (Paseo keeps a chat's
 * activity time on that restart), the busy ones, and ones with a subagent still running, once
 * that work is done, and a closed one takes the account when it next opens. A chat already
 * running on the account is left alone. A restart that fails puts the chat's previous binding
 * back. The account also becomes the provider's default, and every workspace's account for the
 * provider is cleared. For Codex only that last part: its chats cannot move without their
 * conversation.
 */
export async function switchAll(accountId: string, deps: SwitchAllDeps): Promise<SwitchAllResult> {
  const none = { moved: 0, restarted: 0, failed: 0, skipped: 0, deferred: 0, error: "" };
  const registry = await deps.readRegistry();
  const checked = await switchTarget(registry, accountId, deps);
  if ("code" in checked) return { code: checked.code, ...none };
  const { target } = checked;
  const ownDirs = new Set([target.home, ...(target.formerHomes ?? [])].map(canonical));

  // A Codex chat keeps its conversation in its account's folder: moving it would leave the
  // conversation behind. The account only becomes the default, for new chats.
  if (PROVIDERS[target.provider].credVar === PROVIDERS[target.provider].configVar) {
    await deps.update((current) =>
      unpinWorkspaces({ ...current, defaults: { ...current.defaults, [target.provider]: target.id } }, target.provider),
    );
    return { code: "", ...none };
  }

  const chats = (await deps.chats()).filter((chat) => chat.provider === target.provider);
  let previous: Registry = registry;
  await deps.update((current) => {
    previous = current;
    let bound: Registry = unpinWorkspaces(
      { ...current, defaults: { ...current.defaults, [target.provider]: target.id } },
      target.provider,
    );
    for (const chat of chats) bound = applyBinding(bound, { agentId: chat.id, account: target.id });
    return bound;
  });

  // Which chats run on another login now, and so need their session reopened.
  const elsewhere: Chat[] = [];
  for (const chat of chats) {
    if (chat.status === "closed") continue;
    const dir = await deps.running(chat);
    if (dir === "" || !ownDirs.has(canonical(dir))) elsewhere.push(chat);
  }
  const deferred = new Set<string>();
  for (const chat of elsewhere) {
    if (BUSY.has(chat.status) || ((await deps.subagentsWorking?.(chat).catch(() => false)) ?? false)) deferred.add(chat.id);
  }
  const idle = elsewhere.filter((chat) => !deferred.has(chat.id));
  // An idle chat whose first turn was never saved (stopped early) would break on a restart.
  const hasTranscript = deps.hasTranscript ?? (async () => true);
  const unsaved = await Promise.all(
    idle.map((chat) => unsavedSession({ provider: chat.provider, sessionId: chat.sessionId ?? null, createdAt: chat.createdAt }, hasTranscript)),
  );
  const open = idle.filter((_, index) => !unsaved[index]);

  const failures: Array<{ id: string; error: string }> = [];
  let restarted = 0;
  let next = 0;
  const worker = async () => {
    while (next < open.length) {
      const chat = open[next++]!;
      // A turn may have started since the list was read: that chat waits for its end instead.
      if (deps.busyNow !== undefined && (await deps.busyNow(chat.id).catch(() => false))) {
        deferred.add(chat.id);
        continue;
      }
      const reloaded = await deps.reload(chat.id);
      if (reloaded.code === "") restarted += 1;
      else if (!NOT_LOADED.test(reloaded.error)) failures.push({ id: chat.id, error: reloaded.error || reloaded.code });
    }
  };
  await Promise.all(Array.from({ length: Math.min(RELOAD_CONCURRENCY, open.length) }, worker));
  for (const id of deferred) deps.defer(id, target.id, previous.agents[id] ?? null);
  if (failures.length > 0) {
    await deps
      .update((current) => {
        let restored = current;
        // Only where the binding is still this move's: a switch made meanwhile stands.
        for (const { id } of failures) {
          if (restored.agents[id] === target.id) restored = applyBinding(restored, { agentId: id, account: previous.agents[id] ?? null });
        }
        return restored;
      })
      .catch(() => {});
  }
  return {
    code: "",
    moved: chats.length - failures.length,
    restarted,
    failed: failures.length,
    skipped: idle.length - open.length,
    deferred: deferred.size,
    error: failures[0]?.error ?? "",
  };
}
