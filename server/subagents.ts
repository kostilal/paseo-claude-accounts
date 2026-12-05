import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** How long a subagent's transcript may go unwritten before the subagent is taken for dead: one
 *  whose process was killed never writes its end. Well over one long thought. */
export const SUBAGENT_SILENT_MS = 15 * 60_000;

/** How much of a transcript's end is read to tell whether it was stopped. The interrupt is a short
 *  record near the end; when what follows it fills more than this, the silence timeout decides. */
const TAIL_BYTES = 64 * 1024;

/** The text Claude Code records in place of a turn an interrupt stopped. Paseo's own pattern. */
const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;

export interface SubagentFs {
  readdir(path: string): Promise<string[]>;
  /** When a file was last written, or null when it is not there. */
  modified(path: string): Promise<number | null>;
  readText(path: string): Promise<string | null>;
  /** The last `bytes` of a file, or null when it cannot be read. */
  readTail(path: string, bytes: number): Promise<string | null>;
}

const nodeFs: SubagentFs = {
  readdir: (path) => readdir(path),
  modified: (path) => stat(path).then((found) => found.mtimeMs, () => null),
  readText: (path) => readFile(path, "utf8").catch(() => null),
  readTail: async (path, bytes) => {
    const file = await open(path, "r").catch(() => null);
    if (file === null) return null;
    try {
      const { size } = await file.stat();
      const start = Math.max(0, size - bytes);
      const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } catch {
      return null;
    } finally {
      await file.close().catch(() => undefined);
    }
  },
};

/**
 * Whether a subagent of a Claude session is still working. A background subagent outlives the
 * turn that started it and runs inside the chat's process, so restarting the chat kills it, and
 * Paseo then shows it working for ever. Claude Code keeps each one's transcript beside the
 * session's (`<config>/projects/<project>/<session>/subagents/agent-<id>.jsonl`) and marks it
 * `"finished": true` in the `.meta.json` beside it once it is done. One stopped before it finished
 * (TaskStop, an interrupt) is never marked, but its transcript ends with the interrupt Claude Code
 * records, which is how Paseo tells it was canceled. One neither marked nor stopped whose
 * transcript was written within `SUBAGENT_SILENT_MS` is working; one silent for longer died with an
 * earlier process. A Claude Code that does not write the mark makes a finished one count as working
 * until it has been silent that long: a restart waits, nothing is lost.
 */
export async function subagentsWorking(
  sessionId: string,
  configDir: string,
  now: number = Date.now(),
  fs: SubagentFs = nodeFs,
): Promise<boolean> {
  const projects = join(configDir, "projects");
  for (const folder of await fs.readdir(projects).catch(() => [] as string[])) {
    const dir = join(projects, folder, sessionId, "subagents");
    for (const file of await fs.readdir(dir).catch(() => [] as string[])) {
      if (!file.endsWith(".jsonl")) continue;
      const written = await fs.modified(join(dir, file));
      if (written === null || now - written > SUBAGENT_SILENT_MS) continue;
      const meta = await fs.readText(join(dir, file.replace(/\.jsonl$/, ".meta.json")));
      if (meta !== null && finished(meta)) continue;
      const tail = await fs.readTail(join(dir, file), TAIL_BYTES);
      if (tail !== null && endsInterrupted(tail)) continue;
      return true;
    }
  }
  return false;
}

function finished(meta: string): boolean {
  try {
    return (JSON.parse(meta) as { finished?: unknown }).finished === true;
  } catch {
    return false;
  }
}

/**
 * Whether a transcript ends with an interrupt: one of the texts of the last record with something
 * to say, a user's text or an assistant's message, is the interrupt. Records with no text, such as
 * tool results and bookkeeping, are passed over, as Paseo does when it replays a subagent. A last
 * line still being written says nothing either way; a piece of a line at the start of the tail is
 * passed over.
 */
export function endsInterrupted(tail: string): boolean {
  const records = tail.split("\n").map((line) => line.trim());
  let last = records.length - 1;
  while (last >= 0 && records[last] === "") last--;
  for (let index = last; index >= 0; index--) {
    if (records[index] === "") continue;
    let record: { type?: unknown; message?: { content?: unknown } } | null;
    try {
      record = JSON.parse(records[index]!) as typeof record;
    } catch {
      if (index === last) return false;
      continue;
    }
    if (record?.type === "assistant") return false;
    if (record?.type !== "user") continue;
    const texts = userTexts(record.message?.content);
    if (texts.length === 0) continue;
    return texts.some((text) => INTERRUPTED.test(text.trim()));
  }
  return false;
}

/** The text blocks of a user record; tool results carry none. */
function userTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: unknown; text?: unknown } | null) =>
    block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
  );
}
