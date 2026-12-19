# GreatPing CLI

Get an alert on your phone or tablet when a coding agent on this computer needs
you. Install the [GreatPing app](https://greatping.com/) on your device and use
Node.js 22.20.0 or later on your computer.

```bash
npm i -g greatping
greatping login              # pair this computer (QR code or typed code)
greatping setup              # alerts for detected agent integrations
greatping status             # pairing, devices, pause, agents (--json available)
greatping doctor             # check pairing and agent integrations
greatping doctor --fix       # repair hooks, tools, plugins and skills that can be repaired
greatping doctor --report    # support report without names, paths or content
greatping pause 2h           # silence this computer on every device; resume with `greatping resume`
greatping project labels folder  # alerts name the project folder, e.g. "Codex · billing-api"
greatping project name "Client A" # call the current project something else (or: hide, reset, list)
greatping ask "Continue?" --choices Yes,No --timeout 5m  # add --allow-text to accept own words too
greatping notify "Build complete" --title CI
greatping run -- pnpm test   # run a command, get "pnpm test failed · Exit code 1 after 4m 12s" (--on-fail, --title)
greatping test               # send a test notification and check each device
greatping test --status <id> # check the same test again without sending another notification
greatping mcp                # five agent tools over MCP stdio
greatping uninstall --dry-run # preview removal without changes
greatping uninstall          # confirm and remove GreatPing
greatping logout
```

To pair without installing the CLI globally, run `npx greatping login`. This
saves the same pairing but does not set up automatic alerts. To turn those on
later, run `npm install -g greatping` and then `greatping setup` on the same
computer as the same OS user. You do not need to pair again.

`setup`, `hooks install` and `doctor --fix` do not write integrations from
a temporary package runner cache, including npm exec, pnpm dlx, Bun x and
Yarn dlx. Removals and explicit commands such as `npx greatping mcp` still
work. If npm's global directory is not writable on macOS or Linux, use
`npm install -g --prefix ~/.local greatping` and make sure `~/.local/bin`
is on your PATH.

From a checkout, use Node.js 24 LTS (24.11 or later), build with `pnpm -F greatping build` and run `node apps/cli/dist/index.js <command>`.

Every command has `--help`. `login` names the computer as the OS does (for example "Alex's MacBook Pro"; override with `--name`), prints a QR code and a manual code, and waits with a countdown. The QR code is sized to the terminal: full size when it fits, a compact half-height code in a standard 80×24 window, and only the typed code in a window too small for either, so the code and the typed code are visible together without scrolling. Without a terminal (a log or CI) it prints the compact code once and says how long the code stays valid. After pairing it lists the devices of the account it joined, so an approval that was not yours is noticed (`greatping logout` undoes it). Pairing proves trust, not delivery: `greatping test` checks each device. When an agent is installed but not alerting yet, an interactive `login` offers `setup`; non-interactive runs only print the hint and never change another tool's settings. The CLI saves its bearer credential under `~/.config/greatping/config.json` on macOS/Linux or `%APPDATA%\greatping\config.json` on Windows with user-only permissions.

The code has two halves, `ABCD-EFGH`. The first finds the pairing on the service; the second never leaves this computer and the phone it is typed or scanned into. The CLI and the phone run CPace (a password-authenticated key exchange) on it: when a phone enters the code, the CLI proves it knows the code, once, and the phone checks that proof before it signs anything, so a service in between cannot swap keys; a mistyped code ends the pairing on both sides with "The code did not match" and nothing is added. `login` then accepts only an approval that verifies against the version adding this computer, and revokes itself otherwise. Its final confirmation to the phone is saved before it is sent: if it does not get through, `login` exits `1`, `status` shows it as pending, and the next `greatping login` or hourly report sends the same confirmation without a new code. The computer's Ed25519 and X25519 keys and the latest account manifest it verified (the signed list of the account's devices and computers) are kept in the same user-only config file. `status` shows them as Keys; a computer paired before keys or by CLI 0.4 or earlier shows `none` until it is paired again (pairing v2 changed the manifest encoding). Hourly reports follow the manifest, verify every new version and report the version in use, so devices notice a version the service failed to deliver. The report is not signed and passes through the service, so a service that withholds newer versions on purpose is not detected yet: the computer keeps sealing to the members of the last version it was served, including a device removed after it. A device-signed head attestation is an open follow-up. Config writes use atomic replacement and a bounded cross-process ticket lock. Manifest refresh and final-confirmation acknowledgement re-read under that lock, verify the complete pairing identity, and preserve concurrent changes; manifest versions cannot move backwards. Logout and uninstall use the same boundary, so an older in-flight operation cannot restore or erase a replacement pairing. A dead writer is ignored by its unique ticket and a live writer is never forcibly displaced. The protocol is in `packages/protocol/src/crypto`; `@noble/curves` and `@noble/hashes` are runtime dependencies because the bundled protocol imports them.

## Windows, PowerShell and WSL

Use Node.js >=22.20 (Node 24 LTS is recommended). Install GreatPing in the same
environment as your agent. In PowerShell, `npm.cmd install -g greatping` and
`greatping.cmd login` also work when execution policy prevents npm's `.ps1`
launchers; changing the policy is unnecessary. In WSL, install Linux Node and
GreatPing inside the distribution and keep configuration in its Linux home,
not on `/mnt/c`. Windows and WSL have separate installations and pairings.
Use Node 22.20 or newer in the 22.x line on WSL 1. The official Linux Node 24
binary [fails to start on WSL 1](https://github.com/nodejs/node/issues/63735).
For Node 24, use WSL 2.

Windows private state uses an explicit current-user ACL before credential
access, including migration of existing `config.json` and `alerts.json` files.
ACL failures stop access. This requires built-in Windows PowerShell 5.1.
Codex hook invocations transport literal arguments in an encoded launcher and
start the child directly, so cmd metacharacters in paths cannot become commands.
`run` supports npm-style `.cmd` shims; NUL is rejected, and batch arguments with
line breaks are rejected rather than interpreted by a shell. Native executables
remain direct children; POSIX argument and process-group behavior is unchanged.

The archive CI covers Windows PowerShell 5.1/7 and Ubuntu 24.04 on WSL 2 with
Node 22.20 and 24, and Ubuntu 24.04 on WSL 1 with Node 22.20. It uses a
simulated phone and agent lifecycle fixtures.
Successful jobs do not establish real agent trust/activation, native Windows
console Ctrl+C behavior, or physical phone delivery. Inspect the exact candidate's
CI results before claiming those platform checks passed.

## Output contract

- stdout carries only results: the `ask` answer, `--json` objects, `--version`. Messages, spinners and prompts go to stderr, so `answer=$(greatping ask …)` works.
- Color is used sparingly and follows `NO_COLOR`, `FORCE_COLOR` and `--no-color`; it is off when stderr is not a terminal. Spinners and prompts appear only when stdin and stderr are terminals and `CI` is unset.
- The QR code holds `https://greatping.com/p#ABCDEFGH`: the phone's camera opens the app, or without it a page with the code; the code is in the fragment, which a browser never sends, and the link is short enough for the same 25 × 25 QR as before. In color the terminal QR code uses explicit black and white (full size: background-colored cells; compact: half blocks whose background fills any line spacing), so the theme does not invert it. Without color (`NO_COLOR`) the CLI never queries the terminal; it uses `COLORFGBG` when the terminal sets it, and then reverse video inks the right modules. With an unknown background it draws the code as CLI 0.5.2 on npm did (dark modules in the foreground color), which comes out inverted on a dark background, so the typed code is shown first. A log or pipe gets the same plain half blocks. Scannability was checked only by simulation: the rendered character grids were painted for a few light and dark themes, cell shapes and line spacings and decoded by two QR libraries. The color modes (full and compact) and reverse video (`NO_COLOR` with `COLORFGBG`) decoded with jsQR in every simulated case without extra line spacing and at about 20% spacing; ZXing missed about 0.1% of those, mostly geometry-specific, and compact codes miss more at 25% spacing or above. The plain half blocks used for an unknown background, logs and pipes decoded only without extra line spacing: at about 20% spacing or more, both decoders failed in nearly every case, because the gaps between rows split the modules. The plain code also reads inverted on a dark background. No phone camera or the app's own scanner was used; the typed code always works.
- Exit codes: `0` success, `1` error (including "not paired" for `status`), `2` the question or pairing code ended without an answer (expired, cancelled or resolved), `3` an answer arrived that could not be verified (not signed by a device of the account, not for this question, or not one of its choices); the question is withdrawn and nothing is printed to stdout, `130`/`143` interrupted. On those signals `ask` withdraws the question from the phone, unless the service has already handed it the answer: then the signal does not stop the answer's verification (which may wait a few seconds for a device linked since the question was sent), and a verified answer is printed with exit code `0` even though the signal arrived first. A question the phone answered before the withdrawal reached the service ends `answered` without an answer (nothing is printed) and exits `130`/`143`.
- `ask` waits on a WebSocket and checks the HTTP state after disconnects, so an answer that arrives before the connection is still observed.
- `ask` clears its waiting line before printing the answer or final status. JSON has no spinner; narrow terminals shorten the waiting label instead of wrapping it.
- `notify` immediately shows a sending indicator in interactive terminals and clears it before acceptance, a paused-alert warning or an error. JSON, redirected output, CI and dumb terminals have no animation. Interruption restores the terminal and returns `130`/`143`; check the app because an interrupted send may already have been accepted. Acceptance does not confirm delivery to a device.
- Normal command output identifies the GreatPing service without printing its address. `doctor --verbose` includes the address for troubleshooting; `status --json` retains its existing `server` field for script compatibility.

## Update notices

Run `greatping update --check` (or `greatping update`) to check npm now and see
the installed/latest versions and the update command for this installation.
`--json` returns the same information without animation or other output.
Explicit checks bypass the cache and notifier opt-out. `--json` reports `status`
as `outdated`, `current`, `ahead` (an unreleased build or a version npm has not
published) or `unknown`, beside `updateAvailable`. A failed lookup, or a
version that is not SemVer, exits with `1` and reports availability as unknown;
it does not claim you are current.

Interactive commands check npm's `latest` tag in a detached process, at most once
per hour. Help, bare startup and version commands can wait up to 800 ms for that
worker; other commands never wait for it. Versions compare by SemVer, so an
unreleased build labeled `0.5.4-main.g084f975` is ahead of 0.5.3 and behind npm's
0.5.4. A newer stable version produces a short notice on stderr **after** the
result. `--version` keeps stdout as the version
alone; redirected version output has no notice. GreatPing never installs updates
automatically. If the background lookup finishes later, the next interactive
command shows the notice.

The check has a three-second HTTP timeout and a five-second total lifetime. A
failed automatic attempt is silent and waits at least 15 minutes before retrying. The cache
(`update-check.json` beside the CLI config) is written atomically with user-only
permissions; results older than seven days are not advertised. Only the public
package tag is requested from `registry.npmjs.org`, without pairing credentials,
npm credentials or project information. HTTP redirects are refused.

Checks and notices are disabled for redirected output, JSON, CI, dumb terminals,
hooks, MCP and uninstall. Use `--no-update-check` or
`NO_UPDATE_NOTIFIER=1` to disable them for other commands. Color settings apply to
the notice too. `uninstall` removes the update cache with the other local state.

Installation detection uses the running package and filesystem ownership evidence,
not merely the presence of a manager on PATH. It recognizes npm global prefixes,
Vite+ recorded packages and shims, pnpm global layouts, Yarn Classic globals,
Bun's global store and Volta package images. nvm/fnm/asdf-managed Node runtimes
use the owning package manager; npm update instructions pin the existing prefix
so a different runtime cannot receive the update by accident. Unknown/custom
layouts and source checkouts get a manual instruction. `doctor --verbose` shows
the detected manager, package location, stable launcher and update command.

When the service rejects an unsupported CLI with `client_outdated`, the CLI
uses the same installation-specific update instructions, even if an older
server message prescribes npm. This required-upgrade error does not query npm
and remains actionable with automatic checks disabled. It means the service
cannot accept this client's protocol, independently of npm update availability.

For Vite+ installations use `vp install -g greatping@latest`. Its global store
is separate from npm's globals, even when npm itself runs through Vite+.
Hooks and MCP use the verified Vite+ shim, which survives package/Node upgrades.
Bare startup uses the saved pairing only for the next-step hint; `status` performs
the server check. A saved credential is not presented as a verified live session.

After `login`, `status`, `setup` and `doctor`, and periodically from hooks, the CLI reports its OS, architecture, CLI version and configured agents. It reports the integration type (hooks, plugin or adapter), alert coverage, MCP health, skill, disabled state, last hook run and latest alert attempt. An accepted alert is not proof of phone delivery. Installed agents that are not configured are reported separately. Leftover directories and caches alone report nothing. Reports never include paths, user names, addresses or hardware identifiers. A computer cannot rename itself or change which devices it alerts, but it can pause its alerts.

## Agents

CLI 0.4.0 adds native OpenCode/Pi integrations; 0.3.3 and earlier lack them.
Use `setup opencode --yes` or `setup pi --yes`, then restart the host (with
OpenCode 2 also `opencode service restart`). Adapters, tools and the canonical
skill are bundled in the CLI and installed locally. One OpenCode adapter serves
OpenCode 1.x (>=1.18.34) and OpenCode 2 (>=2.4.0).
OpenCode covers native questions, permissions and completed root responses;
prompts that `opencode run` or an auto-accept mode answers at once never alert;
Pi covers extension UI dialogs and settled responses, with five native tools.
Both reuse the same CLI pairing and transport. Completion defaults on; use
`--no-finished` to disable it. `doctor`, `status --json` and `setup HOST --remove`
understand their owned packages and preserve edited files. See the
[native adapter guide](https://github.com/nobottomline/greatping/blob/main/plugins/native-adapters.md)
for tested host versions, source prerequisites, platform limits and distribution.


`greatping setup` first lets you choose the agents to configure. Unselected
agents keep their existing settings. An explicit target (`setup claude`,
`setup opencode` and so on) skips this selection. The next screen reviews one
plan: each agent has its notification coverage and a change mark (`+` set up,
`~` change, `−` turn off, `✔` no change, `○` skipped, `✖` needs attention).
Select an agent to edit only its settings; **Choose agents** changes the scope.
Project names and the optional **Skill for other agents** installer have separate
entries. **Apply** makes the reviewed changes; **Cancel** or Escape writes
nothing. Escape from an agent's settings discards that screen's edits and
returns to review. Space toggles choices; Enter continues. Clack handles
wrapping, scrolling and resizing, and every review row remains reachable in a
short terminal. Ctrl+C returns 130; SIGTERM returns 143. Human output stays on
stderr, including when stdout is piped.

Previewing a paired computer reads its project-label setting without updating
local caches, reporting the machine or fetching queued project commands. Existing
integration conflicts are shown before Apply; a plugin is not ready merely
because its preferences exist. After applying, setup reports each operation
and the required restart, hook trust or pairing actions once. Configuration
saved is not a phone-delivery check. Choices reflect installed settings;
all-off choices persist and unrelated agent hooks are preserved.

The skill is part of the same plan. Each agent set up directly gets the copy
bundled with this CLI: Claude Code in `~/.claude/skills/greatping`, Codex and
Gemini CLI in one shared `~/.agents/skills/greatping` (also read by other agents
that use `~/.agents`; removing one of the two keeps it while the other is set up),
Qwen Code in `$QWEN_HOME/skills/greatping` (default `~/.qwen`), Copilot CLI
in `$COPILOT_HOME/skills/greatping` (default `~/.copilot`) and Antigravity in
`~/.gemini/config/skills/greatping` (read by its App and CLI; the CLI lists it
once although it also reads `~/.agents`);
plugins and native adapters carry their own. It is installed offline, included
until you turn it off once, and removed when you turn off a copy GreatPing
installed. **Install the skill with npx skills** hands any other agent to
`npx skills@1.7.0 add nobottomline/greatping --skill greatping --global`, whose
installer knows their paths and keeps its own prompts; npm's runner fetch is
accepted automatically and its output goes to stderr. `--no-skill` leaves direct
skill settings and the npx installer out of the plan; packaged integrations
retain their bundled skill. A failed installer keeps the applied alert settings.

Without a terminal, or with `--yes`, setup builds the same plan with the same
rules: existing choices are kept unless a flag changes them (`--yes` only skips
the confirmation), and it does not run npx. Without `--yes` it prints the plan
and exits `1` without changes. Conflicting flags (`--finished --no-finished`,
`--migrate --remove`) and a second agent argument are refused first. Every
agent is then checked before anything is written. State that writing would
damage or must not be guessed about (unreadable hook settings, adapter files
edited since GreatPing installed them, a Copilot CLI hook file or an
Antigravity plugin folder edited since GreatPing wrote it, an unreadable or
conflicting plugin) and
any problem of an agent named on the command line stop the whole plan with exit
`1` and "no settings were changed". Agents with only local traces are listed but left unselected, including with
`--yes`. Select one in the review or name it explicitly to configure it. Setup
refuses to create settings for agents with no evidence, and skips unsupported
versions in a bulk plan without failing it. Without the `codex` command (the
desktop app alone), Codex still gets its hooks and the skill (a `~/.codex`
folder alone is only a trace and is set up only when named); only the MCP tools are left out, with a warning and exit `1` until you
either install the Codex CLI or accept it with `greatping setup codex --no-mcp
--yes`. `--no-mcp` is saved like `--no-finished` (and removes tools that are
registered); `--mcp` adds them again. Without the `codex` command, removal
edits `config.toml` itself: it takes out only GreatPing's `[mcp_servers.greatping]`
table, keeps every other line and comment (including comments that introduce
the next table) and the file's exact permissions, and refuses (leaving the file
as it was) unless the result parses to the same settings without GreatPing's
entry. Every settings write GreatPing makes checks right before replacing the
file that it is still the version it read; if the agent changed it meanwhile,
nothing is written (the Codex removal starts over from the new content).
A missing component counts as your choice only when a saved preference
recorded it, so a skill installed with npx skills does not turn Codex alerts
off. Choices given on the command line with `--yes` are saved even when the
files already match them, and so are the choices confirmed with **Done** in the
interactive review; without `--yes`, and on Cancel or Escape, nothing is
written. OpenCode versions are read from `opencode --version`
(`1.19.6` or `opencode v2.4.1`) when the command is available.

Setup identifies installed agents by executables on `PATH` or in known bin
directories (such as Homebrew's or `~/.local/bin`), or by supported macOS
app bundles. It preselects installed agents and existing GreatPing setups.
Home directories, state, logs, runtime caches downloaded by another app and
GreatPing's own files do not prove installation. Gemini CLI's own files can
count as traces, but a `~/.gemini` directory used only by Antigravity does not.

A bundled copy that nobody edited is updated to this CLI's skill: setup shows
**update available**, `doctor` reports it and `doctor --fix` applies it, and
`login` offers it. Edited copies, skills installed another way and `npx skills`
installs are left as they are; update the last with
`npx skills update greatping --global`.

Updates require a matching ownership fingerprint or an unchanged recognized legacy bundled copy. A journal entry without a fingerprint does not authorize overwriting edits. Symlinked skill files and unrecorded copies matching the current version are left to their installer.

Agent behavior:

- **Claude Code**: hooks alert when it asks a question, needs a permission (not when auto mode decides) or an MCP server asks for input, and resolve the alert when the prompt closes, the user types, or the turn ends. `--finished` also alerts when a CLI or SDK turn finishes.
- **Codex**: hooks alert when it finishes a turn and waits for you, and, with those alerts on, when its question tool (`request_user_input`, in Plan mode or with its feature flag) asks you something; they resolve when you reply, answer or press Esc (`Interrupt`). Native approvals do not alert. Trust new or changed hooks once in `/hooks` before Codex runs them. `setup` also registers the MCP tools through `codex mcp add`, because the Codex sandbox usually blocks network access for shell commands.
- **Antigravity** (App, `agy` CLI and IDE): a plugin folder GreatPing owns, `~/.gemini/config/plugins/greatping` (`plugin.json`, `hooks.json`). The `agy` CLI loads it enabled without an install step (verified with 1.5.17); the App reads the same folder but may ask you to review the plugin's permissions before turning it on (not tested). It alerts when Antigravity asks a question (`ask_question`) or requests more permissions (`ask_permission`), resolved by the same call's `PostToolUse` or the next model call, and at the end of a turn (`Stop`; `--finished`, on by default): finished, or an error alert when the turn failed; nothing when the user cancelled it or background tasks are still running. A turn's alert waits 2.5 s: a continuation another Stop hook asks for within that time replaces the early alert, a slower one may notify twice (the next model call closes the early alert). Antigravity runs no hook for a tool approval, so approvals do not alert. Its hooks run inside the agent loop and it reads a `PreToolUse` hook's output as a decision (`{}`, any failure and a hook killed at its timeout deny the call): the installed command prints nothing and always exits 0 within about 4 s, running GreatPing in the background with the hook's input in a process group of its own (where the shell allows) and killing that group and the launcher's process tree past the deadline without waiting (`sh -c`; on Windows cmd.exe with `& exit /b 0`, unbounded), and the handler hands each event to a detached copy dated by the hook's start. Hooks and the MCP entry start Node itself by an absolute, version-independent path with the CLI's script (never a link that finds Node through `PATH`, nor a version manager's shim; a real binary in nvm's tree is the last resort, tied to its version, which doctor reports with advice instead of repairing in a loop), because the App started from the Dock gets launchd's `PATH`; `doctor` checks them with that `PATH` from the folder the App uses, and runs only an MCP entry GreatPing added. An edited plugin folder is never overwritten or deleted; one turned off in Antigravity is reported, never turned back on. `setup` also adds GreatPing's server to `~/.gemini/config/mcp_config.json`, never replacing a `greatping` server you added yourself. Removal never asks `npx skills` to remove Antigravity's copy.
- **Gemini CLI**: for users who still have Gemini CLI access ([Google’s transition to Antigravity](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)). Hooks in `~/.gemini/settings.json` (`$GEMINI_CLI_HOME/.gemini` when set) alert when it asks for approval or asks a question with `ask_user` (its `Notification` hook, interactive sessions only), resolve when a tool call completes (`AfterTool`), the user sends a prompt or the session ends, and alert on finished turns (`AfterAgent`, on by default). Gemini waits for every hook, so, as for Qwen Code and Copilot CLI, the handler hands each event to a detached copy of itself and returns at once; the installed command fails open, since Gemini denies an event on exit codes other than 0 and 1. Gemini runs hooks and MCP servers only in trusted folders; `doctor` reports hooks turned off in its `/hooks` or by `hooksConfig.enabled`. `setup` also adds the MCP server as `mcpServers.greatping` in the same file, never replacing a `greatping` entry GreatPing did not record.
- **Comments**: Gemini CLI's and Qwen Code's settings and Antigravity's `mcp_config.json` are read with comments and trailing commas, as those agents read them (Microsoft's `jsonc-parser`), and GreatPing edits only the text of its own hook handlers and MCP entry there (with the comma that separates them), keeping comments, formatting and the user's entries byte for byte. Each edit is parsed again and must make exactly the intended change, or nothing is written; a file the agent could not read, or one that names a key twice on the way to GreatPing's entry, is refused.
- **Qwen Code**: hooks in `~/.qwen/settings.json` (`$QWEN_HOME`) alert when it shows a permission or question dialog (not when rules, auto modes or a `-p` run decide) and resolve it when the call runs, fails or is denied, the user types, or the turn ends; `--finished` (on by default) alerts at the end of a turn. `setup` also adds GreatPing's server to `mcpServers` there.
- **Copilot CLI**: a hook file GreatPing owns, `~/.copilot/hooks/greatping.json` (`$COPILOT_HOME`), alerts on permission prompts and MCP forms and resolves them on the session's next tool result, message or turn end; `--finished` (on by default) alerts at the end of a turn. An edited file is never overwritten or deleted. `setup` also adds GreatPing's server to `mcp-config.json`, never replacing a `greatping` server you added yourself.
- **Additional hosts (0.6 profile registry)**: `setup`, `doctor`, `status` and `hooks` also cover Devin (`devin`), Kimi Code (`kimi-code`), Mistral Vibe (`vibe`), Junie CLI (`junie`), CodeBuddy (`codebuddy`), Qoder (`qoder`), TRAE CLI (`trae-cli`), ZCode (`zcode`), Factory Droid (`droid`), Crush (`crush`), Kilo (`kilo`) and DeepSeek Harness (`deepseek-harness`).
- **All of them**: the GreatPing skill (`skills/greatping/SKILL.md`, also installable with `npx skills add nobottomline/greatping`), so "ping me when the deploy is done" or "no pings for an hour" work in plain words.

Alerts say who waits and why, never what about: the hook sends the agent, the reason (permission, question, input, finished) and opaque hashes of the chat session and prompt; nothing from a prompt leaves the computer, and GreatPing never answers a prompt. Attention hooks run in the background and fail silently. Stop and SessionEnd hooks finish before host teardown with bounded network timeouts. If a dated close fails with a transient error, the CLI queues the closing intent in `pending-closes.json` (preserving its original `before` timestamp) and flushes it on subsequent hooks so a resolved prompt does not stay open on your devices. Qwen Code, Copilot CLI, Gemini CLI and Antigravity wait for their hooks, so there `greatping hook` hands each event to a detached copy of itself and exits at once; it never prints anything (Qwen passes hook output to the model, Antigravity reads it as a decision). An alert waits for the computer's presence delay (30 s by default, set in the app) unless nobody is at the computer: no input for two minutes, the screen locked, another user's session on the screen, or a Mac's lid closed while it stays awake. A prompt answered at the keyboard never reaches your devices. Presence is read on macOS and on Linux (GNOME, X11, and the lock elsewhere through logind); on Windows the alert always waits the delay. `GREATPING_DISABLE=1` silences hooks for one shell or session. `setup --remove` removes agent integrations while keeping this computer paired; `hooks install|uninstall [agent]` manages only the hooks for any supported hook host.

### Long commands

`greatping run -- <command> [args…]` runs a command in the current terminal (stdin, stdout and stderr stay attached) and sends one alert when it ends: "pnpm test succeeded · Finished in 4m 12s" or "pnpm test failed · Exit code 1 after 4m 12s". The alert names the program and, for known task runners (npm, pnpm, yarn, bun, make, cargo, go, docker and similar), a lowercase task word; every other argument stays on the computer, since it can hold tokens, paths or private names. `--title` names it yourself, `--on-fail` alerts only on failure. It exits with the command's code (127 when it cannot start), so it works in scripts; an interrupted command (Ctrl+C, SIGTERM) alerts nobody. Wrapper interruption suppresses completion even when a child handles the signal by exiting successfully. On POSIX, a command with non-TTY stdin owns an isolated process group, so cancellation also cleans up its descendants; a command with TTY stdin remains in the terminal group to preserve interactive input and job control. In that attached mode, terminal Ctrl+C delivers SIGINT directly to the child; the wrapper records interruption without relaying another SIGINT, preserving graceful handlers that treat a second interrupt as a forced exit. Node cannot distinguish a terminal signal from a PID-only signal: SIGINT addressed only to the TTY wrapper therefore stops its child through the five-second forced-shutdown fallback, rather than immediate graceful forwarding. TTY SIGTERM and non-TTY process-group signals are forwarded immediately. The wrapper listens for these signals before it starts the command, so one that arrives as the command starts is never lost. Cancellation allows five seconds for shutdown, then forces termination; a second interrupt forces termination immediately. Windows uses `%SystemRoot%\System32\taskkill.exe /PID <owned-child> /T /F` for its child tree. A failed alert, for example when the computer is not paired, is a warning and never changes the exit code. Native executables run directly; Windows batch launchers use an escaped cmd adapter. Choose a shell explicitly for pipelines, for example `greatping run -- sh -c "…"` on POSIX or `greatping run -- cmd.exe /d /c "…"` on Windows.

### Test notifications

`greatping test` sends one notification to each device except those set to Off for this computer or without notifications set up. It waits up to 30 seconds for Apple or Google to respond. **Accepted** means the push service took the notification. Check the device to see whether it appeared. If the service refused it, the result gives the reason and what to do next.

If any result is **pending**, run the printed `greatping test --status <id>` command on the same computer. It checks once without sending another notification. Once the service returns a test ID, a lost connection or Ctrl+C keeps that ID available for another check. Running `greatping test` on its own starts a new test. You can also test one device in the app under Settings › Devices › Send Test Notification.

Both commands exit 0 if Apple or Google accepted at least one notification. They exit 1 if none has been accepted, including when all results are still pending. Use `--json` for the test `id`, `createdAt`, `pending` and `devices`. While any device has status `sending`, `pending` is true even if another device already has status `accepted`.

### Project labels

`greatping project` lists the available actions and the cached computer-wide
setting. Use `greatping project show` for the current project's label, or
`greatping project --help` for command descriptions. `greatping project --json`
keeps the same settings output as `greatping project show --json` for scripts.

Alerts can name the project an agent works in: "Codex · billing-api". The label is the folder name of the git repository root, or a name you choose; never a path. Linked worktrees (`git worktree add`, including a `.bare` repository with a `.git` file beside it) count as their repository: they share its label, its overrides and its opaque project key, so a task's worktree folder name is never sent. A submodule is its own project. Labels are off until you turn them on in `setup` (**Project names › Show project folder names**), with `greatping project labels folder`, or on the computer's screen in the app; `hidden` turns them off and the server then drops any label. Per project, from its directory: `greatping project name "Client A"` sends that name instead (for a folder under NDA, two clones with the same name, or a generic `app` folder), `greatping project hide` sends none, `greatping project reset` returns to the computer's setting (run from a worktree, these apply to the whole repository; a Hide set on a worktree before still hides it until `name` or `reset` there) and `greatping project list` shows the overrides. Overrides and the cached mode live in `alerts.json` next to the config, with the secret that keys the opaque ids. A device can also keep project names off its Lock Screen (Settings › Project Names); the app always shows them. Labels are deleted with the alert's text 7 or 30 days after it finishes: the history length set for the account when the alert was created (30 days needs longer history to be available then), and a later change never shortens or extends an existing alert's period.

`greatping doctor` lists installed agents and existing GreatPing setups. It probes installed hooks, reports broken, outdated or never-run hooks, and identifies GreatPing setups whose host executable or app is missing. Use `greatping setup <agent> --remove` or the host's plugin manager to remove an unused setup. `doctor --fix` repairs supported problems without removing those setups.

If doctor reports a launcher in a package runner's cache, run `npm install -g
greatping` and then `greatping doctor --fix`. The installed CLI repairs its
hooks, plugin and adapter launchers, and recorded MCP entries without
changing pairing or taking over a manually configured server.

### Advanced hook management

Use `greatping setup` for normal agent configuration. `greatping hooks` is a
supported advanced command for scripts and for changing hooks independently of
MCP tools and skills:

```sh
greatping hooks status
greatping hooks install claude --finished
greatping hooks uninstall codex
greatping hooks --help
```

Without an action, it shows the current integration status. Omit the agent to
install or remove hooks for all detected agents. `--finished` and `--no-finished`
control the turn-end alerts of Claude Code, Gemini CLI, Qwen Code, Copilot CLI
and Antigravity; Codex hooks include turn-end alerts.
Removing hooks preserves pairing, MCP tools, skills and unrelated agent hooks.
Use `greatping doctor` to test the installed handlers and `doctor --fix` to repair
outdated launchers. `greatping hook` (singular) is an internal event handler called
by agents, not a command to run manually.

Hooks remain the event mechanism for Claude Code, Codex, Antigravity, Gemini CLI, Qwen Code and Copilot CLI. Native
plugins package them with MCP and the skill, using the installed CLI. Migrate to
one integration owner per host through the owning installers. See
**Agent plugin packages** below.

## MCP tools

`greatping mcp` starts a local stdio server. Pair first with `greatping login`
(or `npx greatping login` for an npx-based client) as the same OS user who runs
the client. Use command `greatping` with argument `mcp` for an installed CLI,
or command `npx` with arguments `-y`, `greatping@0.6.0`, `mcp` for this release.
`greatping setup codex` registers the server automatically. The CLI and MCP
share the same operations and validation.

| Tool | Inputs | Result |
|---|---|---|
| `notify` | Optional `message`, `title` | `requestId`, `status: accepted` or `paused` |
| `ask_user` | `question`, optional `choices`, `allowText` (default true), `timeoutSeconds` (10–86400; default 1800) | `requestId`, `status`, `paused`, optional `answer` |
| `get_status` | None | `paired`, `connection`, `pairingProblem`, `alertsPausedUntil`, `deviceCount`, `integrations`, `plugins` |
| `pause_alerts` | `durationSeconds` (60–604800; default 3600) | `alertsPausedUntil` |
| `resume_alerts` | None | `alertsPausedUntil: null` |

Results include both text and structured content with output schemas. Operation
errors return `isError: true` and `{status: "error", code, message}`. Invalid input
is rejected by MCP before the operation runs. The tools declare read-only and
idempotency annotations; those are client hints, not authorization.

CLI and MCP `notify` report `Notification queued.` when alerts are active. The JSON status stays
`accepted`: GreatPing queued the notification, without confirming device delivery.
`paused` means the request is listed in the app without a push. Questions distinguish
`answered`, `expired`, `cancelled` and `resolved`. Each `ask` / `ask_user` call generates an opaque `idempotencyKey` so retries reuse the same request and cancelling a running question withdraws it either by its server ID or, if cancelled before the create response returns, via `POST /v1/requests/cancel-by-key` (which also records a 24-hour tombstone so a late create cannot open the cancelled question); failed withdrawal is an error, never a claim of success.
The WebSocket is closed and the polling loop stops on cancellation. Native adapters keep the local MCP connection open until the CLI acknowledges that exact tool request after cleanup. This opt-in acknowledgement is separate from the cancelled MCP response, which the SDK suppresses. Withdrawal failures are reported as unconfirmed. Before attempting withdrawal, the CLI saves only that cancelled question's opaque ID (or `idempotencyKey`) and expiry in its existing private config. The next `notify`, `ask`, `pause`, or `resume` CLI/MCP operation retries one queued cancellation with a 1.5-second network limit; failures rotate to the back of the queue, while status remains read only. Live questions without a cancellation intent are never enumerated or withdrawn. A final server state, acknowledged cancellation, missing request, or its recorded expiry clears recovery; offline/provider failures retain it. Pairing guards prevent old recovery from modifying a replacement pairing. Logout or successful uninstall removes recovery with the credential. If saving recovery fails, HTTP withdrawal is still attempted and the local failure is reported. Outbox config-lock waits are limited to 500 ms each, so persistence, the 3-second initial withdrawal, and acknowledgement cleanup add at most four seconds once the ID is known; the native adapter's total cancellation bound remains 25 seconds. Older CLIs still receive standard MCP cancellation; a bounded fallback allows the known creation and withdrawal budgets, then reports unconfirmed cleanup instead of claiming that the question was withdrawn.

`get_status` is read only: it does not refresh the machine report, modify files,
send alerts, or expose the credential, account ID, machine name or device names.
Connections are `unpaired`, `connected`, `revoked`, or `unreachable`; pause and
device count are unknown (`null`) when the service cannot be checked.

Use pause/resume only at the user's request. Installed hooks already alert for
native questions and permissions: do not duplicate them with `notify`.
`ask_user` is a separate phone question and cannot approve a native host prompt.
Pairing, installation, repair and removal stay in the CLI.

`greatping notify --json` returns the same notice result. `greatping ask --json`
keeps `requestId` and `answer` and adds `status` and `paused`; terminal states
without an answer also have a JSON result. `answer` is present only when it was
verified: `"status": "answered"` without it happens only when `ask` was
interrupted and the phone had answered before the withdrawal reached the
service (exit code `130`/`143`). Commas work inside MCP choice strings;
the CLI's `--choices` remains a comma-separated list.

A question with choices accepts only one of them unless the user's own words
are allowed. MCP `ask_user` allows them by default, since agents offer choices
as suggestions; pass `allowText: false` when the answer must be a choice.
`greatping ask` is strict for scripts; `--allow-text` opts in. A question
without choices always takes the user's words. On the phone, a yes/no question
gets Yes and No buttons in the notification, plus Reply when own words are
allowed; other choices open the app.

## Removal

```sh
greatping uninstall --dry-run         # inspect; no writes, network or managers
greatping uninstall                   # show the plan and ask for confirmation
greatping uninstall --yes --json      # confirmed automation; structured report
```

Full removal cleans detected GreatPing hooks, user-level MCP registrations,
bundled skills, global skills installed from `nobottomline/greatping` through
`npx skills`, unchanged recorded backups, and GreatPing's credential and local
state. It revokes the computer on the server. Account deletion is a separate
operation in the app. Existing host sessions may retain loaded hooks or MCP
connections; restart them after removing their integration.

A recognized global installation is removed through its owning manager at the
end, after a read-only ownership preflight. npm targets the exact installed
prefix; Vite+ uses `vp uninstall -g greatping`; pnpm, Yarn Classic, Bun and Volta
use their own global removal commands. A missing manager or mismatched ownership
stops before server revocation or local cleanup. The ownership journal survives
a package-removal failure so cleanup can be retried. Checkouts, linked development
packages and unverified installations are preserved with a manual instruction.
No source checkout is deleted. Native Windows manager removal is separate from
the Windows archive qualification, which checks installation and offline commands.

Setup records owned components in `installation.json` under GreatPing's config
directory. The journal contains paths, invocation identities and hashes, never
credential contents or original settings. Removal rereads host settings, edits
only GreatPing entries, preserves foreign entries, and never restores an old
backup over newer settings. Modified skills or backups and unknown ownership
are reported and preserved. A legacy bundled skill is removable only when its
content matches a known release and contains no added files. Legacy unjournaled
backups are preserved. Global skills are removed through the pinned skills
manager so its links and lock records stay consistent; shared skills may remain
when removing setup for only one agent.

Partial failures return exit code 1 and individual results. The credential,
journal and runtime state are retained until integration cleanup, revocation
and backup removal have succeeded, allowing a retry. Completed steps are safe
to repeat. Local cleanup failures prevent package removal; package removal
failures are also reported rather than hidden.

If the service is unavailable, retry later. To explicitly remove local data
without server revocation, use `greatping uninstall --local-only`; its warning
and JSON result identify the skipped revocation. Unpair the computer separately
in the app. Successful local cleanup includes `alerts.json`, which stores the opaque-ID secret, recent project paths, and local name/hide overrides. Failed integration cleanup or server revocation retains that state for recovery. `--dry-run` never invokes a package manager or the API.

`greatping setup <agent> --remove` removes integrations only, keeping
pairing and the CLI. `greatping logout` unpairs without removing integrations.
Both commands are distinct from full uninstall.

## Agent plugin packages

`plugins/{claude,codex}/greatping` contain native packages with hooks,
MCP and generated copies of `skills/greatping/SKILL.md`. They use this installed
CLI (>=0.4.0 and <2.0.0) through a saved stable launcher; no hook runs `npx` or
downloads a runtime. Pairing and client logic stay here. See the
[plugin guide](../../plugins/README.md) for configure/check, migration and removal.

CLI 0.4.0 detects native user-level plugin registrations. `greatping setup
claude|codex` configures an installed plugin without cache-path commands or duplicate
hooks/MCP/skills. `--migrate` preserves preferences before removing owned direct
integrations. `doctor --fix` repairs the plugin launcher without restoring direct
hooks; disabled plugins remain disabled. `status --json` and MCP `get_status`
include local plugin state and conflicts. Configuration does not prove hook trust
or delivery; Codex still requires review in `/hooks`. This onboarding requires CLI >=0.4.0. Unknown inventory schemas/scopes are reported
conservatively; inspect the native manager rather than guessing cache paths. Remove native packages through the host manager
before full CLI uninstall. The independent `npx skills` channel remains available.

The local Cursor IDE plugin and OpenCode/Pi adapters are bundled with the CLI. The
shared client retains credentials, encrypted transport and event ownership; host
packages delegate through stable launchers. See the host guides for coverage.

## Encryption

What this computer sends as content is sealed to the devices of its account:
the text, title and choices of `ask` and `notify` (and their MCP tools), and
project names. Each request is encrypted once, its key wrapped with HPKE
(RFC 9180: X25519, HKDF-SHA256, ChaCha20-Poly1305) for every device in the
account manifest this computer verified, and signed with the computer's key.
The service stores and forwards the sealed content without holding any key to open it; it still sees routing
metadata: which agent, why it waits, opaque thread and project ids, times.

An answer counts only if a device of the account signed it, for this very
question, and it is one of the choices or allowed text; anything else is
refused (exit code `3`, an MCP tool error) and the question is withdrawn.
Renaming or hiding a project in the app reaches this computer as a signed
command and changes its local `greatping project` settings. The CLI saves
pending changes, still sealed, in `project-commands/` next to the config
before confirming receipt. If interrupted, it retries on the next alert
or computer report. The service keeps unconfirmed changes for up to seven
days.

A computer paired before encryption has no keys: run `greatping logout`, then
`greatping login`.

## Hosted service

The CLI connects automatically to the GreatPing service. There is no server URL
option or environment override. The built-in origin is defined once by
`SERVICE_ORIGIN` in `@greatping/protocol` and targets the production service.
Mobile store builds use the same origin; internal development and preview app
profiles select their backend at build time. Use an app build targeting the same
backend when running `login`.

An existing pairing keeps its credential bound to the server that issued it.
Credentials from another or unknown environment are rejected locally; they are
never silently sent to this release's service. Run `logout`, then `login` to pair
again when moving between environments. Editing the saved server cannot redirect
a credential to an arbitrary host, and HTTP redirects are refused.

The service address is public information, not a credential. Access to account
data and sending alerts require individual, revocable device or computer tokens.
An installed CLI does not grant access to another account. The service and mobile
apps are not included in this open-source distribution. Set `GREATPING_DEBUG=1`
to print unexpected-error stack traces.

## CLI verification

Run `pnpm -F greatping typecheck`, `pnpm -F greatping test` (Node.js 24 for the
source loader), `pnpm -F greatping build`, and `pnpm -F greatping test:interactive`
(Python 3 on macOS/Linux). The PTY smoke suite exercises the built executable in
an isolated temporary home, including the agent selection, per-agent review, color,
cancel/signals, repeat setup, a short terminal, all-off preferences and the npx
handoff. Its
Codex and npx fixtures never contact the hosted service or install real skills.
`pnpm -F greatping test:package` builds and installs an npm archive outside the
workspace, verifies the executable and bundled skill, and runs the hook, MCP
and PTY suites against that installation. CI builds on Node.js 24 and qualifies
the archive on Node.js 22.20 and Node.js 24. The build uses tsdown; users of the
installed CLI do not need tsdown or the private protocol workspace package.

For contributor tests against a local Worker, use the existing transport-fake
approach: a `node --import` preload replaces `globalThis.fetch`, asserts that the
requested origin is `SERVICE_ORIGIN`, then rewrites only that origin to the local
Worker before calling the original fetch with unchanged request options. See
`test/fixtures/terminal-fetch.mjs` and the local redirect fixture in
`test/cli.test.mjs`. Run the built CLI with
`node --import /path/to/local-fetch.mjs dist/index.js <command>` and an isolated
`XDG_CONFIG_HOME` containing only fixture credentials bound to `SERVICE_ORIGIN`.
Never use real account credentials in these fixtures. This is a contributor
transport harness; the product has no runtime server selection.

`pnpm plugins:test:gemini` qualifies the Gemini CLI hooks against a real Gemini
CLI (`@google/gemini-cli`, installed into a temporary directory, or the binary
in `GREATPING_TEST_GEMINI`): disposable homes, a loopback fixture of the Gemini
API through `GOOGLE_GEMINI_BASE_URL`, the recording GreatPing transport, and a
preload that refuses every other connection. It runs setup twice, `gemini -p`
turns, an approval and an `ask_user` question answered in the terminal UI
through a pseudo-terminal (Python 3), and removal.

`pnpm plugins:test:antigravity` qualifies the Antigravity integration against a
real Antigravity CLI (`agy`, the binary in `GREATPING_TEST_AGY` or on `PATH`)
without a Google sign-in: a disposable home, the Gemini API served by a
loopback fixture (`modelProvider: "gemini"` with `GOOGLE_GEMINI_BASE_URL`), the
recording GreatPing transport and, on macOS, a sandbox that allows loopback
connections only. It runs setup twice, checks that `agy` lists the plugin
enabled, validates it strictly and lists the MCP server, runs `agy -p`
finished, skipped-question and error turns, answers a question in the terminal
UI through a pseudo-terminal (Python 3) and sends the next message, then
removes it.


Cursor IDE has an offline local plugin installer: `greatping setup cursor --yes`.
Reload the IDE and inspect Customize; organization policy controls local imports.
Only successful completion is automatically covered. See
[Cursor integration](../../plugins/cursor.md) and
[native alert troubleshooting](../../plugins/troubleshooting.md) for pairing
issuer mismatch, presence delay and the distinction between service acceptance
and phone delivery. `setup cursor` shipped in CLI 0.4.0.
