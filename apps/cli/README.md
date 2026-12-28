# SkillsCat CLI

Install a published skill using its exact slug:

```sh
npx skillscat add <slug>
```

Check the CLI version with `npx skillscat --version`. The guided menu,
interactive search, JSON lists, and private install flag below require 0.3.0
or later. On older versions, open a private skill on the website and choose
**Download ZIP**. Keep `--private` in any command for a private skill.

Run `npx skillscat` on its own in an interactive terminal for a guided menu.
Use the arrow keys and Enter to preview a skill, go back to results or move
between pages. Choosing an entry opens a preview. Installation has a separate
step where you review agents, paths and any warnings. Use `--help` to see all
commands.

## Find and install published skills

```sh
npx skillscat search "code review" -i
npx skillscat search "code review" --limit 10 --page 2 --json
npx skillscat add owner/repo --list
npx skillscat info owner/repo
```

`search` prints results by default. `-i` enables interactive browsing. For scripts,
`search --json` returns one object with `skills`, `total`, `page` and `limit`.
Page numbers start at 1. Each page holds 1–50 results (default 20).

The repository list shows each indexed skill's published slug and directory.
`info` also inspects the repository source. Use the slug from either table to
install a specific skill. A GitHub or GitLab URL can install directly from a
repository. Use `--repo` to choose repository discovery explicitly when the
same identifier might also be a published slug.

In an interactive terminal, use Space to choose skills from a multi-skill
repository and to change the preselected target agents. Press Enter to review
the plan and confirm it. For scripts, supply `--agent`, optionally select skills
with `--skill`, and pass `--yes`. On both registry and local installs, `--yes`
keeps conflicting files. Add `--force` to replace them.

Private, unlisted, and uploaded skills use the registry's file bundle. If it
is unavailable, retry the installation when the registry is back. For a public
skill with a published repository URL, the CLI can also fetch the files from
that repository.

## Find private skills

```sh
npx skillscat login
npx skillscat search --private -i
npx skillscat search "review" --private --json
npx skillscat add <slug> --private
```

Use `--private` with an authenticated account or a token with read access.
The private library includes personal uploads, organization skills and active
shares. Email shares require a verified email. Copy the exact slug from search or
[the private library](https://skills.cat/user/skills?view=private). A private
install stops when access expires or the slug is no longer private. It never
falls back to a similarly named public repository. Revoking a share prevents
future downloads and leaves existing local copies in place.

## Set up a private team

Create a **Private organization** in [Organizations](https://skills.cat/user/organizations).
SkillsCat generates a team slug. The profile and roster are visible to members
and all skills stay private. The organization type is fixed at creation.
Use the exact publishing command from the team's **Skills** settings.

Owners can invite a teammate with a linked GitHub username or an exact SkillsCat
ID. Anyone with an account can copy their own ID from **Organizations**. The
recipient joins by accepting the invitation in **Messages**. Owners can revoke
pending invitations. To share just one skill, grant access from **Manage**
on that skill. A separate grant can remain active after a member leaves.
Organization tokens belong to the team. Revoke and replace any token the former
member could use, and review direct shares separately.

## Publish a private bundle

```sh
npx skillscat publish ./my-skill --private
npx skillscat publish ./my-skill --org <team-slug> --private --yes
```

Review the folder before starting. Preview sends the text files to the configured
registry for validation. Remove credentials and unrelated files first. The CLI
blocks common credential filenames, including `.env` and `.dev.vars`.
A verified GitHub organization can also publish publicly. The terminal asks you
to choose an audience, with private selected first. Scripts publishing to a
verified organization must pair `--yes` with `--private` or `--public`.
The published slug is permanent. Review it before confirming, or use `--name`
to choose a different title.

## Manage installations

```sh
npx skillscat list --agent codex
npx skillscat list --all --json
npx skillscat update <slug> --project --check
npx skillscat update <slug> --project
npx skillscat remove <slug> --agent codex
```

`list` shows the current project's installed directories, including manually
installed skills. Use `--global` for user directories or `--all` for both.
Registry installations show their exact slugs. `update` and `remove` accept
those slugs or skill names. `remove` also accepts the directory name of a
manually installed skill and reports a missing target with a nonzero exit code.
In an interactive terminal, `remove` shows the exact directories before
deletion and defaults to cancel. Use `--yes` to skip this confirmation. A name
that matches multiple sources still requires an exact slug or a narrower
`--agent` selection. Agents sharing a project directory use the same physical copy.

By default, `update` checks tracked installations across all known projects and
global directories. Use `--project` or `--global` to limit the scope, optionally
together with `--agent`. `--check` previews available updates and prints a
command for the same selection. In a terminal, review the destinations and
confirm before replacing local changes. Press Enter to cancel. `--yes` skips
the confirmation and keeps the security checks enabled.

New registry installations remember the registry URL, visibility, and the
skill ID when the server supplies it. If you switch registries, update stops
before sending the slug, and audit checks only the local files. Restore the
original registry to update that installation. If the slug now points to a
different skill or its visibility has changed, review it before reinstalling.
Older records without this information can be refreshed by reinstalling from
the original registry.

Installs and updates prepare files in a temporary directory before replacing
each agent's copy. A companion-file write failure preserves that copy and its
installation record.

## Install local skills

```sh
npx skillscat install .
```

The CLI recursively finds `SKILL.md` files in the current directory, validates
their `name` and `description` frontmatter, and displays a table with names,
paths, and descriptions. Select skills and agents with Space, then press Enter
and confirm the destinations. Installations default to the current project;
use `--global` to install to your user directories.

Scripts, templates, references, and other companion files are included. Nested
skills are separate bundles. Dependency, build, Git, and cache directories and
symbolic links are skipped. Discovery and bundle size limits keep scans bounded.
Tracked installation copies are excluded from recursive discovery, so repeating
`install .` uses the original sources. A directory matching a registry slug is
only treated as local with an explicit path such as `./owner/skill`.
If two selected skills resolve to the same destination, choose one by its
relative path. Existing different content requires confirmation or `--force`.
Overlapping destinations are rejected. Local writes are prepared in a temporary
directory; write failures leave the original bundle intact, and failed directory
replacement restores the previous version. If filesystem permissions prevent
restoration, the CLI reports where the original backup is preserved.

```sh
# Inspect without installing
npx skillscat install . --list

# Select names or relative source paths and agents explicitly
npx skillscat install . --skill code-review templates/docs --agent claude codex

# Install all discovered skills without prompts
npx skillscat install . --agent codex cursor --yes

# Install from another directory to global agent directories
npx skillscat install ./my-skills --global-agent claude codex
```

Without `--agent`, interactive installs offer all supported agents and preselect
detected agents, falling back to `.agents`. With `--yes`, the CLI uses those
detected targets automatically; different existing content is skipped unless
`--force` is supplied. `add`, `install`, and `i` accept the same local sources.

Local installs are tracked alongside registry installs. `skillscat update`
refreshes them from their original local directories, including changed or
removed companion files. Keep those directories available for future updates.

After installation, logged-in users can choose skills to publish to SkillsCat.
Each selected skill uses the existing metadata preview, visibility rules, and
publishing confirmation. The interactive guide publishes the installed file
snapshot, keeping excluded build files and subsequent source edits out of that
submission. Uploads accept UTF-8 text bundles with up to 50 files, 512 KiB per
file, and 5 MiB in total; skills outside these limits remain installed locally.
Declining leaves the installation complete. `--yes`
only automates installation and prints a `skillscat publish <path>` next step
for logged-in users; it never publishes automatically. Local installation does
not send registry installation statistics or submit repositories for indexing.
Publishing errors are reported while other selected skills can still be
published; successful local installations remain available.

## CLI interaction style

Human-facing commands share the presentation helpers in `src/utils/core/ui.ts`
and selection/confirmation helpers in `src/utils/core/prompts.ts`:

- Lists and installation plans use the same titled tables. At narrow terminal
  widths, long rows switch to labeled fields so names, slugs, source paths, and
  installation destinations stay complete and copyable.
- Metadata and previews use the same bordered panels. Panels wrap text by
  terminal columns and keep Chinese text, combining characters, and emoji intact.
- Single selection uses arrow keys; multiple selection adds Space to toggle.
  Both require an interactive terminal and use Inquirer's standard cursor, accent,
  and keyboard guidance. In scripts, pass explicit selection flags such as
  `--yes`, `--skill`/`--agent`, or `--reason` as appropriate for the command.
- Confirmations show `[Y/n]` or `[y/N]`. Only empty input with a declared yes
  default, `y`, or `yes` approves an action. Publishing remains opt-in; unpublishing
  retains exact-slug confirmation unless `--yes` is explicitly supplied.
- Success and information go to stdout; warnings and errors go to stderr, using
  shared symbols and colors. Cancellation is an information state. Progress
  animates in a terminal and uses static lines in redirected output.
- Ctrl+C in a selection or confirmation exits as cancellation without performing
  the pending action. Installations completed before cancellation remain tracked;
  an input stream closing unexpectedly remains an error.
- Action hints use dim explanatory text and accented commands. New native
  install examples use exact published slugs.

Use these helpers for new commands instead of introducing another prompt or
status format. Document output from `view --output html|markdown` and values
from `config get` retain their plain output for piping.
Verbose diagnostics go to stderr. `config get registry` prints the effective
URL, including when the default is active.
