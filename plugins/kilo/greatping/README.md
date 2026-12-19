# GreatPing for Kilo CLI

Native Kilo CLI adapter. Requires an installed GreatPing CLI (>=0.6.0) and Node.js >=22.20.0.
No runtime download, pairing or PATH edits.
Qualified with Kilo CLI 7.8.40; later 7.x releases load too, earlier ones and prereleases do not.

Use `greatping setup kilo --yes` to install the bundled adapter offline,
then restart the host. `greatping doctor` checks the launcher and ownership.
Completion alerts default on; `--no-finished` disables them.

See [coverage, distribution and qualification](https://github.com/nobottomline/greatping/blob/main/plugins/native-adapters.md).
Generated from canonical sources by `scripts/build-agent-plugins.mjs`.
