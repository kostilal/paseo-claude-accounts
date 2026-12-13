Claude Accounts lets you run Paseo chats on more than one Claude subscription and move a chat from one account to another while it is open. When a chat hits its usage limit, pick another account from the pill above the composer: the session restarts on that account and the conversation continues where it was.

## What you get

- **A pill above every Claude chat** showing which account the chat runs on and the fuller of its two windows, the 5 hours or the week: the time until that window resets and how much of it is used (`3d 62%`: three days to go, 62% used). Pressing it lists every account with its 5-hour and weekly allowance, switches the chat with one more press, and has small round buttons that re-measure one account or all of them. Every account in the list leads with whose it is, Personal or its organisation, with its plan and address underneath. When one address holds two accounts, such as your own plan and a company seat, the pill names the chat's account after the figure too (`2h 70% · Personal`, `3d 62% · Acme`).
- **An Accounts screen** in the sidebar listing every account, grouped by subscription, with usage bars, a login button for accounts that are signed out, and a button to add a new account. It opens at once on the last data it was given, saved by the daemon, and updates in place while it measures.
- **A forecast** on that screen over the accounts you tick: their combined reserve over time with every reset at its exact moment, the idle time to expect, and hints both ways: when and by how much to slow down, and which account to use first when its week would be lost at its reset. Reserve is a share of their combined capacity; the provider reports percentages, so nothing is shown as tokens. Assumptions, missing history and accuracy are stated on the screen.
- **The right account from the start.** New chats open on the account you choose, so they need no switch later: a default account, or **Auto**, which picks by the 5-hour and weekly allowance left (the account whose week resets soonest, while it has room). The **Users** button in the workspace header and the **Default** chip on an account's card set that default; the pill above a chat switches that one chat. On the new-workspace screen **+** → **Claude account** picks the first chat's account. With **One account per task** on (Settings), every chat of a workspace stays on Auto's first pick. Scripts can set `PASEO_CLAUDE_ACCOUNT`.
- **Ask from ChatGPT or Claude** (with Paseo God Mode): which account any chat really runs on, named by its title, with its 5-hour and weekly allowance and how old the numbers are; which accounts all working chats are on, in one question; and a move of one chat that is checked and confirmed first.
- **Move all chats here**, on any account in that screen, moves every chat in every workspace onto it. Running chats restart on it at once, busy ones right after their turn, closed ones when they next open; no turn is cut off.

## How switching works

Each account is a config directory with its own Claude login, the same login its usage is read from. When you switch a chat, the plugin restarts that session and points it at the account's directory through `CLAUDE_SECURESTORAGE_CONFIG_DIR`, so Claude Code reads that account's login from the Keychain while the session keeps its own config directory: transcript, settings and MCP servers stay where they are. One login per account, nothing to set up a second time. A switch applies to that one chat only. A chat that is working moves once its work is done (its turn, and any subagent still running), so nothing is cut off; pressing the same account again switches at once.

## Setup

- macOS. Logins and usage are read from the login Keychain.
- Claude Code installed and logged in at least once.
- Each Claude account is a config directory the plugin keeps under `~/.paseo-claude-accounts/logins/`; "Add account" creates one and opens `claude auth login` for it.
- Usage is read from Claude Code's Keychain item for each account. Until macOS allows that, background reads give up after three seconds and the account shows "Show usage". Press it once and choose "Always Allow" in the macOS dialog.

## What it reads and stores

- Account list and chat bindings: `~/.paseo-claude-accounts/accounts.json`. No secrets.
- The last Accounts screen, so it opens at once: `~/.paseo-claude-accounts/overview-snapshot.json`, readable only by you. Emails and usage figures, no secrets.
- Eight days of usage readings for the forecast: `~/.paseo-claude-accounts/usage-history.json`, readable only by you. Percentages and reset times, taken from readings made anyway: the forecast asks the usage endpoint nothing.
- Which account a running chat really uses: `ps` lists your processes with their environments; the plugin finds the chat's Claude Code or Codex process by its `PASEO_AGENT_ID` and reads only its config-directory variables. The listing is held in memory only, never logged or written to disk.
- Logins: Claude Code's own Keychain items, one per config directory. The plugin reads them to measure usage and never writes them; it stores no token of its own.
- Who each account is: Anthropic's profile endpoint, called with the account's own login, and asked again only when that login's token changes. Claude Code rewrites the account cached in a project's `.claude.json` to the login its chats run on, so that cache is only the fallback.
- Usage: Anthropic's usage endpoint, called with each config directory's own Claude Code credentials, as often as the Auto-refresh setting says, every ten minutes per account by default. When those credentials have expired, the plugin runs `claude -p /usage` in that directory so Claude Code refreshes them itself; this makes no model call.

## Limits

- A switched chat shares the account's rotating login, refreshed in place, so chats never fight over a copied token; but logging an account out, or renaming its folder, logs out every chat on it until it logs in again.
- If `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or a cloud provider variable is set in Paseo's environment, Claude Code uses it instead of the account login. The plugin warns when it can see one.
- Codex accounts (`~/.codex*`) can be chosen for new chats, which run with their `CODEX_HOME`; an existing Codex chat keeps its account, since its conversation lives in that folder. Codex has no readable usage meter.
- Upgrading from 0.1.x removes the old per-account switching keys from the Keychain automatically; each account now runs on its directory's own login.
