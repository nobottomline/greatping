# Changelog

Source synchronization and npm publication are separate. Check your installed
version with `greatping --version`.

## 0.6.0

### Highlights

- More agent integrations, including Antigravity, Gemini CLI, GitHub Copilot
  CLI, Qwen Code, and twelve additional hosts built on the shared host profile
  registry: Devin, Kimi Code, Mistral Vibe, Junie CLI, CodeBuddy, Qoder,
  TRAE CLI, ZCode, Factory Droid, Crush, Kilo and DeepSeek Harness.
- The service orders automatic alerts by the host's event time (`at` for
  opens, `before` for closes), so late events do not reopen answered prompts.
  Transient close failures queue locally in `pending-closes.json` and flush
  on subsequent hooks with their original `before` timestamps.
- `greatping ask` and MCP `ask_user` send an opaque `idempotencyKey`, and
  cancellations before the server ID arrives withdraw by key through
  `POST /v1/requests/cancel-by-key` so a late create cannot reopen a cancelled
  question.
- Open host IDs let newer integrations keep their own names. Accounts with
  older app builds still receive their alerts under `other`.
- `greatping doctor --report` prints diagnostics without names, paths or
  content for sharing with support.
- Windows fixes cover launcher handling, including Pi and OpenCode.
- Codex can alert from its question tool. Trust new or changed hook commands
  once in `/hooks`. Native approvals stay in Codex.
- The npm package includes MCP Registry metadata. Pair this computer with
  `greatping login` before using the local MCP tools.
- `npx greatping login` pairs without installing the CLI globally. Install
  GreatPing and run `greatping setup` to enable automatic alerts without
  pairing again.

### Details

- `greatping run` no longer sends a completion notice when a terminal
  interrupt reaches a child that handles the signal and exits normally.
- Plugins and native adapters 0.3.1 compare CLI versions by SemVer 2.0.0 and
  accept a CLI from 0.4.0 below 2.0.0: a build labeled as a prerelease of a
  later version, such as `0.5.4-main.g084f975`, and the coming 1.x line, whose
  CLI keeps the plugin contract, so 1.0.0 needs no plugin update. Prereleases
  of 0.4.0 and labels that are not valid SemVer are refused. Plugins 0.3.0
  accepted only a 0.x `X.Y.Z`. `greatping doctor --fix` of a CLI that bundles
  0.3.1 moves installed OpenCode, Pi and Cursor adapters to it when their host
  version is supported; Claude Code and Codex plugins update through their
  host. Until then an older plugin keeps alerting through its hooks, but its
  configure and check, and the MCP server that Claude Code, Codex and Cursor
  start through it, refuse such a CLI; `greatping doctor` and `greatping
  setup` name the old plugin instead of blaming the CLI. OpenCode and Pi start
  MCP directly.
- `greatping update --check` and the update notice compare versions by
  SemVer, so a labeled build reports npm's release of its version, or a later
  one, as an update, and an earlier release as behind it. `--json` adds
  `status`: `outdated`, `current`, `ahead` or `unknown`.
- `setup`, `hooks install` and `doctor --fix` refuse to persist launchers
  from a temporary npx, npm exec, pnpm dlx, Bun x or Yarn dlx installation.
  `doctor` detects older cache-bound hooks, MCP entries and plugin or
  adapter launchers even after cache eviction. `doctor --fix` from a
  permanent installation rewrites GreatPing's own entries.
- `doctor` reports hooks tied to one Node version, including when the CLI
  script was installed by that version's npm. When no other launcher exists,
  it advises instead of reinstalling the same hooks.
- Google Antigravity is supported, the Antigravity App and its `agy` command
  line tool alike (qualified offline on `agy` 1.5.17): `greatping setup
  antigravity` (or `agy`) puts a GreatPing plugin in
  `~/.gemini/config/plugins/greatping`, which Antigravity loads without an
  install step, adds the MCP tools to `~/.gemini/config/mcp_config.json` and
  the skill to `~/.gemini/config/skills`. It alerts when Antigravity asks a
  question with its question tool or requests more permissions, and when a
  turn finishes or stops on an error (on by default; `--no-finished` turns
  it off); the next message clears it. Antigravity runs no hook when it asks
  you to approve a tool, so those approvals do not alert. Its hooks run in
  the agent loop, so the hook prints nothing, always succeeds (Antigravity
  would read any output or failure as a denial) and hands each event to a
  background process; if GreatPing cannot start, the hook gives up after
  about 4 s and stops it. Its hooks and MCP server start Node itself by its
  full path (never a version manager's shim), since the App started from the
  Dock does not get the shell's PATH, and `greatping doctor` checks them with
  launchd's PATH. A turn's alert waits 2.5 s: when another Stop hook makes the
  agent continue within that time, only the real end alerts; a slower one
  may notify twice, and the next model call closes the early alert. `greatping doctor` reports the plugin turned off in Antigravity.
  Alerts name Antigravity when the service and all paired devices support
  open host IDs, and fall back to `other` otherwise.
- Comments in Gemini CLI's and Qwen Code's `settings.json` and in
  Antigravity's `mcp_config.json` are kept: GreatPing reads them as those
  agents do and changes only the text of its own entries, with their commas
  (a trailing one included), checking each edit; it refuses a file that names
  a key twice on the way to its entry. A recorded MCP entry in a file that
  cannot be read makes removal fail, so `greatping uninstall` keeps its
  journal record.
- `greatping uninstall` and `setup --remove` name the agents GreatPing sets
  up when they remove the skill through `npx skills`; without them the
  manager removed the skill folders of every agent it knows.
- `greatping doctor` starts an MCP server to check it only when GreatPing
  added it, judged on the read it takes the command from, and `doctor --fix`
  exits non-zero when an MCP server still cannot start or the file
  GreatPing recorded it in cannot be read (which it never rewrites).
- Removing GreatPing's JSON entries keeps the comments of the entries next
  to them and of the containers they close, and a setup followed by a
  removal leaves settings byte for byte as they were.
- A settings or MCP file that cannot be parsed is reported by its path and
  the line and column only, never with the text around the error. A
  recorded MCP file that is a link to a moved target is reported as a
  problem and never written through.
- Gemini CLI is detected by its own files in `~/.gemini`, not by the folder,
  which Antigravity uses too. Since June 18, 2026 Gemini CLI serves Gemini
  Code Assist Standard and Enterprise and paid API key users; individual
  Google accounts moved to the Antigravity CLI.

- Alerts are ordered by when the agent reported each prompt and each answer,
  not by when the requests reach GreatPing: an answer whose request arrives
  late, a prompt whose request arrives after its answer, and two prompts of
  one chat in either order now always leave the right alert open. Hooks send
  these times with every alert and close; with a service from before this,
  they send them once, then fall back. Requires the matching GreatPing
  service, which is deployed before this release.

- Gemini CLI is supported (qualified on 0.71.1): `greatping setup gemini`
  adds hooks, the MCP tools (`mcpServers.greatping`) and the skill shared with
  Codex in `~/.agents/skills`. It alerts when Gemini asks for approval, asks a
  question with `ask_user`, or finishes a turn (on by default;
  `--no-finished` turns it off). Gemini waits for every hook, so the hook
  returns at once and hands network work to a background process. Gemini runs
  hooks only in trusted folders; `greatping doctor` reports GreatPing turned
  off in Gemini's `/hooks`.
- Qwen Code and GitHub Copilot CLI are supported: `greatping setup qwen` and
  `greatping setup copilot` install hooks, GreatPing's MCP tools and the skill;
  `doctor`, `status` and `setup --remove` cover them. Qwen Code alerts on its
  permission and question dialogs, Copilot CLI on permission prompts and MCP
  forms, both on finished turns (on by default). Copilot's hooks live in a file
  GreatPing owns, `~/.copilot/hooks/greatping.json`, which is never
  overwritten or deleted once edited. Both hosts wait for their hooks, so the
  hook hands each event to a background process and returns at once. A
  Copilot approval alert clears with the next tool result, message or end of
  the turn; after a rejection, with the next message. Their alerts name
  Qwen Code and GitHub Copilot when the account supports open host IDs, and
  fall back to `other` on accounts with older app builds.
- Claude Code hooks that Copilot CLI runs from a repository's
  `.claude/settings.json` alert nothing; Copilot's own hooks cover its turns.

- Claude Code: `claude -p` runs no longer send approval alerts for calls that
  the run denies by itself; an approval alert waits 1.5 s and the new
  `PostToolBatch` hook closes it first (except for a call denied in one batch
  with another that runs longer, whose alert clears when the batch ends). Approvals denied with feedback now
  clear at once. A turn ended by an API error (rate limit, billing, server)
  alerts "Stopped with an error" with finished turns on (interactive sessions;
  `claude -p` reports API errors with no turn-end event). A finished alert of
  a `claude -p`, `codex exec` or `pi -p` run is no longer closed at once by the
  session ending right after it (within 5 s), unless you are using the
  computer; quitting an interactive session still closes it (where presence
  cannot be read, as on Windows or over SSH, only if you quit more than 5 s
  after the turn). A turn that leaves a
  subagent, workflow or scheduled wakeup to resume the session is not a
  finished one. Claude Code hooks that Cursor runs for its own agent alert
  nothing.
- Codex: its question tool (`request_user_input`, Plan mode) alerts "Has a
  question for you", and Esc (`Interrupt`) clears the session's alerts. Run
  `greatping setup codex` and trust the hooks again in `/hooks`.

- Pi 1.x is supported (qualified on Pi 1.6.0 and 0.99.2). Extension
  confirmations, such as a permission gate, alert as approvals and other
  dialogs as questions; dialogs answered at once alert nobody. Starting a new
  session, resuming another one or quitting closes the old session's alerts
  (they stayed open before). A Pi started by a Pi agent, such as a subagent's
  `pi -p`, leaves alerts to its parent. Setup runs Pi's own Windows launcher.

- OpenCode 2 (2.4.0 and later) is supported. The same adapter keeps serving
  OpenCode 1.x (1.18.34 and later), so either line, or both, work after
  `greatping setup opencode`. With OpenCode 2, run `opencode service restart`
  afterwards: its plugins run in the background service. Setup no longer
  refuses OpenCode 2 or misreads its `opencode v2.x.y` version output, and
  finds the npm `@opencode/cli` launcher on Windows.
- OpenCode alerts now cover questions, permissions and other input forms in
  OpenCode 2, finished responses once background subagents are done, and the
  end of an interrupted turn. Archived sessions, such as those
  `opencode run --archived` creates, never alert.
- Native prompts alert only if they are still open after 1.5 seconds.
  `opencode run` rejects or auto-approves permissions and dismisses questions
  itself, and auto-accept modes answer at once; these no longer send alerts.
- A finished alert from a non-interactive host no longer gets lost when the
  host stops its server right after the turn: alert delivery runs in its own
  process group, and events still queued are handed to one CLI process that
  handles them in order (`greatping hook --batch`). Every
  `opencode run --standalone` lost it before. Native events now carry their
  order, so a late finished turn from a stopped host never closes a prompt
  of the session's next run.
- `greatping doctor` reports a native adapter older than the CLI's, and
  `doctor --fix` updates it (an adapter from before OpenCode 2 support does not
  load in OpenCode 2). A newer adapter is never replaced.

## 0.5.2 — 2026-10-14

- The pairing QR code opens `https://greatping.com/p#…` instead of
  `greatping://pair?code=…`. A phone camera opens the GreatPing app directly
  (Universal Links, Android App Links), or, without the app, a page that
  explains the next step and shows the code to type. The code is in the URL
  fragment, which a browser never sends to a server, and the QR code is the
  same size as before. App builds older than the one that accepts these links
  reject the new QR in their own scanner; type the code shown under it.
- `greatping login` stops with a clear error, before showing any code, if the
  service returns a pairing code the app could not accept.

## 0.5.1 — 2026-10-13

- Pairing reacts at once. `greatping login` waits on the service for the
  phone (`?wait=`) instead of polling every two seconds, so the code check
  and the approval reach the computer as soon as they happen. Against a
  service without long polls it keeps polling at the advertised interval.

## 0.5.0 — 2026-10-11

- **Breaking: pairing v2.** The phone checks the computer's proof of the code
  before signing its membership. A mistyped code or substituted keys end the
  pairing without adding a member. Requires the matching service and app;
  computers paired by CLI 0.4 or earlier must run `greatping logout`, then
  `greatping login`. Accounts with legacy v1 manifests need fresh setup in the
  app before computers can pair again; upgrading the CLI alone does not migrate
  those accounts.
- Save the final pairing confirmation before sending it. If acknowledgement
  is interrupted, `status` reports the pending confirmation and `login` or the
  next computer report retries it without starting another pairing.
- Show installation-specific update instructions when the service rejects an
  outdated CLI, including during login. Vite+ users receive
  `vp install -g greatping@latest`; other recognized installs use their owning
  manager, and unknown installs retain manual guidance. Reuse the same advice
  as update notices and `greatping update`, without a registry lookup.
  The service's fallback message also directs older CLIs to their original
  package manager or installation method instead of prescribing npm.
- Redesign interactive `setup` as one reviewed plan for every agent (Claude
  Code, Codex, OpenCode, Pi, Cursor IDE): choose agents, inspect or customize
  each agent and Apply or Cancel. Clack handles terminal navigation; previews
  never write caches or consume project commands, and integration conflicts
  remain visible. Unselected agents keep their configuration.
- Install the GreatPing skill offline from the CLI for the agents setup
  configures, chosen per agent in the setup plan. `npx skills` remains an
  optional row for any other agent instead of the only path.
- Keep a bundled skill current: setup marks an update, `doctor` reports it,
  `doctor --fix` applies it and `login` offers it. Edited copies, other
  installs and `npx skills` installs are never overwritten.
- Update MCP server and WebSocket dependencies. The installed CLI still
  requires Node.js 22.20 or later.

## 0.4.0 — 2026-10-07

- Use the production GreatPing service. Existing development pairings must be
  replaced through logout/login with the new app; credentials are never redirected.
- Encrypt question, notification, project and answer content to verified devices
  with signed manifests and confirmed pairing keys. Older plaintext clients are
  incompatible with this release; no plaintext fallback is supported.
- Bundle native OpenCode/Pi adapters and Cursor's local preview plugin. Add
  plugin-aware setup, safe ownership tracking and actionable delivery diagnostics.
- Package Claude Code/Codex plugins with hooks, MCP and skills. Plugin packages
  require CLI >=0.4.0 and Node >=22.20.0, without runtime downloads.
- Preserve cancellation, recovery and machine-readable output; an answer that
  cannot be verified uses exit code 3 (transport failures exit 1; this entry
  originally said otherwise). Queuing an alert does not confirm its display on a phone.

## 0.3.3 — 2026-10-05

- Make advanced hook management discoverable from CLI help, describe its actions
  and document how hooks relate to setup, diagnostics and planned native plugins.
- Show activity while pausing/resuming alerts, updating project labels, pairing,
  checking diagnostics, syncing setup and removing components. Cover question
  creation and completion notices too; keep automation output free of progress.
- Cancel pending requests and push-test polling on interruption, restore the
  cursor and preserve pairing/recovery state when cleanup has not completed.
- Use consistent project headings, colored names and commands, and muted paths
  and hidden states across project actions. Preserve plain and JSON output.
- Report `Notification queued.` for CLI and MCP notification success. Clarify
  in the MCP tool description that queueing does not confirm device delivery;
  retain the JSON `accepted` status for compatibility.
- Make `greatping project` an overview of available commands and the cached
  computer setting. Keep `project show` focused on the current project and
  preserve the existing default JSON output. List every action in `--help`.
- Show status-check progress immediately in interactive terminals; clear it
  before results, errors or interruption. Cancel both the status lookup and
  description refresh on Ctrl+C without adding progress to JSON or piped output.

## 0.3.2 — 2026-10-04

- Apply project-name visibility changes made on a device from the computer's
  next alert, using the service's current preference in successful responses.
- Keep the hourly computer report on its own clock so frequent agent hooks
  do not indefinitely postpone preference and integration refreshes.

## 0.3.1 — 2026-10-04

- Check npm explicitly with `greatping update --check`, including JSON output
  and honest offline failures. Automatic checks refresh hourly; terminal
  startup/help/version briefly await a pending lookup and show notices on stderr.
- Use saved pairing state for the startup hint instead of always suggesting login.
- Detect the running installation for update instructions, diagnostics and
  removal: npm prefixes, Vite+, pnpm globals, Yarn Classic, Bun and Volta.
  Preserve custom/unverified installations and source checkouts.
- Use the stable Vite+ shim for hooks and MCP even when its Node runtime
  shadows that shim in a child process's PATH.
- Verify package ownership before revoking pairing or deleting local state;
  retain the ownership journal when package removal fails.

## 0.3.0 — 2026-10-04

- Pair computers through CPace with explicit key confirmation. Verify and pin
  the account's signed membership manifest before retaining a pairing.
- Store computer signing and encryption keys alongside the pairing credential;
  verify subsequent manifest versions and report the version in use.
- Show sending progress for `notify` and clear it before acceptance, pause,
  errors or interruption. Preserve clean JSON and non-interactive output.
- Keep the service address out of normal command output and connection errors;
  expose it through `doctor --verbose` and retain `status --json` compatibility.

This preview requires the matching device-key Worker and mobile update. CLI
0.2.x and apps without keys cannot create new pairings after the service update.
Existing paired computers can keep sending alerts; development accounts without
keys must start over in the updated app and pair their computers again. Content
encryption and signed answers are later phases and are not part of this release.

## 0.2.2 — 2026-10-03

- Clear the waiting indicator before printing an answer or final status; keep
  narrow terminals, resized windows and interrupted questions readable.
- Check npm for newer stable CLI versions in the background and show a short
  update notice after interactive commands. Cache checks, fail silently offline,
  and support `--no-update-check` and `NO_UPDATE_NOTIFIER=1`.
- Keep JSON output free of spinners and skip update checks for automation,
  redirected output, version commands and uninstall.

## 0.2.1 — 2026-10-03

- Let questions with choices also accept the user's own words, through the
  `--allow-text` flag of `greatping ask` and the `allowText` field of MCP
  `ask_user` (default true; pass false when the answer must be one of the
  choices). The phone then offers a Reply field next to Yes and No, or alone
  next to other choices.
- Send the CLI version with every service call, so an unsupported client gets a
  clear update message.

## 0.2.0 — 2026-10-03

- Require Node.js 22.20 or later for new CLI builds (breaking runtime change).
- Send structured agent alerts with host, reason, chat and optional project labels
  (breaking protocol change; update the CLI and rerun `greatping setup`).
- Add `greatping test` with per-device push delivery diagnostics.
- Add project naming and visibility controls shared with the paired devices.
- Add `greatping run` to report a command's outcome while preserving its exit code.
- Add managed removal with dry-run, conflict preservation and pairing revocation.
- Expand MCP from two tools to five, with structured output and cancellation.
- Pin the hosted preview service and reject runtime server overrides; existing
  credentials are bound to their issuer.
- Honor optional finished-turn alerts in Claude SDK sessions.
- Qualify installed archives and make release retries reuse immutable assets.

Existing CLI 0.1.x clients must update for the structured-alert service. This
release continues to use the hosted preview environment. GitHub release assets
are available before npm approval; npm installation requires the staged release
to be approved by a maintainer with 2FA.

## 0.1.1 — 2026-09-27

Published preview; Node.js 20 or later, two MCP tools (`notify`, `ask_user`).
It predates managed `uninstall` and the unreleased service/runtime changes above.
See the matching [GitHub release](https://github.com/nobottomline/greatping/releases/tag/v0.1.1).

## 0.1.0 — 2026-09-27

Initial npm preview. See the matching
[GitHub release](https://github.com/nobottomline/greatping/releases/tag/v0.1.0).
