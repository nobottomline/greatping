# GreatPing for OpenCode

Native OpenCode adapter. Requires an installed GreatPing CLI (>=0.4.0) and Node.js >=22.20.0.
No runtime download, pairing or PATH edits.
One entry serves both plugin systems: OpenCode 1.x (>=1.18.34) and OpenCode 2
(>=2.4.0).

Use `greatping setup opencode --yes` to install the bundled adapter offline,
then restart the host. `greatping doctor` checks the launcher and ownership.
Completion alerts default on; `--no-finished` disables them.

See [coverage, distribution and qualification](https://github.com/nobottomline/greatping/blob/main/plugins/native-adapters.md).
Generated from canonical sources by `scripts/build-agent-plugins.mjs`.
