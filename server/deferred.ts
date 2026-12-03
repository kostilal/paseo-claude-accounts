import { canonical } from "../shared/path.ts";
import { type Registry, accountById, applyBinding } from "../shared/registry.ts";
import type { ChatFacts } from "./chatAccount.ts";

export interface DeferredDeps<Api> {
  /** The chat as Paseo has it now, or null when there is no such chat. */
  chat(api: Api, agentId: string): Promise<ChatFacts | null>;
  /** Whether a subagent still runs in the chat's process (see server/subagents.ts). */
  subagentsWorking(chat: ChatFacts): Promise<boolean>;
  readRegistry(): Promise<Registry>;
  /** A read-modify-write through the queue every registry writer shares. */
  update(change: (registry: Registry) => Registry): Promise<Registry>;
  /** The id an account goes by now: it may have been renamed after its login since. */
  resolveId?(id: string): string;
  /** The directory whose login the chat's open session uses; "" when that cannot be told. */
  loginDir(agentId: string, provider: string): Promise<string>;
  /** Whether a restart now would lose the chat: its first turn is not saved yet. */
  unsaved(api: Api, agentId: string, chat: ChatFacts): Promise<boolean>;
  reload(agentId: string): Promise<{ code: string; error: string }>;
  log(line: string): void;
  setTimer?(run: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
  now?(): number;
  /** How long after a turn ends its status is given to settle before the chat is looked at. */
  settleMs?: number;
  /** How often a chat still working is looked at again: subagents end with no event. */
  pollMs?: number;
}

interface Pending<Api> {
  api: Api;
  account: string;
  /** The binding to put back if the restart fails. */
  previous: string | null;
  timer: unknown;
  /** When the planned look is due. */
  due: number;
}

/**
 * Chats moved while they were working, restarted on their new account once that work is done:
 * the turn, and every subagent still running in the chat's process, which a restart would kill.
 * A chat is looked at when it is deferred, a moment after each of its turns ends (Paseo may still
 * call it busy right at the event), and every `pollMs` while it is still working, since subagents
 * end with no event of their own. Right before the restart it is asked once more whether a turn
 * has started meanwhile. A chat that is gone, archived, closed, moved elsewhere, already on the
 * account, or whose first turn is not saved is dropped instead; a failed restart puts the previous
 * binding back.
 */
export function createDeferredRestarts<Api>(deps: DeferredDeps<Api>) {
  const pending = new Map<string, Pending<Api>>();
  /** Chats being looked at now: a second look waits for the first to finish. */
  const looking = new Set<string>();
  const setTimer =
    deps.setTimer ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      timer.unref?.();
      return timer;
    });
  const clearTimer = deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const now = deps.now ?? Date.now;
  const settleMs = deps.settleMs ?? 2_000;
  const pollMs = deps.pollMs ?? 60_000;
  const failed = (error: unknown) => deps.log(`accounts: a deferred restart failed: ${String(error)}`);

  function drop(agentId: string): void {
    const entry = pending.get(agentId);
    if (entry !== undefined && entry.timer !== null) clearTimer(entry.timer);
    pending.delete(agentId);
  }

  /** One look at the chat after `ms`, unless one is planned sooner already. */
  function lookAfter(agentId: string, ms: number): void {
    const entry = pending.get(agentId);
    if (entry === undefined) return;
    const due = now() + ms;
    if (entry.timer !== null && entry.due <= due) return;
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.due = due;
    entry.timer = setTimer(() => {
      const current = pending.get(agentId);
      if (current !== undefined) current.timer = null;
      void look(agentId).catch(failed);
    }, ms);
  }

  async function look(agentId: string): Promise<void> {
    if (looking.has(agentId)) {
      lookAfter(agentId, settleMs);
      return;
    }
    looking.add(agentId);
    try {
      await restartIfDone(agentId);
    } catch (error) {
      // A look that failed half-way is not the end of the wait: looked at again later.
      failed(error);
      lookAfter(agentId, pollMs);
    } finally {
      looking.delete(agentId);
    }
  }

  async function restartIfDone(agentId: string): Promise<void> {
    const entry = pending.get(agentId);
    if (entry === undefined) return;
    // A newer move of the chat may arrive while this looks: only this move's own entry is touched.
    const mine = () => pending.get(agentId) === entry;
    const end = () => void (mine() && drop(agentId));
    const later = () => void (mine() && lookAfter(agentId, pollMs));
    const chat = await deps.chat(entry.api, agentId);
    if (chat === null || chat.archived || chat.status === "closed") return end();
    if (chat.busy || (await deps.subagentsWorking(chat))) return later();
    const registry = await deps.readRegistry();
    const target = deps.resolveId?.(entry.account) ?? entry.account;
    const account = accountById(registry, target);
    // Moved elsewhere meanwhile, or the account is gone: nothing of this move is left to do.
    if (account === null || registry.agents[agentId] !== target) return end();
    const dir = await deps.loginDir(agentId, account.provider);
    const own = [account.home, ...(account.formerHomes ?? [])].map(canonical);
    if (dir !== "" && own.includes(canonical(dir))) return end();
    if (await deps.unsaved(entry.api, agentId, chat)) return end();
    // A turn may have started while this looked: it would be cut off.
    if ((await deps.chat(entry.api, agentId))?.busy === true) return later();
    if (!mine()) return;
    drop(agentId);
    const result = await deps.reload(agentId);
    if (result.code === "") return;
    deps.log(`accounts: restarting ${agentId} once its work was done failed: ${result.error || result.code}`);
    await deps.update((current) =>
      current.agents[agentId] === target ? applyBinding(current, { agentId, account: entry.previous }) : current,
    );
  }

  return {
    /** Restart the chat on `account` once its work is done, putting `previous` back if that fails.
     *  A second move before then keeps the first one's `previous`: the binding the chat runs on. */
    defer(api: Api, agentId: string, account: string, previous: string | null): void {
      const earlier = pending.get(agentId);
      if (earlier !== undefined && earlier.timer !== null) clearTimer(earlier.timer);
      pending.set(agentId, { api, account, previous: earlier !== undefined ? earlier.previous : previous, timer: null, due: 0 });
      // The work may already be done, its event gone: looked at now.
      void look(agentId).catch(failed);
    },
    /** A turn of the chat ended: looked at once its status has settled. */
    turnEnded(api: Api, agentId: string): void {
      const entry = pending.get(agentId);
      if (entry === undefined) return;
      entry.api = api;
      lookAfter(agentId, settleMs);
    },
    drop,
    has: (agentId: string) => pending.has(agentId),
  };
}
