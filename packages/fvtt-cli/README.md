# `@arcanedesk-cli/cli`

`arcane-fvtt` is the open-source Chrome DevTools Protocol adapter for the Arcane Desk Foundry SDK. It connects to a Foundry Virtual Tabletop browser page that the user already opened and authenticated, then exposes explicit, JSON-oriented commands backed by `@arcanedesk/foundry-sdk`.

This is an unofficial integration and is not affiliated with or endorsed by Foundry Gaming LLC. The package does not include Foundry Virtual Tabletop, a license key, game content, or a browser profile. Users must provide and activate their own licensed Foundry installation.

## Dependency direction

```text
arcane-fvtt CLI
  -> CDP transport
  -> @arcanedesk/foundry-sdk contracts and in-page runtime
  -> an already open Foundry browser page
```

The CLI owns CDP connection, target selection, command parsing, and JSON output. The SDK is the sole source of the injected runtime and its protocol contracts. It is an internal monorepo package: the CLI build bundles it into `dist/cli.js`, so users install only `@arcanedesk-cli/cli` and never install the SDK separately.

## Install

The supported setup order is: install the thin skills from this GitHub
repository with the official Skills CLI, let `arcane-fvtt-setup` install or
update this CLI, pull the domain skill bundle with `arcane-fvtt skill pull`,
then let `arcane-fvtt-router` route tasks. The CLI remains the formal entry for
CLI install and update; it is not an offline fallback for anything else.

```bash
npm install --global @arcanedesk-cli/cli
arcane-fvtt --help
```

This is intentionally a command-line-only package and has no supported
JavaScript library entry point. The internal SDK is bundled at build time and
is not a runtime npm dependency.

For repository development:

```bash
npm install
npm run build:sdk
npm run build --workspace @arcanedesk-cli/cli
node packages/fvtt-cli/dist/cli.js --help
```

## Compatibility: install the setup and router skills from the CLI

The primary installer for the two thin agent skills is the official Skills CLI,
using the canonical `skills/` directory at the root of this GitHub repository:

```bash
npx skills add tanis90/arcanedesk --skill arcane-fvtt-setup arcane-fvtt-router --agent kimi-code-cli --copy -y
```

Kimi Code CLI uses `.agents/skills/` for project installs and
`~/.agents/skills/` for global installs. Other agents can omit `--agent` and
choose interactively. Updates use
`npx skills update arcane-fvtt-setup arcane-fvtt-router -y`, adding `-g` for a
global install. The Skills CLI manages `skills-lock.json`, the source commit,
and content hashes; no separate npm package or release workflow is needed.

The top-level `install` command below is retained as a compatibility entry for
CLI 0.2.0. It copies the same two skills out of the installed CLI package; it
does not download remote content, install domain bundles, modify `PATH`, or
change agent configuration. Use the official Skills CLI for new installs and
updates.

```bash
# Show the plan; writes nothing
npx @arcanedesk-cli/cli install --out <agent-skills-dir> --dry-run

# Install after reviewing the plan
npx @arcanedesk-cli/cli install --out <agent-skills-dir> --yes

# Update an existing managed install
npx @arcanedesk-cli/cli install --out <agent-skills-dir> --update --yes
```

`--out` is required and is never guessed. The command creates two directories
and nothing else:

```text
<agent-skills-dir>/
  arcane-fvtt-setup/
    SKILL.md
    .arcane-fvtt-install.json
  arcane-fvtt-router/
    SKILL.md
    .arcane-fvtt-install.json
```

Each manifest records the source package, the CLI version that installed it,
the skill frontmatter version, and the `SKILL.md` SHA-256. Behavior:

- `--dry-run` (or a run with pending changes and no `--yes`) prints the same
  JSON plan and writes nothing.
- Repeating the command with the same CLI version and content reports
  `unchanged` and does not rewrite files.
- A version or content change requires an explicit `--update`; `--update` on a
  directory that was never managed fails with `INPUT_INVALID`.
- Existing directories without the install manifest are refused with
  `OUTPUT_FILE_EXISTS`. A managed skill whose `SKILL.md`, manifest, or file set
  was edited is refused instead of being silently repaired or deleted.
- Both skills are validated before any write. Staging and backups live next to
  the target directories and are removed on success or rolled back on failure,
  so a failed update does not leave a new Setup next to an old Router.
- Other skills in `<agent-skills-dir>` are never touched.
- Directory and file modes follow the existing `skill pull` behavior
  (`0700`/`0600` where POSIX modes apply).

The compatibility command writes its own `.arcane-fvtt-install.json` metadata.
New installs and updates use the official Skills CLI and its
`skills-lock.json`, not the CLI's compatibility installer.

## Connect to a browser

Start Chrome or another Chromium-based browser with a dedicated profile and a loopback-only debugging port:

```text
--remote-debugging-address=127.0.0.1
--remote-debugging-port=9230
```

Then open and sign in to the Foundry page directly in that browser. Credentials are entered in Foundry, not passed to ordinary CLI commands.

```bash
arcane-fvtt --port 9230 tabs
arcane-fvtt --port 9230 --target-url http://127.0.0.1:30000 doctor
arcane-fvtt --port 9230 --target-url http://127.0.0.1:30000 world-info
arcane-fvtt --port 9230 --target-url http://127.0.0.1:30000 combat-snapshot
```

`--target-url` accepts an absolute Foundry origin (for example,
`http://127.0.0.1:30000`) or one complete tab URL. Origin matching compares the
parsed origin exactly; complete-URL matching compares the entire normalized URL.
It never performs substring matching. If more than one `/game` tab still matches,
the CLI fails closed instead of choosing the first tab. Run `tabs` and pass the
chosen tab's exact CDP id with `--target-id <id>` to disambiguate identical URLs.
When both selectors are present, both must match. The equivalent environment
variables are `ARCANE_FVTT_TARGET_URL` and `ARCANE_FVTT_TARGET_ID`.

## JSON input

Commands with `--json` accept a JSON literal, `@file.json`, or `@-` for stdin. Prefer stdin for dynamic values so the shell cannot rewrite quotes:

```bash
arcane-fvtt --port 9230 execute-turn --json @turn.json
```

PowerShell treats an unquoted `@` specially, so quote file inputs there:

```powershell
arcane-fvtt --port 9230 execute-turn --json '@turn.json'
```

## Command groups

Connection and diagnostics:

```text
tabs
login
doctor
wait-ready
page-reload
screenshot
bring-front
```

Read-oriented operations include world, scene, actor, token, item, activity, combat, catalog, and turn-context inspection. Explicit write operations include token state changes, action execution, combat advancement, asset upload, and actor maintenance. Run `arcane-fvtt --help` and `arcane-fvtt <command> --help` for the authoritative list.

## Security model

- Normal commands call a fixed SDK action allowlist; they do not accept runtime JavaScript.
- `debug-eval` is a maintainer escape hatch and remains disabled unless `ARCANE_FVTT_DEBUG_EVAL=1` is set explicitly.
- Password-bearing login requires an exact expected origin. Use `ARCANE_FVTT_PASSWORD` or `--password-file`; there is intentionally no plaintext `--password` flag.
- Write operations are non-idempotent after dispatch. An interrupted generic write fails with `FOUNDRY_SDK_RUNTIME_INTERRUPTED` and machine-readable `status: "indeterminate"` / `retry: false` details; `execute-turn` returns the equivalent typed receipt. Reconcile from fresh state rather than blindly retrying.
- Do not expose the CLI debugging escape hatch directly to an autonomous agent.

## Development

```bash
npm run build:sdk
npm run typecheck --workspace @arcanedesk-cli/cli
npm test --workspace @arcanedesk-cli/cli
npm run build --workspace @arcanedesk-cli/cli
```

Real Foundry integration tests require a user-provided licensed installation and are not part of the default public CI. Unit and contract tests use controlled fixtures and mocked page state.

## License

Apache-2.0. See the repository root `LICENSE` and `NOTICE` files.
