import { test } from "node:test";
import assert from "node:assert/strict";
import { SUBAGENT_SILENT_MS, type SubagentFs, subagentsWorking } from "./subagents.ts";

const NOW = 10_000_000;
const DIR = "/c/projects/-w-acme/s1/subagents";

/** A config directory holding one session's subagents, each with when its transcript was last
 *  written and its meta file (null: none). */
function world(agents: Record<string, { written: number; meta: string | null }>): SubagentFs {
  return {
    readdir: async (path) => {
      if (path === "/c/projects") return ["-w-acme", "-w-other"];
      if (path === DIR) return Object.keys(agents).flatMap((id) => [`agent-${id}.jsonl`, `agent-${id}.meta.json`]);
      throw new Error("ENOENT");
    },
    modified: async (path) => {
      const id = /agent-(\w+)\.jsonl$/.exec(path)?.[1];
      return id === undefined ? null : (agents[id]?.written ?? null);
    },
    readText: async (path) => {
      const id = /agent-(\w+)\.meta\.json$/.exec(path)?.[1];
      return id === undefined ? null : (agents[id]?.meta ?? null);
    },
  };
}

const running = '{"agentType":"general-purpose","requestShape":"background"}';
const done = '{"agentType":"general-purpose","requestShape":"background","finished":true}';

test("a subagent not marked finished and written lately is working", async () => {
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 60_000, meta: running } })), true);
});

test("one marked finished is not, however fresh its transcript", async () => {
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 1_000, meta: done } })), false);
});

test("one silent for longer than a long thought died with an earlier process", async () => {
  const dead = world({ a: { written: NOW - SUBAGENT_SILENT_MS - 1, meta: running } });
  assert.equal(await subagentsWorking("s1", "/c", NOW, dead), false);
});

test("one finished and one working: the session still has work going on", async () => {
  const both = world({ a: { written: NOW - 1_000, meta: done }, b: { written: NOW - 30_000, meta: running } });
  assert.equal(await subagentsWorking("s1", "/c", NOW, both), true);
});

test("a fresh transcript with no meta file counts as working; another session's subagents do not", async () => {
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW, meta: null } })), true);
  assert.equal(await subagentsWorking("s2", "/c", NOW, world({ a: { written: NOW, meta: running } })), false);
});

test("a config directory with no projects at all has nothing working", async () => {
  assert.equal(await subagentsWorking("s1", "/nowhere", NOW, world({})), false);
});
