/** `.claude` itself, or `.claude` followed by `-`, `_` or `.` and a name. */
export const CLAUDE_DIR = /^\.claude(?:[-_.].+)?$/;

/** A short name for a config directory: `~/.claude` is "default", `~/.claude-work` and
 *  `~/.claude-work-data` are "work", and a per-project `.claude-data` is named after the
 *  project folder. Pure string work, so it runs in both bundles. */
export function displayName(dir: string): string {
  const base = dir.slice(dir.lastIndexOf("/") + 1);
  if (base === ".claude-data") {
    const parent = dir.slice(0, dir.lastIndexOf("/"));
    return parent.slice(parent.lastIndexOf("/") + 1) || "default";
  }
  if (CLAUDE_DIR.test(base)) {
    const withoutPrefix = base.replace(/^\.claude[-_.]?/, "");
    const withoutSuffix = withoutPrefix.replace(/-data$/, "");
    return withoutSuffix === "" ? "default" : withoutSuffix;
  }
  if (base === ".codex" || base.startsWith(".codex-")) {
    const withoutPrefix = base.replace(/^\.codex-?/, "");
    return withoutPrefix === "" ? "default" : withoutPrefix;
  }
  return base;
}

/** The random name a directory made for a new account gets, which its account carries as its id
 *  and label until its login is known. */
export const RANDOM_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What an account with no login to name it by is called: its label, "New account" while the
 *  label is still its directory's random name, or `notLoggedIn` with no label at all. */
export function accountLabel(label: string, strings: { newAccount: string; notLoggedIn: string }): string {
  if (label === "") return strings.notLoggedIn;
  return RANDOM_NAME.test(label) ? strings.newAccount : label;
}

/** `base`, or `base-2`, `base-3`… until one is free, so two directories with the same
 *  display name never share an account id. */
export function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
