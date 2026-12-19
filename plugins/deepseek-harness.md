# DeepSeek Harness Web preview

This source adapter targets the npm `@deepseek-ai/dsh` **0.2.3-alpha.3** release
only. It is opt-in and qualified for the stock local `dsh web` profile on
`127.0.0.1`, using the stock browser composer. Desktop, SDK, ACP, headless,
custom profiles and remotely bound Web servers are out of scope. The package
declares an exact `engines.dsh` requirement and checks the running
installation before registering any observers.

## Coverage

| Alert | Qualified Web signal |
| --- | --- |
| Finished | A live root turn ends with `completed`, then the agent becomes idle. Queued continuations do not generate intermediate finished alerts. |
| Error | A live root turn ends with `error`. Only the category leaves the host, never the model error. |
| Permission | A foreground browser renders an answerable approval card for a session with one unambiguous pending approval. It alerts after 1.5 seconds, and closes at the matching audit decision, at turn end, or on teardown. |
| Question or tool input | Not covered. The forwarded question metadata does not identify an individual request or prove a card is showing. Timed questions can continue outside a live turn. |
| Explicit tools and skill | Not installed by this adapter. |

A foreground tab has to show the session near the start or during the turn.
Hidden tabs and tabs that leave the session revoke their own view. A
shown card can still alert after the human switches tabs or steps away.
Background-only turns, subagents and prompt audits produced by automatic
policies do not alert. For simultaneous approvals where the visible card cannot
be matched unambiguously to its audit id, the adapter suppresses the opening.
If the browser cannot report a visible card, the host still handles the prompt
normally and GreatPing does not alert. No helper registers an approval answerer,
intercepts a decision or waits in the approval pipeline.

The browser reports a rendered session ID, an opaque tab and card key and a time
to the same loopback Web host. Only its authenticated local owner can report.
GreatPing receives the stock UUID-shaped session ID, the approval audit UUID
prefixed with `permission:`, event and reason codes and the ordered queue
timestamp. No working directory, text, tool name or call arguments, decision
content, model error, credentials or page URL are sent to the CLI.

## CLI integration contract

These are the registration and removal requirements for the CLI build that
bundles the preview. This adapter package is not published separately.

```sh
greatping setup deepseek --yes
greatping doctor
greatping setup deepseek --remove --yes
```

After setup, run the printed `dsh web --patch …` command and open its local
Web URL. A configured overlay is not evidence of a running Web adapter.

- Detect the npm `dsh` executable on PATH and run `dsh --version` with a
  bounded timeout. Setup and doctor must require the exact version declared in
  the bundled manifest's `engines.dsh`, including prerelease suffix. Report
  an absent, unrecognized or incompatible host through the usual native host
  problem in doctor. No other distribution or executable is qualified.
- Expose the host as **DeepSeek Harness**, ID `deepseek-harness`, with an
  explicit preview setup command only. Don't silently include it in automatic
  installation for detected hosts. Copy
  `plugins/deepseek-harness/greatping` to
  `<GreatPing config>/adapters/deepseek-harness` and register only an owned
  overlay. Emit the URL of the absolute installed `index.js` using
  `pathToFileURL`, escaped as a JSON string in YAML:

  ```yaml
  - insert:
      - id: greatping-preview
        name: "file:///path/to/installed/index.js"
  ```

  For an installation with no edits to DSH config, keep this overlay at
  `<GreatPing config>/adapters/deepseek-harness/cordis.patch.yml`. The user
  opts in for a Web process with
  `dsh web --patch "/path/to/cordis.patch.yml"`. Report the launch requirement
  in setup and doctor. DSH also accepts this row in its own Web profile patch
  at `${DSH_HOME:-$HOME/.dsh}/profiles/web/cordis.patch.yml`; never write it into
  the home-wide patch or silently replace user-owned entries. Removal deletes
  the owned package and overlay only after verifying fingerprints. Restart
  Web after installing or removing. Pairing stays separate.
- Save `<GreatPing config>/plugins/deepseek-harness.json` with the same v1
  launcher and preferences format as OpenCode/Pi. Finished defaults on.
  The CLI's `adapter-capabilities` must return both `deepseek-harness` and
  `hook-batch` in its comma-separated response. Use the same launcher probe in
  setup and doctor as for the other native adapters.
- Register `greatping hook deepseek-harness` and `--batch` as one native,
  per-thread ordered handler. The shared queue supplies integer `at` in
  strictly increasing enqueue order. The envelope is
  `{ session_id, hook_event_name, at }` with `correlation` for
  `PromptOpen` and `PromptClose`, and `reason: "permission"` only for
  `PromptOpen`. Reuse `nativeSteps` for `Started`, `Finished`,
  `SessionEnd`, `PromptOpen` and `PromptClose`. Add `Error` for this host
  as a session resolve followed by a generic `error` notification, independent
  of the finished preference. Use standard open-host compatibility and
  ordering for this host and include the event names in doctor diagnostics.
- Report only finished, error and permissions coverage. Do not claim active
  delivery from file registration. `GREATPING_DISABLE=1` suppresses this
  adapter in the Web process, leaving the host's own UI alone.

## Qualification

Run the script itself on a Mac using Node `^24.22.3 || >=26.13.1`, the exact
npm dsh in an isolated prefix, and Playwright Core with a separate Chromium
executable:

```sh
DSH_BIN=/path/to/prefix/node_modules/.bin/dsh \
DSH_PLAYWRIGHT=/path/to/playwright-core/index.mjs \
DSH_BROWSER=/path/to/chromium \
pnpm plugins:test:deepseek-harness
```

The probe uses a disposable home, a loopback OpenAI-compatible model and the
real GreatPing CLI with its HTTP transport replaced by a recorder. It runs
setup and removal, launches Web with the generated overlay and checks dated,
correlated creates and closes. It also checks a card under the real Settings
dialog and a turn after a simulated tab visibility change. It does not check
production API, pairing, push delivery or mobile rendering. Unit tests replay
redacted host events.
There is no evidence for another dsh version, operating system, or browser
engine. Changes to DSH's Web DOM or event semantics need another live run.

Sources for the pinned [DeepSeek Harness tag](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.3)
include the [approval subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/subsystems/approval.md)
and the [Web card](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/client/ui-approval/src/client/ApprovalCard.tsx).
