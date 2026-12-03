import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** How long a subagent's transcript may go unwritten before the subagent is taken for dead: one
 *  whose process was killed never writes its end. Well over one long thought. */
export const SUBAGENT_SILENT_MS = 15 * 60_000;

export interface SubagentFs {
  readdir(path: string): Promise<string[]>;
  /** When a file was last written, or null when it is not there. */
  modified(path: string): Promise<number | null>;
  readText(path: string): Promise<string | null>;
}

const nodeFs: SubagentFs = {
  readdir: (path) => readdir(path),
  modified: (path) => stat(path).then((found) => found.mtimeMs, () => null),
  readText: (path) => readFile(path, "utf8").catch(() => null),
};

/**
 * Whether a subagent of a Claude session is still working. A background subagent outlives the
 * turn that started it and runs inside the chat's process, so restarting the chat kills it, and
 * Paseo then shows it working for ever. Claude Code keeps each one's transcript beside the
 * session's (`<config>/projects/<project>/<session>/subagents/agent-<id>.jsonl`) and marks it
 * `"finished": true` in the `.meta.json` beside it once it is done. One not marked finished whose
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
