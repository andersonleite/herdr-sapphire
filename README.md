# herdr-sapphire

A [Herdr](https://herdr.dev) layout, `sapphire`, in dark and light, with the zsh prompt that goes
with it. Purple accent, spaces with colored avatars and `[tag]` groups, Files / Changes / Graph
panels with GitHub syntax colors (dark or light to match), Claude Code following the terminal
background.

## Install on a new machine

Prerequisites: macOS with Herdr installed and opened once (so `~/.config/herdr-app` exists),
`node`, `git`, `python3` and zsh on the PATH (`brew install node` is enough on a fresh Mac).

```sh
git clone https://github.com/andersonleite/herdr-sapphire ~/Developer/herdr-sapphire
cd ~/Developer/herdr-sapphire && ./install.sh
```

`install.sh` is idempotent (run it again after `git pull`). It does four things:

1. Appends **one line** to `~/.zshrc` (marked `# herdr-sapphire`): puts `bin/` on the PATH and
   sources `shell/prompt.zsh`. Nothing else in `.zshrc` is touched.
2. Sets `"theme": "auto"` in `~/.claude/settings.json` (merged, other keys kept) so Claude Code
   follows the terminal's light/dark background.
3. Copies `layouts/sapphire.*`, `themes/sapphire*.json`, `mods/{sapphire-spaces,sapphire-tabs,
   sapphire-files,sapphire-changes,git-graph}` and `highlight/` into `~/.config/herdr-app`
   (overwriting those names only, nothing else), runs `herdr-app check` on each mod and
   switches the window to the layout. If the switch fails, pick `sapphire` with `ctrl-shift-l`.
4. Warns if `node`, `git` or `python3` are missing.

Then open a new terminal (or `source ~/.zshrc`).

What the mods do outside their folders, for the record: they run `git` (status, log, diff,
worktrees) in the spaces' repos, `sh -c` for a few git pipelines, and `node` on
`~/.config/herdr-app/highlight/highlight.mjs` to color diffs. No network access.

## Use

- `sapphire light` / `sapphire dark` / `sapphire toggle` / `sapphire status` — switches the whole
  Herdr window live (writes `appearance` in `~/.config/herdr-app/settings.json`). UI, the code
  panels and the terminals with Claude Code follow. Claude Code sessions that were already open
  before `install.sh` need `/theme` → auto once.
- Prompt: folder, git branch, `●` staged `✚` unstaged `?` untracked `⇡n ⇣n` ahead/behind, green
  when clean, yellow when dirty; `❯` red after a failed command; commands longer than 5 s show
  their duration on the right; `user@host` only over SSH.
- Spaces named `[x] …`, `[xy] …` or `[xyz] …` form a group: same avatar color, tag shown on the
  avatar, tag hidden from the name.
- Code navigation (Files panel, js/ts/jsx/tsx files), all by text (`git grep`), no parser:
  - hold ⌘ or ⌥: the row under the pointer lights;
  - ⌘-click a name: where it is defined (one hit: straight there, the line lit for a moment;
    several: a list by file to pick from, click outside to close). Same-named things in other
    scopes show up too;
  - ⌘-click a quoted path (`"./lib.js"`): that file;
  - ⌥-click a name: every line that uses it, by file;
  - ↩ in the header: back to where you came from;
  - search box: `/text` searches inside the folder's files (any case, docs included), one row
    per line; ↑/↓ and Enter or a click opens the file at that line.
- Changes panel: click a diff line to select it, ⇧-click to extend; ⌘C copies the lines as
  code (no `+`/`-`), ⌥⌘C copies them headed by `path:start-end` in a fenced block, for pasting
  to an agent (removed lines left out, so the code matches the file at those lines); Esc clears.
  Double-click a name in the diff: every occurrence in it lights up, the header shows how
  many are here and in the whole repository, and changed files that use it get a count;
  open one and the name stays lit. Double-click it again or Esc to clear. Whole lines only: the list reports clicks per row, not drags.

## Layout of this repo

```
layouts/sapphire.json      the layout (theme: { light: sapphire-light, dark: sapphire })
layouts/sapphire.svg       its preview in Herdr's layout picker
themes/sapphire.json       dark theme
themes/sapphire-light.json light theme (off-white, purple accent, GitHub Light ANSI)
mods/sapphire-*            spaces, tabs, files, changes (forks of Herdr's shipped mods)
mods/git-graph             the Graph panel
highlight/                 Shiki syntax colors (GitHub dark/light) for Files, Changes and Graph
shell/prompt.zsh           pure zsh prompt, no dependencies
bin/sapphire               the light/dark switch
install.sh · export.sh
```

## Develop

On the machine where the layout is developed, `~/.config/herdr-app` is the source of truth
(Herdr hot-reloads it) and holds an empty `.sapphire-dev` marker file: there `install.sh` skips
step 3, and `./export.sh` copies the layout from Herdr into this repo to commit. Everywhere
else, the repo is the source and `install.sh` copies it into Herdr.

The Shiki bundle (`highlight/shiki.mjs`) is built from `highlight/shiki.entry.mjs`; the build
command is in its header (run it in a scratch folder). Shiki never runs inside a mod: the
mods' runtime is small and shared, and a large file ran it out of memory.

Not listed on herdr.dev on purpose (no `herdr-layout` topic); it would need a `RECIPE.md`
and `preview.png` first.

## Credits and license

`mods/sapphire-spaces`, `sapphire-tabs`, `sapphire-files` and `sapphire-changes` started as
copies of the mods Herdr ships (Apache 2.0); the Shiki bundles are built from
[shiki](https://github.com/shikijs/shiki) (MIT) with GitHub's `github-dark-default` /
`github-light-default` themes. This repo is Apache 2.0 too (see `LICENSE`).
