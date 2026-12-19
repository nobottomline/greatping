# GreatPing

Get an alert on your phone or tablet when a coding agent on your computer needs you: a question, a permission prompt, or a finished turn waiting for your next message.

Install the [GreatPing app](https://greatping.com/) and use a Node.js release
of 22.20.0 or later on the computer.

```bash
npm i -g greatping
greatping login    # pair this computer with the GreatPing app
greatping setup    # your coding agents alert your devices when they wait
```

To pair without installing the CLI globally, run `npx greatping login`.
It does not set up automatic alerts. For those, install the CLI globally
and run `greatping setup` as the same OS user. The pairing carries over.
You can also use this pairing with a manually configured npx-based MCP client.

## Source and installed releases

This README and the command reference describe `main`, including changes that
may not yet be on npm. `npm i -g greatping` installs the approved npm
release. Check `greatping --version` and its `--help` before using a new command.
Use the [changelog](CHANGELOG.md) and the
[npm version history](https://www.npmjs.com/package/greatping?activeTab=versions)
to distinguish release notes from versions available on npm.
Syncing the source here does not publish a new npm version.

`greatping update --check` checks npm now and shows how to update the running
installation. Interactive update notices use the detected package manager.
Unsupported-client errors use the same installation-specific update advice.
If Vite+ owns your command, use `vp install -g greatping@latest`; Vite+ global
packages and npm global packages are separate installations.

### Upgrading from 0.4.x or earlier

CLI 0.5.0 uses pairing v2 and requires a compatible GreatPing app. Existing
computers must run `greatping logout`, then `greatping login` to pair again.
If the app reports "Set up GreatPing again", complete fresh account setup there
first: legacy v1 account manifests cannot be migrated by updating the CLI.

## How it works

- **Automatic alerts.** `greatping setup` detects installed integrations, including Claude Code, Codex, Antigravity, Gemini CLI, Qwen Code, GitHub Copilot CLI, OpenCode, Pi, Cursor IDE, Kilo CLI, Devin, Kimi Code, Mistral Vibe, Junie CLI, CodeBuddy, Qoder, TRAE CLI, ZCode, Factory Droid and Crush (plus an opt-in DeepSeek Harness Web preview). Coverage varies by host. Claude Code can alert on questions, permission prompts and MCP input. Codex can alert on finished turns and its question tool, not native approvals. Antigravity can alert on its question and permission-request tools and finished turns, not tool approvals. See the [command reference](apps/cli/README.md) for each host's coverage.
- **Quiet while you're there.** While you use the computer, an alert waits a short delay (30 seconds by default, set in the app), so a prompt you answer at the keyboard never reaches your phone.
- **On request.** `greatping notify "Deploy finished"` and `greatping ask "Ship it?" --choices Yes,No` work from any script or agent. `greatping mcp` exposes `notify`, `ask_user`, `get_status`, `pause_alerts` and `resume_alerts`.
- **In plain words.** The GreatPing skill teaches agents to act on "ping me when the tests pass" or "no pings for an hour" (`greatping pause 1h`).

GreatPing never answers or approves anything on your computer; native prompts stay in the agent. GreatPing is independent and is not affiliated with or endorsed by the providers of the coding agents it supports.

The CLI connects to the GreatPing service automatically; there is no server
configuration. The current CLI and the app use the production service,
`https://api.greatping.com`. An existing credential is never moved silently to
a different backend.

## Privacy

Automatic hook alerts do not include prompt contents. They include the agent and alert reason, with an optional project label if you enable it. Content sent with `notify` or `ask` is encrypted to verified account devices before reaching the service. Providers still see routing metadata; the device decrypts alert content. The CLI stores its machine credential in `~/.config/greatping/config.json` (or `%APPDATA%\greatping` on Windows), readable only by you.

## The skill

The agent skill is in [`skills/greatping`](skills/greatping/SKILL.md). `greatping setup` can install its bundled copy offline for each selected agent. Review the plan before applying it; `greatping doctor` reports available updates and `greatping doctor --fix` updates unchanged copies owned by this installation. For other agents, the optional `npx skills` installer remains available:

```bash
npx skills add nobottomline/greatping
```

## Agent plugins

GreatPing bundles [native adapters for OpenCode, Pi and Kilo CLI](plugins/native-adapters.md)
(plus an opt-in [DeepSeek Harness Web preview](plugins/deepseek-harness.md)).
Run `greatping setup opencode --yes`, `greatping setup pi --yes` or `greatping setup kilo --yes`, then restart
the host (with OpenCode 2 also `opencode service restart`). All adapter packages are
bundled locally; no second download is needed. The OpenCode adapter serves OpenCode 1.x and OpenCode 2. OpenCode covers
questions, permissions and finished responses; Pi covers extension UI prompts and settled responses, with
five native GreatPing tools; Kilo CLI covers questions, permissions and finished turns. The guide records tested host versions and limits.

The [Claude Code and Codex plugins](plugins/README.md) package hooks, local
MCP and the same skill. They require an installed GreatPing CLI >=0.4.0 and
Node.js >=22.20.0. CLI 0.4.0 configures an installed plugin with `greatping setup claude|codex`
and migrates direct integrations with `--migrate`. Trust new or changed Codex hooks once in `/hooks`. The Claude Code plugin covers questions and permissions; the Codex
plugin covers finished turns and, with CLI 0.6.0, its question tool. Native approvals stay in Codex.

Cursor IDE local plugin: `greatping setup cursor --yes` installs the bundled
native plugin with completion hooks, MCP tools and skill. Reload the IDE and
inspect Customize. Native question/permission waiting and Agent CLI plugin
loading are not qualified. See [Cursor guide](plugins/cursor.md) and
[alert troubleshooting](plugins/troubleshooting.md). This installer requires a
CLI >=0.4.0.

The source contains Git marketplace catalogs. See the plugin guide for local
installation, source-versus-release prerequisites and migration. Official plugin
directory acceptance and phone-delivery qualification are separate steps.
Keep `npx skills` for hosts where you use the skill independently.

## Removal

`greatping uninstall --dry-run` previews cleanup without changes.
`greatping uninstall` confirms removal of detected integrations, pairing and
local state. Recognized global installs are removed through their original
manager after ownership verification; source checkouts are preserved. Changed or unowned files are reported
and preserved. See the [CLI removal reference](apps/cli/README.md#removal).

## This repository

| Path | Contents |
|---|---|
| [`apps/cli`](apps/cli) | The `greatping` command, hooks, MCP server ([command reference](apps/cli/README.md)) |
| [`packages/protocol`](packages/protocol) | Request and response types shared with the service |
| [`skills/greatping`](skills/greatping) | The agent skill |
| [`plugins`](plugins) | Claude Code, Codex and Cursor plugins; OpenCode, Pi, Kilo CLI and DeepSeek Harness adapters and guides |

It is published from GreatPing's internal monorepo; the service and the mobile apps are not open source. See [CONTRIBUTING.md](CONTRIBUTING.md), [SUPPORT.md](SUPPORT.md),
[SECURITY.md](SECURITY.md) and [community conduct](CODE_OF_CONDUCT.md).

## Contact

For help with GreatPing or private support questions, email
[support@greatping.com](mailto:support@greatping.com). Reproducible CLI bugs and
feature proposals can also be posted as [GitHub issues](https://github.com/nobottomline/greatping/issues).
See [SUPPORT.md](SUPPORT.md) for compatibility and reporting guidance.

Report security vulnerabilities privately to
[security@greatping.com](mailto:security@greatping.com) or through
[GitHub private reporting](https://github.com/nobottomline/greatping/security/advisories/new).
See [SECURITY.md](SECURITY.md); do not disclose vulnerabilities in public issues.

## License

[MIT](LICENSE)
