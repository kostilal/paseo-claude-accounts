import { test } from "node:test";
import assert from "node:assert/strict";
import type { Registry } from "../shared/registry.ts";
import type { ChatFacts } from "./chatAccount.ts";
import { createDeferredRestarts } from "./deferred.ts";

const work = { id: "work", label: "work", provider: "claude" as const, home: "/a/work" };
const home = { id: "home", label: "home", provider: "claude" as const, home: "/a/home" };

/** A chat, the registry and timers the test moves by hand. */
function world(options: { busy?: boolean; subagents?: boolean; dir?: string; reloadFails?: boolean } = {}) {
  const state = {
    busy: options.busy ?? false,
    subagents: options.subagents ?? false,
    archived: false,
    status: "idle",
    dir: options.dir ?? work.home,
    /** Answers `busy` to the look right before a restart only. */
    turnStartsMeanwhile: false,
    /** A lookup of the chat waits for this before it answers. */
    hold: null as Promise<void> | null,
    /** The next lookup of the chat fails. */
    failNext: false,
  };
  let registry: Registry = { version: 2, accounts: [work, home], agents: { ag1: "home" } };
  const reloads: string[] = [];
  const timers: Array<{ run: () => void; ms: number; live: boolean }> = [];
  let chatCalls = 0;
  const restarts = createDeferredRestarts<string>({
    chat: async (_api, agentId): Promise<ChatFacts> => {
      if (state.hold !== null) await state.hold;
      if (state.failNext) {
        state.failNext = false;
        throw new Error("Paseo did not answer");
      }
      chatCalls += 1;
      const late = state.turnStartsMeanwhile && chatCalls % 2 === 0;
      return {
        id: agentId,
        provider: "claude",
        cwd: "/w",
        title: "",
        project: "w",
        status: state.status,
        busy: state.busy || late,
        archived: state.archived,
        sessionId: "s1",
        createdAt: null,
      };
    },
    subagentsWorking: async () => state.subagents,
    readRegistry: async () => registry,
    update: async (change) => (registry = change(registry)),
    loginDir: async () => state.dir,
    unsaved: async () => false,
    reload: async (agentId) => {
      reloads.push(agentId);
      return options.reloadFails === true ? { code: "reload-failed", error: "boom" } : { code: "", error: "" };
    },
    log: () => {},
    setTimer: (run, ms) => {
      const timer = { run, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => void ((timer as { live: boolean }).live = false),
    settleMs: 2,
    pollMs: 60,
  });
  /** Runs every timer that is still planned, as time passing would. */
  async function tick() {
    for (const timer of timers.splice(0)) {
      if (!timer.live) continue;
      timer.live = false;
      timer.run();
    }
    await settle();
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    state,
    restarts,
    reloads,
    tick,
    settle,
    registry: () => registry,
    bind: (next: Registry) => (registry = next),
    planned: () => timers.filter((t) => t.live).length,
    plannedMs: () => timers.filter((t) => t.live).map((t) => t.ms),
  };
}

test("a chat whose work is already done restarts at once", async () => {
  const w = world();
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  assert.deepEqual(w.reloads, ["ag1"]);
  assert.equal(w.restarts.has("ag1"), false);
});

test("a busy chat restarts only after its turn ends, a moment later", async () => {
  const w = world({ busy: true });
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  assert.deepEqual(w.reloads, []);
  w.state.busy = false;
  w.restarts.turnEnded("api", "ag1");
  await w.tick();
  assert.deepEqual(w.reloads, ["ag1"]);
});

test("a subagent still running holds the restart, which comes once it is done", async () => {
  const w = world({ subagents: true });
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  await w.tick();
  assert.deepEqual(w.reloads, [], "still running");
  w.state.subagents = false;
  await w.tick();
  assert.deepEqual(w.reloads, ["ag1"]);
});

test("moving a waiting chat again keeps looking until its subagents are done", async () => {
  const w = world({ subagents: true });
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  await w.tick();
  assert.equal(w.planned(), 1, "one look still planned");
  w.state.subagents = false;
  await w.tick();
  assert.deepEqual(w.reloads, ["ag1"]);
});

test("a turn that starts just before the restart is not cut off", async () => {
  const w = world();
  w.state.turnStartsMeanwhile = true;
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  assert.deepEqual(w.reloads, []);
  assert.equal(w.restarts.has("ag1"), true, "still waiting");
});

test("a chat archived, closed, moved elsewhere or already on the account is dropped without a restart", async () => {
  const archived = world();
  archived.state.archived = true;
  archived.restarts.defer("api", "ag1", "home", "work");
  const closed = world();
  closed.state.status = "closed";
  closed.restarts.defer("api", "ag1", "home", "work");
  const elsewhere = world();
  elsewhere.bind({ ...elsewhere.registry(), agents: { ag1: "work" } });
  elsewhere.restarts.defer("api", "ag1", "home", "work");
  const there = world({ dir: home.home });
  there.restarts.defer("api", "ag1", "home", "work");
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const w of [archived, closed, elsewhere, there]) {
    assert.deepEqual(w.reloads, []);
    assert.equal(w.restarts.has("ag1"), false);
  }
});

test("a restart that fails puts back the binding the chat runs on, even after a second move", async () => {
  const w = world({ busy: true, reloadFails: true });
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  w.restarts.defer("api", "ag1", "home", "home");
  await w.settle();
  w.state.busy = false;
  w.restarts.turnEnded("api", "ag1");
  await w.tick();
  assert.deepEqual(w.reloads, ["ag1"]);
  assert.equal(w.registry().agents.ag1, "work", "the first move's previous binding");
});

test("two looks at once restart the chat once", async () => {
  const w = world({ busy: true });
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  w.state.busy = false;
  w.restarts.turnEnded("api", "ag1");
  w.restarts.defer("api", "ag1", "home", "work");
  await w.tick();
  await w.tick();
  assert.deepEqual(w.reloads, ["ag1"]);
});

test("a look still running for an older move does not throw away a newer one", async () => {
  const w = world({ dir: "/elsewhere" });
  let release = () => {};
  w.state.hold = new Promise<void>((resolve) => (release = resolve));
  w.restarts.defer("api", "ag1", "home", "work");
  // Moved again while the first look waits for Paseo.
  w.bind({ ...w.registry(), agents: { ag1: "work" } });
  w.restarts.defer("api", "ag1", "work", "home");
  w.state.hold = null;
  release();
  await w.settle();
  assert.equal(w.restarts.has("ag1"), true, "the newer move is still waiting");
  await w.tick();
  assert.deepEqual(w.reloads, ["ag1"]);
});

test("a look that fails half-way is tried again later", async () => {
  const w = world({ dir: "/elsewhere" });
  w.state.failNext = true;
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  assert.deepEqual(w.reloads, []);
  assert.equal(w.planned(), 1);
  await w.tick();
  assert.deepEqual(w.reloads, ["ag1"]);
});

test("a turn's end brings a planned look forward, and a later poll does not push it back", async () => {
  const w = world({ busy: true });
  w.restarts.defer("api", "ag1", "home", "work");
  await w.settle();
  assert.deepEqual(w.plannedMs(), [60]);
  w.restarts.turnEnded("api", "ag1");
  assert.deepEqual(w.plannedMs(), [2]);
});
