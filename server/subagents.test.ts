import { test } from "node:test";
import assert from "node:assert/strict";
import { SUBAGENT_SILENT_MS, type SubagentFs, subagentsWorking } from "./subagents.ts";

const NOW = 10_000_000;
const DIR = "/c/projects/-w-acme/s1/subagents";

/** A config directory holding one session's subagents, each with when its transcript was last
 *  written, its meta file (null: none) and the end of its transcript (absent: an ordinary line). */
function world(agents: Record<string, { written: number; meta: string | null; tail?: string }>): SubagentFs {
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
    readTail: async (path) => {
      const id = /agent-(\w+)\.jsonl$/.exec(path)?.[1];
      if (id === undefined || agents[id] === undefined) return null;
      return agents[id]!.tail ?? lines(thinking);
    },
  };
}

/** Transcript lines as Claude Code writes them: one JSON record per line. */
const lines = (...records: object[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const thinking = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] } };
const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } };
const bookkeeping = { type: "api-request" };
const said = (text: string) => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
const stopped = said("[Request interrupted by user]");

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

test("one stopped before it finished is not working: its transcript ends with the interrupt", async () => {
  // TaskStop leaves the meta file as it was at the start: no finished mark, ever.
  const tail = lines(thinking, toolResult, bookkeeping, stopped);
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 60_000, meta: running, tail } })), false);
  const forTool = lines(thinking, said("[Request interrupted by user for tool use]"));
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 60_000, meta: running, tail: forTool } })), false);
});

test("records with nothing to say after the interrupt leave it stopped", async () => {
  const tail = lines(thinking, stopped, toolResult, bookkeeping);
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 1_000, meta: running, tail } })), false);
});

test("one sent on after the interrupt is working again", async () => {
  const resumed = lines(thinking, stopped, said("Carry on with the second half"));
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 1_000, meta: running, tail: resumed } })), true);
  const answering = lines(stopped, said("Carry on"), thinking);
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 1_000, meta: running, tail: answering } })), true);
});

test("the interrupt typed into a longer message is not a stop", async () => {
  const quoted = lines(thinking, said("Why did it say [Request interrupted by user] here?"));
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 1_000, meta: running, tail: quoted } })), true);
});

test("a last line still being written says nothing, so the subagent counts as working", async () => {
  const writing = lines(thinking, stopped) + '{"type":"user","message":{"role":"us';
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 1_000, meta: running, tail: writing } })), true);
});

test("a tail cut in the middle of a line passes over that piece", async () => {
  const cut = '"text":"half a line"}]}}\n' + lines(thinking, stopped);
  assert.equal(await subagentsWorking("s1", "/c", NOW, world({ a: { written: NOW - 1_000, meta: running, tail: cut } })), false);
});

test("a transcript that cannot be read counts as working while it is fresh", async () => {
  const unreadable: SubagentFs = { ...world({ a: { written: NOW - 1_000, meta: running } }), readTail: async () => null };
  assert.equal(await subagentsWorking("s1", "/c", NOW, unreadable), true);
});
