/** The sign-in link `claude auth login` prints for a browser it could not open, or "" when the
 *  terminal shows none yet. Claude Code prints it after "If the browser didn't open, visit:",
 *  as a short `https://claude.ai/oauth/authorize?…` address. The last one wins: a retried
 *  sign-in prints a new link. */
export function loginLinkIn(text: string): string {
  // A narrow terminal wraps the link over several rows; between "visit:" and the prompt there
  // is nothing but the link, so the rows are joined back without their breaks.
  const start = text.lastIndexOf("visit:");
  if (start !== -1) {
    const end = text.indexOf("Paste code", start);
    const joined = text.slice(start + "visit:".length, end === -1 ? undefined : end).replace(/\s+/g, "");
    const wrapped = firstLink(joined);
    if (wrapped !== "") return wrapped;
  }
  return firstLink(text, true);
}

function firstLink(text: string, last = false): string {
  const links = [...text.matchAll(/https:\/\/claude\.(?:ai|com)\/[^\s\u0007\u001b"'<>]*oauth\/authorize\?[^\s\u0007\u001b"'<>]+/g)];
  if (links.length === 0) return "";
  return (last ? links[links.length - 1]! : links[0]!)[0];
}

/** A code a person pasted from the sign-in page, trimmed, or null when it cannot be one: empty,
 *  several lines (a line break would answer the prompt early), or far too long. */
export function cleanLoginCode(code: string): string | null {
  const trimmed = code.trim();
  // The page shows letters, digits and a few URL-safe marks; anything else is not a code and is
  // never typed into a terminal.
  if (trimmed === "" || trimmed.length > 1024 || !/^[A-Za-z0-9#_.~-]+$/.test(trimmed)) return null;
  return trimmed;
}
