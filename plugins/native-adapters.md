# OpenCode, Pi and Kilo CLI native adapters

Qualified on macOS with **OpenCode 2.4.1**, **OpenCode 1.19.6**, **Pi 1.6.0** and
**Pi 0.99.2** (first qualified with OpenCode 1.18.34 and Pi 0.85.1). The adapters are bundled
in **GreatPing CLI >=0.4.0**; OpenCode 2 needs a CLI that contains adapter 0.2.0.
CLI 0.3.3 and earlier do not contain them. Package names below are reserved in
source, not a claim of npm publication or listing.

DeepSeek Harness has a separate [opt-in Web preview](deepseek-harness.md).

## Kilo CLI

Run `greatping setup kilo --yes`, then restart Kilo. The adapter was qualified
on **7.8.40** and accepts that version and later 7.x releases, not prereleases.
Setup and doctor probe `kilo --version`, and the plugin checks the running Kilo
version again. Kilo does not load OpenCode's plugins, and the adapter never
uses the Kilo or OpenCode shell environment to attribute events.

Setup writes `${XDG_CONFIG_HOME:-$HOME/.config}/kilo/plugins/greatping.js` and
installs the package under the GreatPing config directory at `adapters/kilo`.
The five MCP tools are added to Kilo's effective config without writing JSON
or replacing an existing `greatping` server. The skill is installed in
`~/.kilo/skills/greatping`, which Kilo treats as a trusted user skill location.
`greatping setup kilo --remove --yes` removes only verified GreatPing assets.
Restart Kilo after removal.

| Event | Meaning for GreatPing |
| --- | --- |
| `permission.asked` → `permission.replied` | A permission alerts after 1.5 s and closes on the decision, before the approved tool runs. Esc alone enters reject feedback and does not close it. |
| `question.asked` → `question.replied` / `question.rejected` | TUI-only question, with the same hold. Closes on answer or dismissal. |
| `session.idle` | One finished alert for a successful root turn. A new turn closes the previous turn's alert. |
| `session.error` | Closes the turn and opens a generic error. `MessageAbortedError` is an interrupt and only closes. |
| `dispose` | Closes pending prompts that alerted, preserving the last finished/error alert. |

The in-process plugin shares the OpenCode 1.x event adapter and the bounded
ordered CLI queue. It does not return decisions or send prompt contents.
`kilo run` decides permissions immediately, so neither automatic approval nor
rejection alert. An unreachable model loops offline in this release and does
not emit a terminal error. There is no MCP elicitation.

Run `KILO_BIN=/isolated/prefix/path/to/kilo KILO_TUI=1 pnpm plugins:test:kilo`
on macOS to qualify the installed version with a loopback model and recorded
GreatPing CLI requests. This does not test phone delivery or other releases.

## Install and check

The CLI carries both packages. Setup installs from those local assets, without
npm, Git downloads, provider credentials or changes to PATH:

```sh
# From a source checkout with dependencies installed:
pnpm -F greatping build
node apps/cli/dist/index.js setup opencode --yes
node apps/cli/dist/index.js setup pi --yes
node apps/cli/dist/index.js doctor
node apps/cli/dist/index.js status --json
```

Pi must be installed on PATH so setup can use its own `pi install` manager.
OpenCode files can be prepared before the host is installed. If the host is
present, setup rejects incompatible versions: OpenCode outside >=1.18.34 <2.0.0
and >=2.4.0 <3.0.0, Pi outside >=0.85.1 <2.0.0. These ranges are compatibility guards,
not qualification of every subsequent version. OpenCode 2.0–2.3 are refused:
the plugin, form and execution APIs the adapter uses settled in 2.3 and were
qualified from 2.4. A separate CLI capability probe rejects old GreatPing
builds even when they share the source version number.

Restart the host after setup; OpenCode 2 loads plugins in its background
service, so also run `opencode service restart`. Pair explicitly with
`greatping login` to receive real alerts; installation never pairs a computer.
Finished alerts default on; `setup HOST --no-finished --yes` turns them off.
Repeated setup preserves the choice unless changed explicitly.
`GREATPING_DISABLE=1` suppresses automatic alerts for the process that runs the
adapter, while explicit tools remain usable. For OpenCode 2 that process is the
server: the background service (it keeps the environment of the shell that
started it) or the private server of `opencode run --standalone`, which inherits
the command's environment.

Remove through the same owner:

```sh
node apps/cli/dist/index.js setup opencode --remove --yes
node apps/cli/dist/index.js setup pi --remove --yes
```

Restart existing sessions after removal. Pairing and plugin preferences remain.
Modified packages and entrypoints are preserved, with an actionable error.
`--migrate` applies to Claude/Codex direct integrations; native adapters already
use their own installation path. Remove a duplicate independently installed
skill through its installer rather than trying to migrate it with this flag.

## Coverage and user behavior

| Capability | OpenCode 1.x | OpenCode 2 | Pi |
| --- | --- | --- | --- |
| Finished response | One root-session `session.idle` after busy/retry; child sessions and errors are suppressed | Root `session.execution.succeeded` with no subagent of that root still running; failed and interrupted executions and child sessions are suppressed | `agent_settled`, after retries, compaction and queued continuations; failed/aborted responses are suppressed |
| Automatic question | `question.asked` → `replied`/`rejected` | Question-tool form (`form.created`, `metadata.kind: question`) → `form.replied`/`cancelled`; other session forms alert as input | Extension dialogs (`ui_prompt_start`/`end`): `select`, `input`, `editor` as a question, `custom` as input |
| Automatic permission | `permission.asked` → `permission.replied` | `permission.asked` → `permission.replied`, or the end of the execution (an interrupt publishes no reply) | Pi has no built-in approvals; an extension's `confirm` dialog (a permission gate) alerts as an approval |
| Explicit tools | Five existing CLI MCP tools, merged into the effective config | The same tools through `ctx.mcp.transform`; a user's own `greatping` server wins | Five native `greatping_*` tools backed by the same local MCP runtime |
| Skill | Bundled canonical skill added to effective skill paths | Bundled skill through `ctx.skill.transform`; a skill of the same id on disk replaces it | Bundled canonical skill declared in Pi's package manifest |

A prompt alerts only after it has stayed open for 1.5 seconds. `opencode run`
(both majors) rejects or, with `--auto`, approves every permission and cancels
questions itself within milliseconds, and auto-accept modes reply at once:
those prompts never waited for the user, so they alert nobody. The turn's
finished alert is still sent, as for `codex exec`. In OpenCode 2, archived
sessions alert nothing, and archiving one cancels its pending prompts and closes
its alerts. `opencode run --archived` archives only the session it creates (meant
for scripted and CI runs); with `--continue` or `--session` it leaves an existing
session as it is.

Before: OpenCode/Pi users configured MCP/skills manually and relied on the model
choosing to notify them. A host's blocking question could not be reported by a
model that was itself blocked. Now: after one setup and host restart, an OpenCode
permission or question opens an attention alert automatically; answering at the
computer resolves that prompt. Pi extension dialogs behave the same way. A
successful completed response opens a finished alert, cleared on the next turn.
These alerts contain the reason and opaque session/prompt identity, not question
text, commands, answers or dialog titles. Explicit `ask_user` remains a separate
operation for intentionally sending a question to the phone.

## Architecture and ownership

Adapters observe host lifecycle and send normalized metadata through a bounded
serial queue to the installed CLI. Host event callbacks do not await delivery;
errors fail open. Each child has an eight-second deadline; shutdown flushes
within a fixed budget. On POSIX each hook child runs in its own process group:
hosts stop their server's whole group on exit (an OpenCode 2 `run` signals its
private server right after the turn), and the finished alert must outlive that.
Before this, every `opencode run --standalone` lost its finished alert (0 of 4
in the qualification run; 4 of 4 after). Events still queued when the host stops
the adapter are handed to one detached `greatping hook HOST --batch --after PID`
process: it waits (at most 15 s) for the hook process handling the event before
them and then handles them in order, so a slow earlier delivery cannot drop a
finished alert and nothing overtakes the event it follows. The capability is
asked whenever the queue starts, by a detached process. Its answer is
remembered (`<GreatPing config>/plugins/HOST.capabilities.json`, keyed by the
launcher's files as they are) only to stand in for a host that stops within
250 ms of starting, before its own answer arrives; a launcher can stay the same
file while the CLI behind it changes. Without either answer the tail is handed
over, since the CLI that installed the adapter takes batches; a CLI that
answered without the capability gets serial delivery. A CLI replaced in
place by an older one while the host runs is still taken to support batches;
its tail is lost. CLIs without the `hook-batch`
capability get the earlier serial delivery within the shutdown budget. A batch
never runs longer than 60 s.

Every queued event carries the time the queue took it (`at`), strictly
increasing within a queue even if the clock goes back. For OpenCode and Pi the
CLI keeps the newest time handled per thread (`hook-state/HOST/THREAD.order`)
and drops an event that is not newer. An event's openings are dated by the
event, and its closes skip openings dated after it, including the server-side
sweep of the thread. So when a stopped host's tail arrives after a new run of
the same session opened a prompt, or overlaps it, the stale finished turn
neither closes that prompt nor supersedes its alert. A recorded time more than
a minute ahead of the clock no longer orders anything.

Each native event is handled whole under a per-thread lock
(`hook-state/HOST/THREAD.lock`, a directory built aside with its owner and
renamed into place, so it never exists without one), so a stopped
host's tail and a new run of the session never interleave across processes: the
order check and every request of one event, the thread sweep included, finish
before the next event's begin, and the server sees them in that order. A lock
left by a hook that died, or held past 10 minutes, is taken over; after 3 s of
waiting (an adapter gives each hook process 8 s, and closing an alert can take
most of the rest) the event is handled anyway,
since a hook must never stall for long. An event already known to be stale is
dropped without waiting. Pruning never removes a fresh lock or one being
built, and removes an emptied folder only while it is still empty.
A server-side cut-off by creation time was considered and rejected: the
computer's and the server's clocks differ, and keeping the computer's opening
time on the server would need a migration for the same result. Prompt IDs correlate open/close events. Pi provides no
native UI prompt ID, so the adapter generates a fresh UUID per prompt. OpenCode
1.x tracks turn generations to reject stale asynchronous session lookups.

### Pi

Pi 1.0 kept the extension API of 0.99 (the extension source is unchanged
between v0.99.2 and v1.0.0); the adapter runs on both lines unchanged and was
qualified on 0.99.2 and 1.6.0. Pi has no built-in approvals or questions:
extensions ask through `ctx.ui`, and Pi reports each blocking dialog with its
kind, which sets the alert's reason; its title stays local. Dialogs alert after
the same 1.5 s delay. A finished response is `agent_settled` with a final
assistant `stopReason` of `stop`; Pi 1.1+ also reports `aborted`. Leaving a
session (`session_shutdown` with `new`, `resume` or `fork`) ends its thread, a
finished alert included. Quitting (`quit`) is an exit: like a `-p` run's end
on the hook hosts, it keeps a finished alert open when it comes within 5 s of
the turn's end and nobody is known to be at the computer. A `reload` keeps
the session; which sessions ran a turn is remembered across reloads. The `session_switch`
event the adapter used to watch was removed in Pi 0.65, so before this a
replaced session's alerts stayed open.

A Pi started by a Pi agent (a subagent extension runs `pi --mode json -p`, a
tool can run `pi`) leaves alerts to its parent: the adapter puts its process
id in its environment (`GREATPING_PI_PARENT`), which every child inherits, and
a Pi that finds a running parent there at its first load sends nothing
automatically. Once that parent has exited, a Pi started from something it
left running (a tmux server) alerts on its own; while the parent runs, such a
Pi counts as its child and stays quiet. Pi's own
`PI_CODING_AGENT` cannot tell them apart: every Pi sets it for itself. Pi's
installer (pi.dev) puts `pi.cmd` and a Node `pi-launcher.js` in
`<agent dir>/bin`; on Windows setup runs that launcher.

### OpenCode 2

OpenCode 1.x and 2 read the same config directory and both load
`plugins/greatping.js`, so one default export serves both: 1.x calls `server`,
OpenCode 2 calls `setup` (`plugins/shared/opencode-v2.mjs`), and each loader
ignores the other key. OpenCode 2 rejects 1.x plugins outright, so this entry is
the only way one installation covers users of either major.

OpenCode 2 runs plugins inside its server: the background service shared by the
TUI, `opencode run`, the desktop and web apps, or the private server of a
`--standalone` run. One plugin instance runs per location (directory and
workspace), and an instance can receive other locations' events. Each instance
therefore handles only sessions whose `Session.Info.location` is its own, so an
event alerts once however many locations are open. Sessions created before the
instance started are looked up once with `ctx.session.get`; an unknown session
or MCP elicitation form without a session (`sessionID: "global"`) never alerts.
A new subscription receives no history, so nothing is replayed after a reload.

Executions are busy periods, not prompts: follow-ups admitted while one runs are
drained in the same execution, which ends with exactly one terminal event. A
root that goes idle while a background subagent still works is woken by that
subagent's report and finishes again later; only that last success alerts.
`session.status` and `session.idle` are declared but not published in 2.4, so
the adapter does not use them. `Started` is skipped for a session's first
execution when the instance saw it created, since nothing can be open yet.
Whether a root's work goes on in the background comes from two sources, and
either one holds its finished alert. OpenCode's `experimental.idle` session
hook lists the subagents, media and code jobs of the session and its
descendants still running when it goes idle (background shells are ignored,
since one may serve for hours). The hook runs inside the execution and events
are read later, so an execution's reports are those made before its end event
was created, and the last of them decides: one execution can take in a job's
report and go idle again with nothing left running.
The adapter's own tracking covers descendants prompted on their own and hosts
without the hook: it follows every execution it sees, in any location, looks up
a working subagent's ancestors when it starts, and lets one whose ancestry
stays unknown hold finished alerts rather than let one arrive early. A moved session
(`session.moved`, seen by both locations) is handled by its destination from
then on. OpenCode keeps a location per spelling of a path and so does the
adapter: matching other spellings of the same folder made two instances alert
for one prompt. After a broken subscription the adapter starts over: it forgets which
sessions were working, what it knew about each session and prompts still
within their delay, since their replies, archiving or ends may have been
missed. A deleted session can no longer be looked up, so its event's own
location decides who closes it; an archived one is looked up if needed. Archiving a session closes its thread, a
finished alert included. At most 4096 sessions are remembered per location.

There is one pairing store, protocol implementation and transport: the CLI.
Pi discovers the CLI's actual MCP tool schemas, forwards calls and cancellation,
and reports failed operations as failed native tools. Neither adapter forks API,
crypto or transport logic. Extracting `packages/core` remains deferred while the
parallel E2E implementation changes those contracts; a later extraction should
be driven by measured needs rather than a second client now.

Owned packages live at `<GreatPing config>/adapters/opencode` and `adapters/pi`.
Preferences and the stable CLI launcher live at `<GreatPing config>/plugins/HOST.json`.
OpenCode gets one owned `plugins/greatping.js` entrypoint under its config home,
which both majors scan; its JSON/JSONC is never rewritten. The plugin merges MCP
and skill into runtime config (1.x `config` hook, OpenCode 2 transforms) and
preserves an existing `mcp.greatping` server. Such a server
remains user-managed and must be verified separately. Pi gets a local package
registration through `pi install`; removal uses `pi remove`. Pi resource filters
are user-managed and block automatic repair that could silently re-enable them.
Fingerprints in the CLI ownership journal prevent overwriting modified assets.

Respect `OPENCODE_CONFIG_DIR`, `XDG_CONFIG_HOME` and `PI_CODING_AGENT_DIR`.
Default homes follow the installed hosts: `~/.config/opencode` and `~/.pi/agent`.
Diagnostics report registration, package integrity, preferences and launcher,
plus the last observed lifecycle event. Configuration readiness is not proof
that a running host loaded the extension or that the phone received a push.
Discovery currently covers these CLI-owned installations. Independently installed
npm/Git packages and project-local duplicates are not automatically inventoried.

## Distribution

The first supported channel is the **GreatPing CLI package**, including both
native adapters. Users need no second package manager command or runtime download.
It also keeps adapter and runtime compatibility within one release artifact.

Standalone package metadata is prepared as `@greatping/opencode` (OpenCode server
plugin) and `@greatping/pi` (Pi extension/skills package). OpenCode supports local
plugins and npm entries in `plugin`; Pi supports local, npm and Git sources through
`pi install`. Pi's package gallery discovers npm packages with the `pi-package`
keyword, which our manifest includes. Publishing standalone packages requires
registry ownership, release/version policy, external-install discovery and its
own acceptance run first. Do not copy hypothetical npm installation commands
into onboarding before those steps are complete. Neither host's package install
installs GreatPing globally or edits PATH.

Claude/Codex Git marketplace catalogs remain separate. Official marketplace
acceptance and public source publication are separate delivery steps, not implied
by a local install. Keep `npx skills` for the universal skill channel and other
hosts; native adapters already carry that same skill.

## Verification and limits

```sh
pnpm plugins:check
pnpm plugins:test
pnpm plugins:test:native   # OpenCode 1.x and Pi installed; localhost listeners
pnpm plugins:test:opencode2   # OpenCode 2 installed; localhost listeners
pnpm -F greatping test:package
```

Conformance tests cover event ordering, root/child/error/duplicate completion,
prompts answered within the delay, OpenCode 2 location ownership, archived and
pre-existing sessions, background subagents, tool and skill contribution,
privacy, opt-out, missing preferences and MCP cancellation. Hosts are selected
with `GREATPING_TEST_OPENCODE` and `GREATPING_TEST_PI` when they are not on PATH. CLI tests cover
repeatable offline setup, no-finished preferences, preserved JSONC, migration
routing and refusal to overwrite or remove edited files. Package smoke runs
against an installed tarball outside the workspace to verify bundled assets.

The real-host harness uses disposable homes, a loopback fixture model and a
recording transport that rejects unexpected GreatPing routes. It exercises both
hosts' real model loops; OpenCode native question/permission open and reply;
Pi RPC blocking UI open and close; five Pi tool registrations and actual native
status tool execution; bundled Pi skill in model context; effective OpenCode
MCP/skill configuration; `opencode run` without prompt alerts; repeated setup
and removal preserving pairing. The OpenCode 2 harness runs `opencode run
--standalone`, then a shared `opencode serve` with interactive permission and
question lifecycles in two locations, `opencode run --server` with and without
`--archived`, MCP registration and removal. On 2026-11-24 it recorded exactly
one alert per prompt and per root turn and no prompt text. Both use no real
provider account, production API, background service, existing sessions or
phone.

Runtime code uses portable Node APIs and file URLs, with no shell interpolation.
Verified npm Windows launcher layouts invoke Pi's JS entrypoint or OpenCode's
packaged executable directly. Doctor also checks installed host compatibility. Actual
native-host qualification here is **macOS only**. Windows and Linux host runs,
physical phone delivery, interruption/retry behavior under live provider faults,
and marketplace/registry acceptance remain separate release gates. On Windows
hook children are not detached, and whether OpenCode 2 stops them with its
server there is not verified.

## Known limits

Each is recorded with its trigger and what would close it.

- **A root moved while a subagent works in its old location.** Event streams
  and hooks are per location, and the session API has no filter by parent: a
  destination that did not see the subagent start cannot know it is working,
  and the moved root can alert early.
- **Taking over an abandoned lock.** Node has no file-lock primitive, so a
  lock left by a hook that crashed is taken over by moving it aside. If three
  hooks of one thread contend for such a lock within the same few
  milliseconds, two can end up working at once, and a late thread sweep can
  then close the newer prompt's alert. It takes a crashed hook and three
  simultaneous events of one session.
- **Clocks.** Events of one thread from two queues (a stopped host's tail and a
  new run) are ordered by wall-clock time: two in the same millisecond, or a
  clock stepped back by any amount, can drop the later one until the clock
  passes the recorded time. A recorded time more than a minute ahead is
  ignored, so a large step back blocks a thread for at most a minute. A step
  back in the milliseconds between OpenCode's idle report and its end event
  can file that report under the next execution and let a finished alert
  through while background work runs.
- **Another spelling of a session's folder.** A session recorded under one
  spelling of a path (`/var/…`) is handled only by the location of that
  spelling; archiving it while only another spelling (`/private/var/…`) is
  open, after a restart, does not close its alerts.
- **A hung capability probe** outlives a host killed with `SIGKILL`; the
  command it runs only prints and exits.
- **A CLI replaced in place by an older one** while the host runs is still
  taken to accept batches, and the host's tail is lost.
- **Windows**: hook children are not detached, and a standalone OpenCode 2 run
  stops its server with `taskkill /T /F`, which ends the whole process tree:
  an ordinary `opencode run --standalone` can lose its finished alert there.
  Not run on Windows.

## Primary references

- [OpenCode plugin documentation](https://opencode.ai/docs/plugins/).
- [OpenCode 1.18.34 loader](https://github.com/anomalyco/opencode/blob/v1.18.34/packages/opencode/src/plugin/shared.ts)
  and [server event bridge](https://github.com/anomalyco/opencode/blob/v1.18.34/packages/opencode/src/plugin/index.ts).
  The installed binary and this tag were inspected at commit
  `aec0b9a6d8898f68f923aaf08b7306d931fd9d76`; this is the 1.x server module API.
- [OpenCode 2 plugin API](https://opencode.ai/v2/docs/build/plugins), a separate API.
  Inspected at [v2.4.1](https://github.com/anomalyco/opencode/tree/v2.4.1): the
  loader (`packages/core/src/plugin/module.ts`, `source-directory.ts`), the plugin
  host (`packages/core/src/plugin/host.ts`), permission and form lifecycles
  (`packages/core/src/permission.ts`, `form.ts`), executions
  (`packages/core/src/session/execution.ts`) and `opencode run`
  (`packages/cli/src/commands/run/noninteractive.ts`). The plugin, form and
  execution APIs are unchanged from v2.3.0 to v2.4.1.
- [Pi 0.85.1 extensions](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/extensions.md)
  and [package discovery](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/packages.md).
  Installed docs, runtime types, examples and lifecycle emission were inspected.
- [Pi package gallery](https://pi.dev/packages).


## Environment and delivery diagnostics

Use [native alert troubleshooting](troubleshooting.md) if a prompt produces no
phone alert while explicit `notify` still works. Plugins can use a saved source
launcher different from the PATH-installed CLI, even when both print the same
version while targeting different services. Local pairing readiness and the last alert
attempt are now reported separately from host heartbeat/configuration.
A new issuer requires a phone build for the same service and explicit re-pairing;
setup and doctor preserve existing credentials. The repeat qualification run
passed on installed OpenCode 1.18.35 and Pi 0.85.1 with fixture transport.
