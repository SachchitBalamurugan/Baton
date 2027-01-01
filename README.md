<p align="center"><img src="assets/ghost.svg" width="460" alt="Baton's ASCII ghost twirling inside a ring of characters"></p>

<h1 align="center">Baton</h1>

<p align="center">
  <!-- tagline: edit this line to change it -->
  <b>Fast, multi-agent terminal for running Claude Code and Codex side by side on Windows.</b>
  <br>
  Hit your Claude limit? Baton hands the session to Codex and keeps going.
</p>

<p align="center">
  <a href="#what-it-does">About</a>
  ·
  <a href="#install-and-run-on-windows">Download</a>
  ·
  <a href="#layouts-up-to-4-terminals-in-one-tab">Layouts</a>
  ·
  <a href="#connect-shared-memory">Shared memory</a>
  ·
  <a href="#first-run">First run</a>
  ·
  <a href="#keyboard">Keyboard</a>
  ·
  <a href="#develop">Develop</a>
</p>

---

Open any project, resume any Claude Code or Codex session in one click, and run up to four of them in one tab. Both agents share one memory per project, which Baton connects on its own and shows right on each pane, and you can watch every sub-agent they start. When one agent runs out of usage, Baton writes a handoff brief and opens the other agent on it, in the same folder, so the work keeps going. It's a desktop app (Electron, xterm.js, ConPTY through node-pty) plus a `baton` command line tool. It also runs on macOS and Linux, but Windows is the target.

## Screenshots

![First-run screen listing the Claude Code and Codex sessions Baton found, with Resume last per project](screenshots/first-run.png)
*First run: Baton finds every Claude Code and Codex session already on your computer and lists the projects, ready to resume.*

![One tab split into three panes](screenshots/split-panes.png)
*Split panes: put Claude Code and Codex side by side in one tab (Ctrl+Shift+A opens the other agent beside the one you're in).*

![Four terminals in one tab: Claude Code and Codex on checkout-service marked shared with each other, a Claude session on another project with memory on, and a shell](screenshots/four-panes.png)
*Layouts: up to four terminals in one tab, each from any project or session. Claude Code and Codex on checkout-service say "shared with" each other because both are connected to that project's memory.*

![Memory panel after one click: checks for Claude Code, Codex and the project, with the two agents on checkout-service saying they share memory](screenshots/memory-connected.png)
*Shared memory: Baton connects it on its own, or in one click, and each pane shows when two agents really share it.*

![Agents view listing running sub-agents, with Claude Code and Codex side by side and a sub-agent count on each title bar](screenshots/sub-agents.png)
*Sub-agents: the Agents view shows what each sub-agent is doing, and every pane's title bar counts the ones still running.*

![Projects view with Claude and Codex sessions per project, and a handoff offer after Claude hit its limit](screenshots/projects.png)
*Projects: every folder your agents worked in, with a one-click Resume last. Here Claude hit its limit and Baton offers to hand off to Codex.*

![Usage view with a card per agent, handoff settings and tokens per day](screenshots/usage.png)
*Usage: how much of each agent's window is gone, when it resets, the handoff settings, and tokens per day.*

![Tabs marked Needs input and done, with a chip counting the tabs that need input](screenshots/needs-input.png)
*Tab status: tabs waiting on you say Needs input, finished turns say done, and the chip jumps to the next one.*

These are from Baton's test mode with made-up projects.

## What it does

- **Projects and sessions.** The sidebar lists every folder Claude Code or Codex has worked in, with each session's first prompt, git branch and age. Click a session to resume it in a tab (`claude --resume <id>` or `codex resume <id>`), or start a new Claude, Codex or shell tab in that folder. Pin folders that no agent has touched yet.
- **Split panes.** Run Claude Code and Codex side by side in one tab, Ghostty style. Ctrl+Shift+D splits right and Ctrl+Shift+E splits down, each opening a shell in the same folder. Ctrl+Shift+A opens the other agent beside the one you're in: Codex next to Claude, Claude next to Codex, or Claude next to a shell. Drag a divider to resize (double-click it, or run Make panes equal size from Ctrl+Shift+P, to even them out), move between panes with Ctrl+Alt+Arrow, and zoom one pane to fill the tab with Ctrl+Shift+Enter. The pane you're typing in is bright and the others dim. The tab shows the focused pane's name and status, plus a small count of its panes, and splits come back with each pane resuming its own session.
- **Layouts, up to 4 terminals in one view.** Click the layout button in the tab bar (or Ctrl+Shift+L) and pick one pane, two side by side, two stacked, one big with two on the right, three columns or a 2x2 grid. New slots take your other open tabs first, then a new shell. Each pane gets a title bar with what runs there: click ⇄ to put any Claude Code, Codex or shell session in that slot (a new one, an open tab, or a past session from that project), ⤢ to zoom, × to close. Drag a title bar, or a tab from the tab bar, onto another pane: drop in the middle to swap, or on an edge to put it beside. Nothing is closed when you rearrange; a pane you replace moves to its own tab.
- **Shared memory, connected for you.** One Markdown file per project (`.baton/memory.md`) and one global file (`~/.baton/memory/global.md`). Both agents read and add to it through Baton's MCP server, and a short block in `CLAUDE.md` and `AGENTS.md` makes each one load it at startup. Baton sets this up the first time you start Claude Code or Codex in a project, or in one click on **+ Connect memory** (see [Connect shared memory](#connect-shared-memory)). Each agent pane then says "shared with Codex" (or Claude Code) when two agents on one project really share it, or "memory on" when only one is open, and shared panes get a colored outline, one color per project. Nothing lights up unless it's actually connected.
- **Make it yours.** Settings, Layout and look: when to show pane title bars, the accent color, how much to dim panes you aren't typing in, whether to show the shared memory marker, and whether memory connects on its own.
- **Tabs that come back.** Open tabs are saved and restored when Baton starts again, and agent tabs resume their own session.
- **Go to anything and commands.** Ctrl+Shift+O searches projects and sessions. Ctrl+Shift+P runs commands.
- **Tab status and alerts.** Each tab shows starting, working, idle, Needs input, done, limit or exited. When Claude Code asks for permission or Codex asks for an approval, the tab turns peach and says Needs input; when a turn finishes it says done. Typing in the tab clears it. A chip in the tab bar counts the tabs that need input and jumps to the next one. Baton also shows a desktop alert and flashes the taskbar when you aren't looking at that tab (Settings, Desktop alerts: when I'm not looking, always or off).
- **Usage meters.** The status bar shows how much of each agent's usage window is gone. Click a meter to open the Usage view.
- **Sidebar views.** A rail on the left switches between Projects (filter by All, Claude, Codex or Pinned, with a one-click Resume last per project), Claude and Codex (every past session of that agent across all projects, grouped by Today, Yesterday, This week and Older), and Usage (each agent's window, reset time and weekly use, tokens per day for the last 14 days, the projects and sessions that used the most this window, and the handoff settings). The agent icons are Baton's own drawings, not the official logos.
- **Sub-agents.** The Agents view on the rail lists every open Claude Code and Codex tab with the sub-agents it started underneath: what each one is doing, whether it is running, done or failed, how long it has run, and its tool calls and tokens when the transcript records them. Click a session to jump to its tab. A badge on the rail icon counts the sub-agents still running, and each pane's title bar shows how many of its own are running (click it to open the Agents view). Baton reads this from the transcripts on disk (Claude Code's Task/Agent calls, Codex's `spawn_agent` threads) every 2 seconds while the view is open, and every 5 seconds otherwise for the badge.
- **Fast terminal, ideas from Ghostty.** Tabs draw on the GPU with WebGL and fall back to the DOM renderer if the GPU drops out. Only recently shown tabs keep a GPU renderer, so a pile of agent tabs doesn't run out of WebGL contexts. Keystroke echo goes out the moment it arrives while big output is batched, and the shell is paused if the window falls behind. Resizing the window sends one size every 25 ms instead of one per pixel, so Claude Code and Codex don't redraw on every step of a drag. Unicode 11 widths keep emoji and spinners lined up.
- **Small things that help.** Ctrl+= and Ctrl+- zoom the text in a tab. A global hotkey (Control+Alt+\` by default, change it in Settings) brings Baton up from anywhere and sends it away again. Programs that report progress with OSC 9;4 get a bar on their tab and on the taskbar button. Clickable OSC 8 links and OSC 52 copy work too.
- **Handoff.** When an agent hits its limit (or gets close), Baton offers to hand off. A handoff writes a brief to `.baton/handoffs/` with the original task, where the work stopped, the recent conversation, the previous agent's edits checked against the disk, the git state and the shared memory, then opens the other agent in the same folder with a prompt to read that brief and continue. An agent stopped mid-edit can leave edits that never saved, so Baton doesn't trust the transcript's list of edits. It compares each edit with the file as it is now and sorts it into on disk, not on disk or can't confirm, with the reason (no result recorded, the tool reported an error, the file changed afterwards) and the old and new text of any edit to redo. This works with or without git and in both directions, Claude Code to Codex and Codex to Claude Code. When the evidence doesn't settle an edit, the brief says so instead of guessing. Edits made through shell commands or by sub-agents aren't in that list, so in a git folder the git state in the brief is the full record. Set the handoff to ask, automatic or off in Settings. It asks by default; pick Automatic and Baton hands off on its own the moment a limit hits.

## Layouts: up to 4 terminals in one tab

Put Claude Code and Codex side by side, or four sessions from different projects, in one view.

1. **Pick a layout.** Click the grid button in the tab bar or press Ctrl+Shift+L, then pick one (or press its number): one pane, two side by side, two stacked, one big with two on the right, three columns, or a 2x2 grid. New slots take your other open tabs first, then a new shell in the same folder. Every layout is also in Ctrl+Shift+P.
2. **Choose what runs in each slot.** Every pane has a title bar. Click ⇄ to put a new Claude Code, Codex or shell there, one of your open tabs, or a past session of that project. What was in the slot moves to its own tab.
3. **Rearrange by dragging.** Drag a title bar, or a tab from the tab bar, onto another pane. Drop it in the middle to swap the two, or near an edge to place it on that side.
4. **See shared context.** Agents on the same project whose memory is connected say "shared with" each other and get a colored outline, one color per project. A pane that isn't connected shows "+ Connect memory" instead.
5. **Watch sub-agents.** A pane's title bar counts the sub-agents its agent has running. Click the count, or the Agents icon on the rail, to see each one's task, status, time, tools and tokens.

![Layout picker with six layouts from one pane to a 2x2 grid](screenshots/layout-picker.png)
*The layout picker (Ctrl+Shift+L).*

![Slot picker with new agents, open tabs and past sessions to put in a pane](screenshots/swap-slot.png)
*⇄ on a pane: start a new agent there, move an open tab in, or resume a past session.*

| Keys or mouse | What it does |
|---|---|
| Ctrl+Shift+L | Choose a layout |
| ⇄ on a title bar | Put another session in that pane |
| Drag a title bar or tab | Swap panes (middle) or place beside (edge) |
| Double-click a title bar, or ⤢ | Zoom that pane (Ctrl+Shift+Enter) |
| × on a title bar | Close that pane (Ctrl+Shift+W) |
| Ctrl+Alt+Arrow | Move focus between panes |
| Ctrl+Alt+Shift+Arrow | Resize the focused pane |

### Make it yours

Settings (Ctrl+,) has a Layout and look section: show pane title bars only in split tabs, always or never; pick the accent color (purple, blue, pink, teal or orange); set how bright the panes you aren't typing in stay; turn the shared memory marker on or off; and choose whether memory connects on its own. Font, font size, the ghost logo and the GPU renderer are under Terminal.

![Settings with the Layout and look section](screenshots/layout-settings.png)

## Connect shared memory

Claude Code and Codex share one memory per project. You normally don't have to do anything:

1. **It connects on its own.** The first time you start Claude Code or Codex in a project, Baton links that project (a short block in `CLAUDE.md` and `AGENTS.md`) and, if needed, adds its memory server to Claude Code and Codex. It never links your home folder or a drive root.
2. **Or click once.** If something isn't connected, the status bar shows **+ Connect memory**, and so does each agent pane's title bar. Click it and Baton sets up whatever is missing.
3. **See that it worked.** The status bar turns to **Memory shared**, panes say **memory on** or **shared with Codex** (or Claude Code), and the project gets a small memory badge in the sidebar.
4. **Check the details.** Ctrl+Shift+M (or click Memory shared) opens the memory panel. Its card shows a check for Claude Code, Codex and the project, and a one-click Connect for anything missing.

Agents that were already running load the memory when you restart them. To stop the automatic part, untick "Connect memory on its own" in Settings, Layout and look. "Disconnect this project" in the memory panel removes the block from `CLAUDE.md` and `AGENTS.md`. `baton memory link` and `baton setup` do the same from the command line.

![Memory panel before connecting: Claude Code and Codex not set up yet, with a Connect memory button](screenshots/memory-connect.png)
*Not connected yet: the panes and the status bar say + Connect memory, and the panel shows what's missing.*

![Memory panel after connecting: checks for Claude Code, Codex and the project, panes saying shared with each other](screenshots/memory-connected.png)
*One click later: everything is checked, and the two agents on checkout-service say they share memory.*

## First run

The first time Baton opens, it looks for the Claude Code and Codex sessions already on your computer and shows what it found before you do anything else:

- How many sessions each agent has, in how many projects, and the folders they came from: `~/.claude` (or `CLAUDE_CONFIG_DIR`), `~/.config/claude` and `~/.codex` (or `CODEX_HOME`).
- Your most recent projects, each with **Resume last**, **+ Claude** and **+ Codex**, so you can go straight back to work.
- Whether `claude` and `codex` are on your PATH. If one is missing you get the install command to copy (`npm install -g @anthropic-ai/claude-code` or `npm install -g @openai/codex`). Baton never installs anything itself.
- Folders under your home where you keep code (`source/repos`, `Projects`, `code`, `GitHub` and the like) with how many git repos each holds. Tick one and every folder inside it shows up as a project, even before an agent has run there.
- **Connect shared memory and alerts to Claude Code and Codex**, ticked by default. It does what `baton setup` does (see below).

**Finish** saves your choices and opens the Projects view. **Skip** leaves everything as it is. Either way the screen doesn't come back on its own; run **Run setup again** from the command palette (Ctrl+Shift+P) to see it again.

The scan only reads folder listings and the start and end of each transcript, on your computer. It doesn't start either agent, doesn't read keys or credential files, and sends nothing anywhere. Sessions inside WSL are not scanned, since opening `\\wsl$` paths starts the distro.

## Parallel work with worktrees

Two agents in one folder will overwrite each other's edits. An isolated tab gives each task its own copy of the repo: a git worktree at `.baton/worktrees/<name>` on a new branch `baton/<name>`, made from your current commit.

- In the app, run **New isolated Claude tab…** or **New isolated Codex tab…** from the command palette (Ctrl+Shift+P) and give the task a short name. The tab opens in the new folder, and the folder shows up as its own project.
- When the work is merged, run **Archive this worktree** from a tab inside it. It removes the folder and keeps the branch. If there are uncommitted changes it tells you first.
- From the command line: `baton worktree new fix-login --agent claude`, `baton worktree list`, `baton worktree rm fix-login` (add `--force` to drop uncommitted changes).
- Files git does not track, like `.env`, are not in a new worktree. List the ones to copy in a `.worktreeinclude` file at the repo root, one pattern per line (`.env`, `config/*.local.json`, `secrets/`).
- Set `worktreeSetup` in settings (for example `npm install`) to run a command in each new worktree.

`.baton/worktrees/` is added to `.git/info/exclude`, so the worktrees never show up in `git status`.

## What is detected and what is estimated

| | How Baton knows | Accuracy |
|---|---|---|
| Codex usage % (5 hour and weekly) | Codex writes its own rate limit numbers into its session logs | Exact, as of the last Codex reply |
| Codex limit hit | The limit message in the terminal or the log | Exact |
| Claude Code limit hit | The limit message in the terminal or the transcript, including the reset time when shown | Exact |
| Claude Code usage % | Tokens used in the current 5 hour block, divided by a budget | **Estimate.** Claude Code does not report its remaining usage. Baton learns the budget from the token count at your last real limit hit, or you can set `claudeTokenBudget` in settings |

## Install and run on Windows

You need [Node.js 22 or newer](https://nodejs.org), Git, and at least one of Claude Code or Codex already installed and signed in.

```powershell
git clone https://github.com/SachchitBalamurugan/Baton.git
cd Baton
npm install
npm start
```

`npm start` builds and opens the app. To get the `baton` command everywhere:

```powershell
npm link
baton help
```

Run this once. It registers Baton's MCP server with Claude Code (`claude mcp add --scope user`), adds a `[mcp_servers.baton]` block to `~/.codex/config.toml`, adds SessionStart, SessionEnd, UserPromptSubmit, Notification and Stop hooks to `~/.claude/settings.json` (a copy of the old file is saved next to it as `settings.json.baton-backup`), turns on Codex's terminal notifications (`notifications = true` and `notification_method = "osc9"` under `[tui]`) unless you already set them, and writes the [slash commands](#slash-commands) to `~/.claude/commands/` and `~/.codex/prompts/`. Use `--dry-run` first to see exactly what it would change.

```powershell
baton setup --dry-run
baton setup
```

### Slash commands

`baton setup` adds a few commands so Claude Code and Codex can talk to each other. In Claude Code you type `/ask-codex`; in Codex, custom prompts live under `/prompts:`, so you type `/prompts:ask-claude`.

| Claude Code | Codex | What it does |
|---|---|---|
| `/ask-codex <question>` | `/prompts:ask-claude <question>` | Runs the other agent once in the same folder (`codex exec` read-only, or `claude -p` in plan mode) with a short note pointing at the shared memory, and brings its answer back. **This uses the other agent's usage.** |
| `/tell-codex <message>` | `/prompts:tell-claude <message>` | Leaves a message for the other agent. In Baton it shows as a banner on that agent's tab in the same project, with a **Send** button. Nothing is typed into an agent until you click it. |
| `/handoff-to-codex [reason]` | `/prompts:handoff-to-claude [reason]` | Writes a handoff brief to `.baton/handoffs/` and prints how to start the other agent on it. In Baton you also get a banner with a button to open the other agent on the brief. |
| `/share <note>` | `/prompts:share <note>` | Adds a note to the project's shared memory (`baton memory add`). |
| `/inbox` | `/prompts:inbox` | Prints and clears messages the other agent left for this one in this folder. |

Under the hood these run `baton ask`, `baton tell`, `baton handoff --offer`, `baton memory add` and `baton inbox`, which you can also run yourself. Messages wait in `~/.baton/inbox/<agent>.jsonl` until they are sent, dismissed or read with `baton inbox`.

Setup only writes a command file that is missing, or one it wrote before that you haven't edited (each file has a `baton:slash` marker with a hash of its text). A file you changed, or your own command with the same name, is left alone. Codex runs commands in its sandbox, so the first time Codex runs one of these it may ask you to let it run outside the sandbox, since they write to `~/.baton` and `ask` starts Claude Code. OpenAI now calls Codex custom prompts deprecated in favour of skills; they still work.

### Claude comes back after a restart

Close Baton with Claude Code running in a tab, and when Baton opens again that tab runs `claude --resume <id>` for the same conversation, in the same folder, with the flags it was started with (such as `--model opus`, `--permission-mode` or `--add-dir`). Flags that pick a session or a prompt are left out.

Agents run inside your shell (PowerShell, cmd, bash or zsh), so when you quit Claude or Codex you are at the shell prompt in the same folder, not looking at a dead tab. You can turn that off in settings.

This works for Claude you start by hand in a plain shell tab too. That part needs the hook from `baton setup`: Claude Code runs it when a session starts or ends, and it tells Baton which session is running in which tab. Outside Baton the hook does nothing. Codex has no such hook, so a Codex tab comes back only if Baton started it.

### Installer

`npm run dist:win` builds an NSIS installer and a portable .exe into `release/`. The GitHub Actions workflow builds the installer on every push and keeps it as a run artifact for 7 days, when the account has Actions storage left. The builds are not code signed yet, so Windows SmartScreen will warn on first run.

## Command line

```text
baton                      open the desktop app
baton projects             list projects
baton sessions [dir]       sessions for a project (--all, -a claude|codex, -n 20)
baton resume <id>          resume a session by id or unique prefix
baton last [claude|codex]  resume the newest session in this folder
baton new claude|codex|shell [dir] [prompt...]
baton memory               show project and global memory
baton memory add <text>    add a fact (--global, --tag x)
baton memory rm <id>
baton memory search <q>
baton memory link | unlink
baton usage                usage for both agents
baton worktree new <name> [--agent claude|codex]
baton worktree list | rm <name> [--force]
baton handoff [--from claude] [--reason ...] [--no-start] [--offer]
baton ask claude|codex <question>   ask the other agent once, read-only (uses its usage)
baton tell claude|codex <message>   leave a message for that agent's Baton tab
baton inbox [claude|codex]          print and clear messages for it here (--all, --keep)
baton setup [--dry-run]
baton mcp                  MCP server on stdio (agents start this)
```

Add `--json` to projects, sessions, memory, usage and inbox for scripts.

## Keyboard

| Keys | Action |
|---|---|
| Ctrl+Shift+O | Go to anything |
| Ctrl+Shift+P | Commands |
| Ctrl+Shift+T | New shell tab |
| Ctrl+Shift+W | Close pane (the last pane closes the tab) |
| Ctrl+Shift+D | Split pane right |
| Ctrl+Shift+E | Split pane down |
| Ctrl+Shift+A | Open the other agent beside this one |
| Ctrl+Alt+Arrow | Focus the pane in that direction |
| Ctrl+Alt+Shift+Arrow | Move the divider of this pane |
| Ctrl+Shift+Enter | Zoom this pane (toggle) |
| Ctrl+Shift+L | Layout: up to 4 terminals in this tab |
| Ctrl+Shift+H | Hand off to the other agent |
| Ctrl+Shift+M | Shared memory |
| Ctrl+Shift+F | Find in terminal |
| Ctrl+Shift+B | Toggle sidebar |
| Ctrl+Tab, Ctrl+1 to 9 | Switch tabs |
| Ctrl+= / Ctrl+- / Ctrl+0 | Bigger, smaller, reset text in this tab |
| Control+Alt+\` (anywhere) | Show or hide Baton |
| Ctrl+Shift+C / V | Copy / paste (Ctrl+C copies when text is selected) |
| Ctrl+, | Settings |

Plain Ctrl keys go to the terminal, so Claude Code, Codex and your shell keep all of theirs.

## Accounts and keys

Baton never asks for or stores API keys. It starts `claude` and `codex` as you would in a terminal, so each uses its own sign-in. It reads their local session files (`~/.claude/projects`, `~/.codex/sessions`, or `CLAUDE_CONFIG_DIR` and `CODEX_HOME`) and never changes them.

Settings live in `~/.baton/settings.json`.

## How it compares to Rex

Rex by Superlogical is a native terminal built for agent work. It is closed source, so nothing here comes from its code. Baton was built from Rex's public docs and site.

Matched: projects and persistent sessions, resuming Claude sessions (in the same tab after a restart, with their flags), a command palette and go to anything, per-tab agent status, a CLI with `--json`, restoring tabs on start.

Added or different:
- Works on Windows today (Rex's Windows app is in early access).
- Codex sessions sit next to Claude sessions and resume the same way.
- One shared memory for both agents, through MCP and `CLAUDE.md` / `AGENTS.md`, connected on its own and shown on each pane.
- Usage meters and limit detection, with a handoff brief when one agent runs out.
- Slash commands for the agents to ask, message and hand off to each other.

Rex has things Baton does not yet: its own status protocol for any tool, and remote servers.

## Develop

```powershell
npm run build     # TypeScript + renderer bundle
npm test          # unit tests (node:test)
npm run app       # run Electron on the last build
```

Code layout: `src/core` (sessions, usage, memory, handoff, launching), `src/cli`, `src/mcp`, `src/main` (Electron main and the pty manager), `src/preload`, `src/renderer` (UI).

## License

MIT, copyright 2026 Sachchit Balamurugan. See [LICENSE](LICENSE). Credits for Ghostty and xterm.js are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
