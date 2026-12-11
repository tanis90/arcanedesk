# `@arcanedesk-cli/skill-hub`

Zero-dependency installer for the two thin Arcane FVTT agent skills:
`arcane-fvtt-setup` and `arcane-fvtt-router`. It is plain Node.js ESM with no
runtime dependencies, no build step, no consumer install scripts, and no
`postinstall` behavior.

## Install order

The supported order is:

1. Install the thin skills with this package.
2. Let `arcane-fvtt-setup` install or update `@arcanedesk-cli/cli`.
3. Download the domain skill bundle with `arcane-fvtt skill pull`.
4. Let `arcane-fvtt-router` route tasks to the needed domain skills.

`npx @arcanedesk-cli/cli install` remains a compatibility entry for CLI 0.2.0,
which copies the same two skills out of the CLI package. New installs and
updates use this package.

## Usage

```bash
# Show the plan; writes nothing
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --dry-run

# Install after reviewing the plan
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --yes

# Update an existing managed install
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --update --yes
```

`--out` is required and is never guessed. The command creates or updates only:

```text
<agent-skills-dir>/
  arcane-fvtt-setup/
    SKILL.md
    .arcane-fvtt-install.json
  arcane-fvtt-router/
    SKILL.md
    .arcane-fvtt-install.json
```

Every successful call prints one JSON envelope:

```json
{
  "ok": true,
  "data": {
    "source": "@arcanedesk-cli/skill-hub",
    "sourceVersion": "0.1.0",
    "out": "<agent-skills-dir>",
    "dryRun": false,
    "changed": true,
    "requiresConfirmation": false,
    "skills": [
      {
        "slug": "arcane-fvtt-setup",
        "path": "<agent-skills-dir>/arcane-fvtt-setup",
        "status": "installed",
        "skillVersion": "1.2.0",
        "sourceVersion": "0.1.0",
        "sha256": "<sha256 of SKILL.md>"
      }
    ]
  }
}
```

## Behavior

- `--dry-run`, or a run with pending changes and no `--yes`, returns the same
  JSON plan with `dryRun: true` and writes nothing.
- Repeating the command with the same source version and content reports
  `unchanged` and does not rewrite files.
- A source version or content change requires an explicit `--update`.
  `--update` on a directory that was never managed fails with
  `INPUT_INVALID`.
- Both skills are fully validated before any write. Writes go through a
  staging directory next to the targets and use backups, so a failed update
  rolls back both skills instead of leaving a new Setup next to an old Router.
  Temporary and backup directories are removed.
- Existing directories without the install manifest are refused with
  `OUTPUT_FILE_EXISTS`. A managed skill whose `SKILL.md`, manifest, or file set
  was edited, lost a file, gained an extra file, or has an invalid manifest is
  refused instead of being silently repaired or deleted.
- Other skills in `<agent-skills-dir>` are never touched.
- Directory and file modes are `0700`/`0600` where POSIX modes apply.

## Legacy CLI 0.2.0 installs

CLI 0.2.0 wrote manifests with
`source=@arcanedesk-cli/cli/skill-hub`. When the legacy `SKILL.md` hash, file
set, and frontmatter version still match that manifest exactly, an explicit
`--update` migrates the directory to `source=@arcanedesk-cli/skill-hub` and the
current skill content. Any user modification is still refused.

Manifests written by this package are not migrated back by the old CLI
installer; use this package for future updates.

## Development

```bash
node --test test/*.test.mjs
npm pack --dry-run
node scripts/smoke-packed.mjs
```

The packed smoke test runs `npm pack`, installs the tarball into a temporary
consumer outside the monorepo, executes `arcane-skill-hub install --out ... --yes`
through `npm exec`, verifies byte-identical skills and manifests, then confirms
a repeated install reports `unchanged`.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.