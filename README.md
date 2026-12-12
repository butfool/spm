# spm

Declarative skill management for AI coding agents.

`spm` keeps the skills used by Claude Code, Codex, Cursor, and other coding
agents in a small `skills.yaml` file. Add a skill once, commit the manifest,
and let every checkout recreate the same symlinks with `spm install`.

```console
$ spm add github:vercel-labs/agent-skills:vercel-react-best-practices
1 skill → .agents/skills
✓ vercel-react-best-practices linked → .agents/skills/vercel-react-best-practices

$ spm install
1 skill → .agents/skills
· 1 already up to date
```

- **Declarative** — `skills.yaml` is the source of truth.
- **Machine-local overrides** — `skills.local.yaml` adds what only this machine needs, and spm never edits it.
- **Agent-friendly** — install the same skills into one or several agent directories.
- **Local and remote** — use local folders, registered collections, or GitHub repositories.
- **Safe to repeat** — installation is idempotent and preserves unrelated files and links.
- **Easy to inspect** — state lives in YAML manifests and filesystem symlinks, with no database.

## Requirements

- Node.js 20.19 or newer
- Git, when installing skills from GitHub

## Installation

Install the command globally with npm:

```bash
npm install -g @butcool/spm
```

From a checkout:

```bash
git clone https://github.com/butfool/spm.git
cd spm
npm ci
npm run build
npm link
```

Verify the command is available:

```bash
spm --version
```

## Quick start

### Create a project manifest

Run this from the project directory:

```bash
spm init
```

This creates a `skills.yaml` file with `.agents/skills` as the default install
directory.

### Add a skill

Install one skill from GitHub:

```bash
spm add github:owner/repository:skill-name
```

Install every skill from a GitHub repository:

```bash
spm add github:owner/repository:*
```

Install a standalone skill directory from your machine:

```bash
spm add path:~/Code/skills/my-skill
```

`spm add` updates `skills.yaml` and creates the required symlinks immediately.

### Share the manifest

Commit `skills.yaml` with the project. Other contributors can restore the same
skills after cloning:

```bash
spm install
```

> [!TIP]
> Use `spm install --frozen` in continuous integration to verify that every
> declared skill is available and correctly linked without fetching or writing
> anything.

### Machine-local overrides

`skills.local.yaml` sits next to the manifest and states what only this machine
needs: an absolute path into a checkout, a skill kept out of the committed list,
an install directory added here and nowhere else. Both files are read the same
way, and every command accepts either of them as the scope's manifest:

```yaml
# skills.local.yaml
repositories:
  uos:
    type: local
    path: ~/Code/Work/Tools/uos-cli

aliases:
  uos-skills: local:uos:*

skills:
  - path:~/Code/Work/Tools/uos-cli/skills/uos-usage
```

spm reads this file and never writes it. `spm add`, `spm remove`, `spm
repository` and `spm alias` all edit `skills.yaml`; a name the overlay states is
reported as such instead of being rewritten. That split is what makes the pair
safe to sync: `skills.yaml` goes into git or a dotfile manager, and
`skills.local.yaml` stays out of both.

The overlay is available in both scopes: `<project>/skills.local.yaml` for a
project, and `~/.config/spm/skills.local.yaml` for the global scope. Every
section of the manifest format can appear in it.

## Using local skill repositories

A local repository is a directory containing one or more skill directories.
Register it once on the machine:

```bash
spm repository add ~/Code/Skills/Obsidian --name Obsidian
```

Search its skills:

```bash
spm find obsidian
```

Add one skill or the complete repository to the current project:

```bash
spm add local:Obsidian:obsidian-tasks
spm add local:Obsidian:*
```

The project manifest stores the repository name. Its filesystem path stays in
the machine-level manifest at `~/.config/spm/skills.yaml`.

The same holds for a path only this machine has: state the declaration in
`skills.local.yaml` and leave the committed manifest portable.

> [!NOTE]
> A directory containing `SKILL.md` at its root is a standalone skill. Add it
> with `spm add path:<directory>`. Register its parent directory when the parent
> contains a collection of skills.

## Manifest format

A typical project manifest looks like this:

```yaml
installDirs:
  - .agents/skills
  - .claude/skills

external:
  - codex-reviewer

skills:
  - github:vercel-labs/agent-skills:vercel-react-best-practices
  - local:Obsidian:obsidian-tasks
  - path:../shared/skills/team-conventions
```

Every declared skill is linked into every `installDirs` entry. Relative paths
resolve from the directory containing `skills.yaml`.

`external:` hands names to the other tools that share the install directories.
spm never creates or repoints these names, and every entry another tool put
there is left alone. Ownership decides the rest: a link spm itself created on
such a name is removed by an install, because the manifest says the name is no
longer spm's. A whole-repository declaration installs every member except the
external ones. Declaring the same name in `skills:` as well is refused,
because the manifest would be saying two opposite things at once.

The list is per manifest: a project's `external:` covers that project's install
directories, and the global manifest's covers the global install. It is written
by hand, like the rest of the file.

An install directory must stay inside the directory containing `skills.yaml`;
for the global manifest, inside your home directory. A manifest that points
somewhere else is refused, so a committed `skills.yaml` cannot make `spm install`
write links elsewhere on the machine. An install directory may also not contain,
or sit inside, the source cache.

Projects can also declare a repository that belongs only to that project:

```yaml
installDirs:
  - .agents/skills

repositories:
  shared:
    type: local
    path: ../shared/skills

skills:
  - local:shared:*
```

Running `spm install` creates the repository registration and installs its
skills from this manifest.

## Overlay merge rules

A scope's effective manifest is `skills.yaml` with `skills.local.yaml` merged
on top, and the file that states each declaration is what messages and
`spm list` report. Sections that hold a list grow; sections keyed by name are
overridden entry by entry:

- `installDirs:` — the union of both files, committed entries first, duplicates
  dropped. An overlay can add an install directory without restating the rest.
- `repositories:` and `aliases:` — a name stated in both files takes the
  overlay's value; names stated in one file are unaffected.
- `external:` — the union, sorted. A name either file hands to another tool is
  another tool's.
- `skills:` — the union. An overlay naming a whole repository does not erase the
  committed file's individual declarations, because the view has to say which
  file states what; a skill reached twice from the same directory installs once.

When neither file exists, the scope declares nothing. `skills.yaml` is still the
file spm writes, which is why `spm init` creates it and nothing else.

## Skill specifiers

| Specifier | Selects |
| --- | --- |
| `github:owner/repository:skill` | One skill from GitHub |
| `github:owner/repository:*` | Every skill from a GitHub repository |
| `local:name:skill` | One skill from a registered local repository |
| `local:name:*` | Every skill from a registered local repository |
| `path:../path/to/skill` | One standalone skill directory |
| `alias:name` | One machine-level skill alias |

The command line also accepts shorter forms:

```bash
spm add owner/repository:skill-name  # GitHub repository
spm add Obsidian:obsidian-tasks      # known local repository
spm add ./skills/my-skill            # local path
spm add skill-name                   # unique match in registered repositories
```

Canonical coordinates are always written to `skills.yaml`, which keeps the
manifest explicit and predictable.

## Common commands

| Command | Description |
| --- | --- |
| `spm init [dir]` | Create a project manifest |
| `spm add <spec...>` | Declare and install skills |
| `spm install` | Restore everything declared by the manifest |
| `spm remove <spec...>` | Remove declarations and their managed links |
| `spm list` | Show declared skills and link status |
| `spm find [query]` | Search registered repositories |
| `spm info <spec>` | Show details for one skill |
| `spm doctor [--fix]` | Diagnose and repair manifest/link problems |
| `spm validate <path...>` | Lint SKILL.md files against the agentskills.io rules |
| `spm update [spec...]` | Refresh GitHub repositories and relink skills |
| `spm clean [--dry-run]` | Remove unreferenced source-cache entries |
| `spm repository add\|remove\|list` | Manage local repositories |
| `spm alias add\|remove\|list` | Manage machine-level names for single skills |
| `spm config` | Show resolved configuration and paths |

Useful options:

- `-g, --global` operates on `~/.config/spm/skills.yaml` and its overlay, and
  installs relative to your home directory.
- `-f, --force` replaces a real file or directory that blocks an installation.
- `--no-prune` keeps managed links that the manifest no longer declares.
- `--json` provides machine-readable output on reporting commands.
- `-q, --quiet` prints errors only.

Run `spm <command> --help` for the complete options of a command.

`spm update` refreshes every GitHub repository the manifest uses one at a
time. A repository whose remote has been deleted or made private is reported
and skipped, the remaining repositories still refresh, and the relink step
still runs; the command exits non-zero and names the repositories that failed.

## Global skills and aliases

Install a skill for your user account with the global scope:

```bash
spm add -g github:owner/repository:skill-name
```

With the default configuration, global skills are linked into
`~/.agents/skills`.

Aliases give a standalone skill a reusable machine-level name:

```bash
spm alias add md-lint path:~/Code/md-lint/skills/md-lint
spm add alias:md-lint
```

Aliases define names only. Each project still decides whether to install them
through its own `skills.yaml`.

An alias, a repository path or a whole skill can also be stated in
`~/.config/spm/skills.local.yaml`, which is the machine-level file spm never
edits. That is where an absolute path belongs when the committed manifest is
shared with other machines.

## Configuration

Optional machine-level defaults live in `~/.config/spm/settings.yaml`:

```yaml
installDirs:
  - .agents/skills
  - .claude/skills
sourcesDir: sources
```

Set `SPM_HOME` to move the complete spm home directory. Without this variable,
spm uses `$XDG_CONFIG_HOME/spm` or `~/.config/spm`.

`sourcesDir` must resolve inside the spm home directory. A settings
`installDirs` value is confined like a manifest's: it must stay inside the tree
of whichever scope reads it, so `spm init` refuses an inherited default that a
project could not install into.

A local repository can include `skill-repository.yaml` at its root:

```yaml
name: my-skills
exclude:
  - drafts
  - archive
maxDepth: 3
```

This file provides the suggested registration name and controls skill
discovery inside that repository.

## Filesystem behavior

`spm install` reconciles every declared skill across every install directory:

- correct symlinks remain unchanged;
- missing symlinks are created;
- incorrect symlinks at declared skill paths are repointed;
- undeclared managed symlinks are removed;
- real files and directories are preserved unless `--force` is provided.

Ownership decides what counts as a managed link: a symlink whose target lives
in the source cache is spm's, and everything else belongs to whoever made it.
The same rule keeps `external:` names safe. A directory or symlink another
tool placed there is left alone, while a link spm itself created on such a name
is removed, because the manifest says the name is no longer spm's. `spm list`
prints those names with an `external` marker, and `spm install --frozen` treats
such a leftover link as out of date.

`spm doctor` reports two things about external names: one that is missing from
every install directory is a warning, since the tool that used to install it
may have gone; a link spm created on one of those names is an error until the
next `spm i` removes it.

Install directories are confined to the manifest's own tree, and `--force`
never lifts that confinement: it decides whether a blocking entry may be
replaced, not where the install may write.

Commands that write take a machine-level lock at `<SPM_HOME>/.lock` for the
duration of the run, so two spm processes cannot reconcile the same manifests
and cache at once. A lock left behind by a process that has exited is taken
over automatically. Manifests are replaced through a temporary file, so a
reader never sees a half-written file.

`spm doctor` exits non-zero when it reports an error, which is what makes it
usable as a continuous-integration gate. Warnings alone leave the run
successful.

Sources are cached below `~/.config/spm/sources/`. Local source entries are
symlinks to your working directories, so edits become available immediately.
GitHub sources are shallow clones that follow each repository's default branch.

> [!WARNING]
> `--force` can replace an existing real file or directory at a skill install
> path. Review the reported path before using it.

Preview source-cache cleanup before deleting anything:

```bash
spm clean --dry-run
spm clean
```

Cleanup removes cache entries that no live global or project manifest uses. It
never deletes the local directories targeted by `local:` or `path:` sources.
Both files of a scope count as a manifest here: a declaration made in
`skills.local.yaml` keeps its source in the cache, and a project that keeps its
whole manifest in the overlay is a clean root like any other.

## Valid skills

A discovered skill directory must contain `SKILL.md` with frontmatter similar
to:

```markdown
---
name: my-skill
description: Explain when and how an agent should use this skill.
---

# My skill
```

Skill names may contain lowercase letters, digits, dots, dashes, and
underscores. A skill name cannot begin with a dot. Discovery stops at a skill
directory, so its nested `references/` and `scripts/` directories remain part
of that skill.

Invalid `SKILL.md` files are reported with their paths and reasons. Commands
return a non-zero status so skipped skills remain visible in scripts and
continuous integration.

## Linting a SKILL.md

Discovery accepts a skill as soon as its frontmatter has a usable `name`. When
the file should also survive other clients and the agentskills.io rules, lint it
explicitly:

```console
$ spm validate .agents/skills/pdf-fill

~/project/.agents/skills/pdf-fill/SKILL.md
! Skill name "pdf_fill" uses '.' or '_' — portable agentskills.io names allow only lowercase letters, digits and hyphens [name]
  fix: Rename using hyphens only, e.g. my-skill

Summary: 0 errors, 1 warning across 1 file
```

`spm validate` accepts files or directories (walked recursively, skipping
`node_modules`, `dist`, and other vendored trees) and reports:

- **Frontmatter shape** — a missing block, broken YAML, or an unquoted colon in
  `description`.
- **Required fields** — `name` and `description`.
- **Name rules** — at most 64 characters, no leading/trailing or consecutive
  hyphens, no reserved `anthropic`/`claude` words, and a warning when the name
  uses `.` or `_` or differs from its directory.
- **Description rules** — at most 1024 characters, no XML/HTML tags.
- **Field restrictions** — `effort` and `shell` enums, `compatibility` at most
  500 characters, and a warning for unrecognised top-level fields.
- **Body rules** — non-empty, at most 500 lines, and every relative link in the
  body resolves to a real file. Warnings cover recommendations; `when_to_use`
  missing is one of them.

Any error exits with status 1, so it gates a commit or CI job. `--json` returns
the same findings as structured data. Linting never writes: it reads files, does
not touch the manifest, and takes no lock.

## Development

```bash
npm run dev -- --help
npm run typecheck
npm test
npm run build
```

Tests use isolated temporary home directories and never write to your real spm
configuration.

The complete design brief and acceptance criteria are available in
[`docs/PROMPT.md`](docs/PROMPT.md).
