// A lazy file browser for the focused pane's folder, with bounded read-only previews and a
// fuzzy search over every file in it (./fuzzy.js).
// Clone of Herdr's `files`: while a file is open, the tree stays docked on the right
// of the preview. The header's panel button hides or shows it (remembered), and the
// line between them drags to resize the tree (remembered; double-click for the default).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState, Scrollbar, TextView, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, appHome, shared, layout } from "herdr";
import { index, search } from "./fuzzy.js";
import { definitions, occurrences, SKIP } from "./definitions.js";

// Abre uma URL no navegador: `open` no macOS, `xdg-open` no Linux.
const openUrl = (url) => exec("sh", ["-c", 'if command -v xdg-open >/dev/null 2>&1; then xdg-open "$1"; else open "$1"; fi', "sh", url]).catch(() => null);

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const SEARCH_FILES = 20000, SEARCH_HITS = 200; // files the search knows, results it lists
const MARKDOWN = new Set(["md", "markdown", "mdx"]); // these open rendered, or as source: the header's two buttons
// GitHub's themes (github-dark-default / github-light-default), on the token kinds the
// built-in editor colors. Which one: the appearance now (settings().dark), read when drawing
// so a theme switch recolors without a reload.
const GITHUB_SYNTAX = {
  dark: {
    comment: "#8b949e", keyword: "#ff7b72", operator: "#ff7b72", string: "#a5d6ff", "string.escape": "#ff7b72",
    number: "#79c0ff", constant: "#79c0ff", boolean: "#79c0ff", function: "#d2a8ff", type: "#ffa657",
    variable: "#e6edf3", punctuation: "#e6edf3",
  },
  light: {
    comment: "#6e7781", keyword: "#cf222e", operator: "#cf222e", string: "#0a3069", "string.escape": "#cf222e",
    number: "#0550ae", constant: "#0550ae", boolean: "#0550ae", function: "#8250df", type: "#953800",
    variable: "#1f2328", punctuation: "#1f2328",
  },
};
const isDark = () => settings().dark !== false;
const syntax = () => GITHUB_SYNTAX[isDark() ? "dark" : "light"];
// JSON and the JavaScript family are drawn here instead of in the editor, one row per line,
// only the visible ones built. JSON: the editor colors a key like any other string, and
// GitHub doesn't (keys green, values blue). JS/TS/JSX/TSX and YAML: the editor has no TypeScript
// grammar and no color for tags, so Shiki tokenizes them with GitHub's own grammars and
// theme — in a separate program (highlight/highlight.mjs, run with node), as Changes and
// Graph do: the mods' runtime is small and shared, and Shiki inside it ran the window out
// of memory. The file shows plain at once and colors when the program answers (~0.5 s).
const SHIKI = { js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx", ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", yaml: "yaml", yml: "yaml" };
const SHIKI_MAX = 200000; // characters; bigger files stay in the editor
const COLOR_WAIT = 1500; // ms the panel waits for a file's colors before showing it plain
const JSON_SYNTAX = {
  dark: { key: "#7ee787", string: "#a5d6ff", literal: "#79c0ff", comment: "#8b949e", text: "#e6edf3" },
  light: { key: "#116329", string: "#0a3069", literal: "#0550ae", comment: "#6e7781", text: "#1f2328" },
};
const jsonColors = () => JSON_SYNTAX[isDark() ? "dark" : "light"];
const JSON_TOKEN = /("(?:[^"\\]|\\.)*"?)(?=(\s*:)?)|(\/\/.*|\/\*.*?(?:\*\/|$))|(-?\d[\w.+-]*|\b(?:true|false|null)\b)|(\s+)|([^\s"]+?)/g;
const ROW = 19, CHAR = 7.2; // px: a code line's height and a character's width at text size 12
// Go to definition and uses (Shiki-drawn files only): with ⌘ or ⌥ held the row under the
// pointer lights; ⌘-click on a name looks its definition up (./definitions.js) and opens it,
// or lists the candidates; ⌥-click lists every line that uses the name. ⌘-click on a quoted
// path opens that file. The search box's `/text` searches inside the folder's files.
const WORD = /[A-Za-z_$][\w$]*|[^A-Za-z_$]+/g;
const MARK_MS = 1800; // how long the line jumped to stays lit
// Double-click a name in a drawn file: every occurrence of it lights up (as in Changes), and
// the header shows how many; double-click it again to turn it off. It stays lit across files.
const DOUBLE_MS = 450, NAME = /[A-Za-z_$][\w$]*/g;
function wordPattern(word) { return new RegExp(`(?<![\\w$])${word.replace(/\$/g, "\\$")}(?![\\w$])`, "g"); }
const CONTENT = "/"; // the search box prefix that searches file contents
const CONTENT_DELAY = 250; // ms after the last keystroke before searching
const CONTENT_MAX = 1000; // lines listed

// One line as runs of one color; neighbours of a color (and the spaces after them) are one run.
function jsonRuns(line) {
  const runs = [], c = jsonColors();
  const add = (text, color) => {
    const last = runs[runs.length - 1];
    if (last && (last.color === color || !text.trim())) last.text += text;
    else runs.push({ text, color });
  };
  for (const m of line.matchAll(JSON_TOKEN)) {
    if (m[1] !== undefined) add(m[1], m[2] !== undefined ? c.key : c.string);
    else if (m[3] !== undefined) add(m[3], c.comment);
    else if (m[4] !== undefined) add(m[4], c.literal);
    else add(m[0], c.text);
  }
  return runs;
}
// Blame (the header's "blame" button, remembered): who last changed each line, when and in
// which commit, in a column left of the code, one label per run of lines. A click on it
// opens a card with the commit and its pull request on GitHub: the PR number read off the
// message ("… (#123)", "Merge pull request #123"), else asked of GitHub with `gh` (only on
// that click). Every line of the picked commit stays lit.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const BLAME_W = 230, BLAME_MIN = 110, BLAME_MAX = 700, BLAME_GAP = 10; // px; the column's width drags (remembered)
const UNCOMMITTED = /^0+$/;
function ago(time) {
  const s = Date.now() / 1000 - time;
  for (const [n, unit] of [[31536000, "y"], [2592000, "mo"], [604800, "w"], [86400, "d"], [3600, "h"], [60, "m"]]) if (s >= n) return `${Math.floor(s / n)}${unit}`;
  return "now";
}
// The GitHub page of a remote URL (git@github.com:o/r.git, https://github.com/o/r), else null.
function github(url) {
  const m = url?.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}
// `git blame --porcelain`: each line's commit ({sha, author, time, summary}, shared by its lines).
function parseBlame(out) {
  const commits = {}, lines = [];
  let current = null;
  for (const l of out.split("\n")) {
    if (l.startsWith("\t")) { lines.push(current); continue; }
    const head = l.match(/^([0-9a-f]{40}) \d+ \d+/);
    if (head) { current = commits[head[1]] ??= { sha: head[1] }; continue; }
    if (!current) continue;
    const space = l.indexOf(" "), k = space < 0 ? l : l.slice(0, space), v = space < 0 ? "" : l.slice(space + 1);
    if (k === "author") current.author = v;
    else if (k === "author-time") current.time = Number(v);
    else if (k === "summary") current.summary = v;
  }
  return lines;
}

const SLIDE = 200; // ms, the tree and preview sliding in and out
// With the whole panel on the window's left or on top (the status bar's dock buttons), the
// tree docks on the preview's left: everything mirrors. (Right and bottom keep it right.)
function panelOnLeft() {
  const find = (n, id) => n?.id === id ? n : (n?.children ?? []).reduce((f, c) => f ?? find(c, id), null);
  const body = find(layout(), "work-body");
  return body?.children?.[0]?.id === "panel";
}
const TREE_MIN = 140, PREVIEW_MIN = 160; // px, how far the line between them drags

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

// Every file under `root`, relative to it: what git tracks or would (ignored files stay
// out), else what `find` sees outside .git and node_modules.
async function allFiles(root, on) {
  const git = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, on }).catch(() => null);
  let paths;
  if (git?.code === 0) paths = git.stdout.split("\0");
  else {
    const found = await exec("sh", ["-c", 'cd "$1" && find . \\( -name .git -o -name node_modules \\) -prune -o -type f -print0 | head -c 4000000', "files", root], { on });
    if (found.code !== 0) throw new Error(found.stderr || "Cannot list files");
    paths = found.stdout.split("\0").map(path => path.replace(/^\.\//, ""));
  }
  return [...new Set(paths.filter(Boolean))].slice(0, SEARCH_FILES);
}

// A path's text as runs, the letters the search matched standing out.
function marked(text, offset, marks, color, strong) {
  const runs = [];
  for (let i = 0, from = 0; i <= text.length; i++) {
    const on = marks.has(offset + from);
    if (i === text.length || marks.has(offset + i) !== on) {
      if (i > from) runs.push(div().flex_none().text_color(on ? strong : color).when(on, el => el.font_semibold()).child(text.slice(from, i)));
      from = i;
    }
  }
  return runs;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.pinned = localStorage.getItem("tree") !== "hidden"; this.width = 0;
    this.rendered = localStorage.getItem("markdown") !== "source";
    // Search: the query, every file (listed on the first search), the ranked hits, the chosen one.
    this.query = ""; this.files = null; this.hits = []; this.at = 0; this.hitScroll = VirtualListScrollHandle.new(); this.treeScroll = VirtualListScrollHandle.new();
    this.searchHandle = cx.focus_handle();
    this.input = InputState.new();
    this.input.on("change", (_e, cx) => this.setQuery(this.input.value(), cx));
    this.input.on("submit", (_e, cx) => {
      if (this.content) { const hit = this.contentHits[this.at]; if (hit) this.open(hit.path, cx, hit.line); return; }
      const hit = this.hits[this.at]; if (hit) this.open(hit.file.path, cx);
    });
    // Content search (`/text`): the text asked, its lines, the search running, its error.
    this.content = null; this.contentHits = []; this.contentBusy = false; this.contentError = null; this.contentSeq = 0;
    this.input.on("focus", (_e, cx) => { this.searching = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.searching = false; cx.notify(); });
    this.treeWidth = Number(localStorage.getItem("treeWidth")) || null; this.dragging = false;
    // Go to definition: ⌘ seen on the last pointer move; where ⌘-clicks came from, to go
    // back; the line to light; the candidates listed; a short notice in the header.
    this.codeScroll = VirtualListScrollHandle.new(); this.cmd = false; this.alt = false; this.history = []; this.mark = null; this.picks = null; this.notice = null;
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    // Blame: on or off (remembered), the open file's lines' commits, a note while it loads or
    // why there is none, the commit picked (its card), the repo's GitHub page.
    this.word = null; this.wordRe = null; this.lastClick = null;
    // A drawn file's selection (dragged, by character: where it started and where it is now)
    // and the find bar over it (the text asked, where it is, the one shown).
    this.sel = null; this.pressing = false; this.dragged = false; this.codeHandle = cx.focus_handle();
    this.find = null; this.findFocused = false; this.findInput = InputState.new();
    this.findInput.on("change", (_e, cx) => this.setFind(this.findInput.value(), cx));
    this.findInput.on("submit", (_e, cx) => this.stepFind(1, cx));
    this.findInput.on("focus", () => { this.findFocused = true; });
    this.findInput.on("blur", () => { this.findFocused = false; });
    this.blameOn = localStorage.getItem("blame") === "on"; this.blameW = Number(localStorage.getItem("blameWidth")) || BLAME_W; this.blameDrag = false; this.blame = null; this.blameNote = null; this.commit = null;
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.files = null; this.hits = []; this.searchError = null; if (this.query) { this.query = ""; this.input.set_value(""); }
      this.content = null; this.contentHits = []; this.contentError = null; this.contentBusy = false; this.contentSeq++;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.error = null; this.watch(cwd, cx);
        if (this.query.trim()) this.list(cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  setQuery(query, cx) {
    if (query === this.query) return;
    this.query = query; this.at = 0;
    if (query.startsWith(CONTENT)) { this.hits = []; this.searchContent(query.slice(CONTENT.length).trim(), cx); cx.notify(); return; }
    if (this.content !== null) { this.content = null; this.contentHits = []; this.contentError = null; this.contentSeq++; }
    if (query.trim() && !this.files) this.list(cx);
    this.rank();
    cx.notify();
  }

  rank() {
    this.hits = this.files && this.query.trim() ? search(this.files, this.query, SEARCH_HITS) : [];
    for (const hit of this.hits) hit.marks = new Set(hit.positions);
    this.at = Math.min(this.at, Math.max(0, this.hits.length - 1));
    if (this.hits.length) this.hitScroll.scroll_to_item(this.at);
  }

  // `/text` in the search box: the lines of the folder's files with that text, any case,
  // a moment after the last keystroke. Reused by the ⌥-click on a name (whole word).
  searchContent(text, cx) {
    this.content = text;
    const seq = ++this.contentSeq, context = this.context;
    if (text.length < 2) { this.contentHits = []; this.contentError = null; this.contentBusy = false; return; }
    cx.timer.after(CONTENT_DELAY, cx => {
      if (seq !== this.contentSeq || !this.root) return;
      this.contentBusy = true; cx.notify();
      cx.spawn(async cx => {
        try {
          const hits = await occurrences(text, { root: context.cwd, on: context.on, word: false, ignoreCase: true, max: CONTENT_MAX });
          if (seq !== this.contentSeq || !this.current(context)) return;
          this.contentHits = hits; this.contentError = null; this.at = 0;
          if (hits.length) this.hitScroll.scroll_to_item(0);
        } catch (e) { if (seq === this.contentSeq) { this.contentHits = []; this.contentError = String(e); } }
        finally { if (seq === this.contentSeq) this.contentBusy = false; cx.notify(); }
      });
    });
  }

  // ⌥-click on `name`: every line using it, listed over the code by file.
  uses(name, line, cx) {
    if (this.looking || !this.root) return;
    const context = this.context, from = { path: this.file, line };
    this.looking = name; this.picks = null; cx.notify();
    cx.spawn(async cx => {
      try {
        const hits = await occurrences(name, { root: context.cwd, on: context.on, word: true, max: CONTENT_MAX });
        if (!this.current(context) || this.file !== from.path) return;
        if (hits.length === 0) this.say(`No uses of ${name} found`, cx);
        else this.picks = { name, label: "uses", from, hits };
      } catch (e) { if (this.current(context)) this.say(`Lookup failed: ${String(e).slice(0, 80)}`, cx); }
      finally { this.looking = null; cx.notify(); }
    });
  }

  // Lists every file of this folder for the search, again whenever the folder changes.
  list(cx) {
    if (this.listing || !this.root) return;
    const context = this.context;
    this.listing = true;
    cx.spawn(async cx => {
      try {
        const paths = await allFiles(context.cwd, context.on);
        if (this.current(context)) { this.files = index(paths); this.searchError = null; this.rank(); }
      } catch (e) { if (this.current(context)) this.searchError = String(e); }
      finally { this.listing = false; cx.notify(); }
    });
  }

  // Opens a search hit, its folders unfolded so the tree shows where it is.
  open(path, cx, line) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join("/");
      if (!this.folders.has(folder)) this.toggle(folder, cx);
    }
    this.show(path, cx, line);
    cx.notify();
  }

  // ⌘-click on `name` at line `line` of the open file.
  goto(name, line, cx) {
    if (this.looking || !this.root) return;
    const context = this.context, from = { path: this.file, line };
    this.looking = name; this.picks = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const hits = await definitions(name, { root: context.cwd, on: context.on, from });
        if (!this.current(context) || this.file !== from.path) return;
        if (hits.length === 0) this.say(`No definition of ${name} found`, cx);
        else if (hits.length === 1) this.jump(hits[0].path, hits[0].line, from, cx);
        else this.picks = { name, label: "definitions", from, hits };
      } catch (e) { if (this.current(context)) this.say(`Lookup failed: ${String(e).slice(0, 80)}`, cx); }
      finally { this.looking = null; cx.notify(); }
    });
  }

  // ⌘-click on a quoted path (`"./lib.js"`, `"../x"`, `"src/y"`): the file it names, with
  // the usual extensions and index files tried, relative to the open file or to the folder.
  openPath(spec, line, cx) {
    if (this.looking || !this.root || !spec.trim()) return;
    const from = { path: this.file, line };
    if (spec.startsWith("/")) { this.say("That path is outside this folder", cx); return; }
    if (!/^\.\.?\//.test(spec) && !spec.includes("/") && !/\.\w+$/.test(spec)) { this.say(`${spec} is a package, not a file here`, cx); return; }
    const base = /^\.\.?\//.test(spec) && this.file.includes("/") ? this.file.slice(0, this.file.lastIndexOf("/")).split("/") : [];
    const parts = [...base];
    for (const p of spec.split("/")) {
      if (p === "." || p === "") continue;
      if (p === "..") { if (!parts.length) { this.say("That path is outside this folder", cx); return; } parts.pop(); }
      else parts.push(p);
    }
    const target = parts.join("/");
    if (!target) return;
    const tries = [target, ...["ts", "tsx", "js", "jsx", "mjs", "d.ts"].map(e => `${target}.${e}`),
      ...(/\.jsx?$/.test(target) ? [target.replace(/\.jsx?$/, ".ts"), target.replace(/\.jsx?$/, ".tsx")] : []),
      ...["ts", "tsx", "js"].map(e => `${target}/index.${e}`)];
    const context = this.context;
    this.looking = spec; cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exec("sh", ["-c", 'for f in "$@"; do [ -f "$f" ] && { printf "%s" "$f"; exit 0; }; done; exit 1', "files", ...tries], { cwd: context.cwd, on: context.on });
        if (!this.current(context) || this.file !== from.path) return;
        if (r.code === 0 && r.stdout) this.jump(r.stdout, undefined, from, cx);
        else this.say(`No file ${spec} here`, cx);
      } catch (e) { if (this.current(context)) this.say(`Lookup failed: ${String(e).slice(0, 80)}`, cx); }
      finally { this.looking = null; cx.notify(); }
    });
  }

  // Opens `path` at `line`, remembering where we came from (the ↩ button in the header).
  jump(path, line, from, cx) {
    if (from?.path) { this.history.push(from); if (this.history.length > 50) this.history.shift(); }
    this.picks = null;
    this.open(path, cx, line);
  }

  back(cx) {
    const to = this.history.pop();
    if (to) this.open(to.path, cx, to.line);
  }

  say(text, cx) {
    this.notice = text;
    cx.timer.after(2500, cx => { if (this.notice === text) { this.notice = null; cx.notify(); } });
    cx.notify();
  }

  // Scrolls the drawn file to a line and lights it for a moment.
  reveal(line, cx) {
    const index = Math.max(0, Math.min(line - 1, (this.view?.count ?? 1) - 1));
    this.codeScroll.scroll_to_item(index, "center");
    this.mark = index;
    cx.timer.after(MARK_MS, cx => { if (this.mark === index) { this.mark = null; cx.notify(); } });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx, line) {
    this.code?.release(); this.code = null; this.view = null; this.markdown = null; this.file = path; this.fileError = null;
    this.shownDark = isDark(); // the appearance the preview was colored for (see render)
    this.mark = null; this.picks = null; this.cmd = this.alt = false;
    this.sel = null; this.pressing = false; this.find = null;
    this.blame = null; this.blameNote = null; this.commit = null; this.githubUrl = null;
    if (!path) this.history = [];
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    if (this.blameOn) this.loadBlame(path, cx);
    this.findGithub(path, cx);
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${root}/${path}`, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const ext = path.includes(".") ? path.split(".").pop() : "txt";
        if (MARKDOWN.has(ext.toLowerCase())) this.markdown = text.length > 400000 ? text.slice(0, 400000) + "\n\n… (file truncated)" : text;
        if (ext === "json" || ext === "jsonc" || (SHIKI[ext] && text.length <= SHIKI_MAX)) {
          const body = (text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/\n$/, "");
          const lines = body.split("\n"), longest = lines.reduce((n, line) => Math.max(n, line.length), 0), width = Math.ceil(Math.min(longest, 4020) * CHAR);
          if (!SHIKI[ext]) { this.view = { count: lines.length, width, runs: i => jsonRuns(lines[i].length > 4000 ? lines[i].slice(0, 4000) + "… (line truncated)" : lines[i]) }; if (line) this.reveal(line, cx); return; }
          // A local file only: the program reads it from disk (a remote one opens in the editor).
          // The panel stays empty until the colors come (a cached file: at once; a new one:
          // under a second) rather than flashing plain text first; past COLOR_WAIT it shows
          // plain and colors when they arrive.
          if (!on) {
            const rows = new Array(lines.length), plain = jsonColors().text;
            const view = { count: lines.length, width, code: true, runs: i => rows[i] ?? [{ text: lines[i], color: plain }] };
            const present = () => { if (this.view !== view && this.file === path && this.current(context)) { this.view = view; if (line) this.reveal(line, cx); cx.notify(); } };
            cx.timer.after(COLOR_WAIT, () => present());
            try {
              const request = { theme: isDark() ? "dark" : "light", jobs: [{ lang: SHIKI[ext], sides: [{ file: `${root}/${path}`, all: true }] }] };
              const r = await exec("node", [`${appHome()}/highlight/highlight.mjs`, JSON.stringify(request)], { cwd: root });
              if (this.file !== path || !this.current(context) || (this.view && this.view !== view)) return;
              const got = r.code === 0 ? JSON.parse(r.stdout)?.[0]?.[0] : null;
              if (!got) console.log("files: highlight failed", r.stderr?.slice(0, 200) || r.code);
              // Each line only if the file on disk still reads as the one shown.
              else got.lines.forEach((runs, i) => {
                if (!runs || i >= lines.length) return;
                if (runs.map(([text]) => text).join("") !== lines[i]) return;
                rows[i] = runs.map(([text, c]) => ({ text, color: got.colors[c] }));
              });
            } catch (e) { console.log("files: highlight failed", String(e)); }
            present();
            return;
          }
        }
        // With blame on, any other text file is drawn here too (plain), so the column lines up.
        if (this.blameOn) {
          const lines = (text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/\n$/, "").split("\n");
          const width = Math.ceil(Math.min(lines.reduce((n, l) => Math.max(n, l.length), 0), 4020) * CHAR);
          this.view = { count: lines.length, width, runs: i => [{ text: lines[i].length > 4000 ? lines[i].slice(0, 4000) + "… (line truncated)" : lines[i], color: jsonColors().text }] };
          if (line) this.reveal(line, cx);
          return;
        }
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          font_family: settings().font_family, font_size: 12,
          syntax: syntax() });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // The open file's blame (the working copy's lines: ones not committed yet show as such),
  // and the repository's GitHub page, for the card's links.
  loadBlame(path, cx) {
    const context = this.context, root = this.root, on = this.on;
    this.blameNote = "Loading blame…";
    cx.spawn(async cx => {
      // From the file's own folder: the panel's folder may hold several repositories (or be
      // none), and git finds the one the file is in from there.
      const slash = path.lastIndexOf("/"), dir = slash < 0 ? root : `${root}/${path.slice(0, slash)}`, name = path.slice(slash + 1);
      const [b, r] = await Promise.all([
        exec("git", [...READ, "blame", "--porcelain", "--", name], { cwd: dir, on }).catch(() => null),
        exec("git", [...READ, "remote", "get-url", "origin"], { cwd: dir, on }).catch(() => null),
      ]);
      this.blameDir = dir;
      if (this.file !== path || !this.current(context) || !this.blameOn) return;
      this.remote = r?.code === 0 ? github(r.stdout) : null;
      if (b?.code === 0) { this.blame = parseBlame(b.stdout); this.blameNote = null; }
      else this.blameNote = /no such path|not a git/i.test(b?.stderr ?? "") ? "Not in git yet" : "No blame for this file";
      cx.notify();
    });
  }

  // The open file's page on GitHub, for the header's GitHub button: its repository (found from
  // the file's own folder), the branch this one tracks there (else the default, "HEAD"), and
  // its path in the repository. Only for a file git tracks: a new one isn't on GitHub yet.
  findGithub(path, cx) {
    const context = this.context, root = this.root, on = this.on;
    const slash = path.lastIndexOf("/"), dir = slash < 0 ? root : `${root}/${path.slice(0, slash)}`, name = path.slice(slash + 1);
    cx.spawn(async cx => {
      const git = args => exec("git", [...READ, ...args], { cwd: dir, on }).catch(() => null);
      const [origin, upstream, tracked] = await Promise.all([
        git(["remote", "get-url", "origin"]),
        git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
        git(["ls-files", "--full-name", "--error-unmatch", "--", name]),
      ]);
      if (this.file !== path || !this.current(context)) return;
      const page = origin?.code === 0 ? github(origin.stdout) : null, full = tracked?.code === 0 ? tracked.stdout.trim().split("\n")[0] : null;
      if (!page || !full) return;
      const ref = upstream?.code === 0 ? upstream.stdout.trim().replace(/^[^/]+\//, "") : "HEAD";
      this.githubUrl = `${page}/blob/${ref}/${full.split("/").map(encodeURIComponent).join("/")}`;
      cx.notify();
    });
  }

  toggleBlame(cx) {
    this.blameOn = !this.blameOn;
    localStorage.setItem("blame", this.blameOn ? "on" : "off");
    if (this.file) this.show(this.file, cx);
    cx.notify();
  }

  // A click on the blame column: that line's commit in the card (again: closes it).
  pickCommit(index, cx) {
    const c = this.blame?.[index];
    if (!c || UNCOMMITTED.test(c.sha) || this.commit?.sha === c.sha) { this.commit = null; cx.notify(); return; }
    const number = c.summary?.match(/\(#(\d+)\)\s*$/)?.[1] ?? c.summary?.match(/^Merge pull request #(\d+)/)?.[1];
    this.commit = { ...c, pr: number && this.remote ? { number, url: `${this.remote}/pull/${number}` } : null, looking: false };
    if (!this.commit.pr && this.remote) this.findPr(this.commit, cx);
    cx.notify();
  }

  // GitHub's answer to "which pull request brought this commit" (gh, signed in), on demand.
  findPr(commit, cx) {
    const repo = this.remote.replace("https://github.com/", "");
    commit.looking = true;
    cx.spawn(async cx => {
      const r = await exec("gh", ["api", `repos/${repo}/commits/${commit.sha}/pulls`, "--jq", ".[0] | [.number, .html_url, .title] | @tsv"], { cwd: this.blameDir ?? this.root }).catch(() => null);
      commit.looking = false;
      const [number, url, title] = r?.code === 0 ? r.stdout.trim().split("\t") : [];
      if (number && url) commit.pr = { number, url, title };
      else commit.noPr = r?.code === 0 ? "No pull request" : "GitHub didn't answer (gh)";
      if (this.commit === commit) cx.notify();
    });
  }

  // A drawn line's text, as shown (tabs are two spaces there).
  lineText(index) { return this.view.runs(index).map(r => r.text).join(""); }

  // The selection in reading order ({a, b}: line and column each), or null with nothing selected.
  selected() {
    const s = this.sel;
    if (!s || !this.view || (s.anchor.line === s.head.line && s.anchor.col === s.head.col)) return null;
    const forward = s.anchor.line < s.head.line || (s.anchor.line === s.head.line && s.anchor.col < s.head.col);
    return forward ? { a: s.anchor, b: s.head } : { a: s.head, b: s.anchor };
  }

  // ⌘C (Ctrl+C): the selected text.
  copySelection(cx) {
    const sel = this.selected();
    if (!sel) return;
    const lines = [];
    for (let i = sel.a.line; i <= sel.b.line && i < this.view.count; i++) {
      const text = this.lineText(i);
      lines.push(text.slice(i === sel.a.line ? sel.a.col : 0, i === sel.b.line ? sel.b.col : text.length));
    }
    cx.write_to_clipboard(lines.join("\n"));
    this.say(lines.length > 1 ? `Copied ${lines.length} lines` : "Copied", cx);
  }

  // ⌘F (Ctrl+F): the find bar, on the selected text when it is within one line.
  openFind(cx) {
    if (!this.view) return;
    const sel = this.selected(), text = sel && sel.a.line === sel.b.line ? this.lineText(sel.a.line).slice(sel.a.col, sel.b.col) : null;
    if (!this.find) this.find = { query: "", len: 0, hits: [], rows: new Map(), at: 0 };
    if (text) { this.findInput.set_value(text); this.setFind(text, cx); }
    // The field is drawn on the next frame: it takes the keyboard once it is there.
    cx.spawn(async cx => { await cx.sleep(30); if (this.find) this.findInput.focus(); cx.notify(); });
    cx.notify();
  }

  closeFind(cx) {
    this.find = null;
    this.codeHandle.focus();
    cx.notify();
  }

  // Every place the text is in the drawn file (any case), the first one at or below the top line shown.
  setFind(query, cx) {
    if (!this.find || !this.view) return;
    const q = query.toLowerCase(), hits = [], rows = new Map();
    if (q) for (let i = 0; i < this.view.count && hits.length < 5000; i++) {
      const text = this.lineText(i).toLowerCase();
      for (let c = text.indexOf(q); c >= 0; c = text.indexOf(q, c + q.length)) { hits.push({ line: i, col: c }); rows.set(i, [...(rows.get(i) ?? []), c]); }
    }
    const top = Math.floor(Math.abs(this.codeScroll.offset().y) / ROW);
    const at = Math.max(0, hits.findIndex(h => h.line >= top));
    this.find = { query, len: q.length, hits, rows, at };
    if (hits.length) this.codeScroll.scroll_to_item(hits[at].line, "center");
    cx.notify();
  }

  stepFind(step, cx) {
    const f = this.find;
    if (!f?.hits.length) return;
    f.at = (f.at + step + f.hits.length) % f.hits.length;
    this.codeScroll.scroll_to_item(f.hits[f.at].line, "center");
    cx.notify();
  }

  // A run's text in pieces, the lit name's occurrences marked.
  lit(text) {
    if (!this.wordRe || !text.includes(this.word)) return [{ text, lit: false }];
    const out = [];
    let at = 0;
    for (const m of text.matchAll(this.wordRe)) {
      if (m.index > at) out.push({ text: text.slice(at, m.index), lit: false });
      out.push({ text: m[0], lit: true });
      at = m.index + m[0].length;
    }
    if (at < text.length) out.push({ text: text.slice(at), lit: false });
    return out;
  }

  // How many times the lit name is in the open file (counted once per file and name).
  wordHits() {
    const key = `${this.file}\0${this.word}\0${this.view?.count}`;
    if (this.wordCountKey !== key || this.wordCount === null) {
      let n = 0;
      for (let i = 0; i < (this.view?.count ?? 0); i++) n += (this.view.runs(i).map(r => r.text).join("").match(this.wordRe) ?? []).length;
      this.wordCount = n; this.wordCountKey = key;
    }
    return this.wordCount;
  }

  // One line's cell in the blame column: the label on the first line of each run of lines from
  // one commit, a hairline between runs, the picked commit's lines lit.
  blameCell(index, t) {
    const c = this.blame?.[index], first = c && c !== this.blame[index - 1];
    const lit = Boolean(c && this.commit && c.sha === this.commit.sha);
    const cell = h_flex().w(this.blameW).h_full().flex_none().mr(BLAME_GAP).px(8).gap(8).items_center().overflow_hidden().text_size(11).cursor_pointer()
      .bg(lit ? t.selected : t.surface).when(Boolean(first) && index > 0, el => el.border_t(1).border_color(t.border));
    if (!c) return cell.when(index === 0, el => el.child(div().text_color(t.dim).child(this.blameNote ?? "")));
    if (!first) return cell;
    if (UNCOMMITTED.test(c.sha)) return cell.child(div().text_color(t.blocked).child("not committed yet"));
    return cell.child(div().w(30).flex_none().text_color(t.dim).child(ago(c.time)))
      .child(div().w(72).flex_none().truncate().text_color(t.muted).child(c.author ?? ""))
      .child(div().flex_1().min_w(0).truncate().text_color(lit ? t.foreground : t.dim).child(c.summary ?? ""));
  }

  // The picked commit: what, who, when, and its links.
  commitCard(t) {
    const c = this.commit, open = openUrl;
    const button = (id, label, f, strong) => h_flex().id(id).h(24).px(8).flex_none().items_center().cursor_pointer()
      .bg(strong ? t.accent : t.hover).text_color(strong ? t.accent_foreground : t.foreground).hover(s => s.opacity(0.85))
      .on_click((_e, cx) => { cx.stop_propagation(); f(cx); }).child(label);
    const when = new Date(c.time * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    return v_flex().id("files-commit").absolute().bottom(8).left(12).right(12).max_w(640).p(10).gap(6)
      .bg(t.popover).border_1().border_color(t.border).shadow_lg().text_size(12)
      .on_click((_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(8).items_center().text_size(11.5).text_color(t.dim)
        .child(div().text_color(t.accent).child(c.sha.slice(0, 7)))
        .child(div().min_w(0).truncate().text_color(t.muted).child(c.author ?? ""))
        .child(div().flex_none().child(`${when} · ${ago(c.time)} ago`))
        .child(div().flex_1())
        .child(div().id("files-commit-close").px(4).cursor_pointer().hover(s => s.text_color(t.foreground)).on_click((_e, cx) => { this.commit = null; cx.notify(); }).child("×")))
      .child(div().text_color(t.foreground).child(c.summary ?? ""))
      .when(Boolean(c.pr?.title) && c.pr.title !== c.summary, el => el.child(div().text_color(t.muted).child(`PR: ${c.pr.title}`)))
      .child(h_flex().gap(6).items_center().flex_wrap().text_size(11.5)
        .when(Boolean(c.pr), el => el.child(button("files-commit-pr", `Open PR #${c.pr.number} ↗`, () => open(c.pr.url), true)))
        .when(Boolean(this.remote), el => el.child(button("files-commit-gh", "Open commit ↗", () => open(`${this.remote}/commit/${c.sha}`), !c.pr)))
        .child(button("files-commit-sha", "Copy SHA", cx => { cx.write_to_clipboard(c.sha); this.notice = "SHA copied"; cx.timer.after(1500, cx => { if (this.notice === "SHA copied") { this.notice = null; cx.notify(); } }); cx.notify(); }))
        .when(c.looking, el => el.child(div().text_color(t.dim).child("Looking for the PR…")))
        .when(!c.looking && !c.pr && Boolean(c.noPr), el => el.child(div().text_color(t.dim).child(c.noPr)))
        .when(!this.remote, el => el.child(div().text_color(t.dim).child("Not a GitHub repository"))));
  }

  // The docked tree's width: the person's own once they drag the line, else about a third.
  docked() {
    if (!this.width) return this.treeWidth ?? 240;
    const auto = Math.max(170, Math.min(300, Math.round(this.width * 0.34)));
    return Math.max(TREE_MIN, Math.min(this.treeWidth ?? auto, Math.max(TREE_MIN, this.width - PREVIEW_MIN)));
  }

  drop(cx) {
    if (!this.dragging) return;
    this.dragging = false;
    if (this.treeWidth) localStorage.setItem("treeWidth", String(this.treeWidth));
    cx.notify();
  }

  // A markdown file as it reads.
  markdownView() {
    return v_flex().id(`files-md-${this.file}`).flex_1().min_h(0).overflow_y_scrollbar().px(20).py(14)
      .child(TextView.markdown(`files-md-text-${this.file}`, this.markdown).selectable());
  }

  // A file drawn here: line numbers and colored runs, scrolling both ways.
  codeView(t) {
    const view = this.view, id = `files-code-${this.file}`;
    const numbers = Math.max(2, String(view.count).length) * CHAR + 6, gap = 21; // lines up with the editor's gutter
    // With ⌘ held over a Shiki-drawn file, the row under the pointer lights and the cursor
    // is a hand (styles only: a list row may carry no handlers, they throw there, and
    // splitting a line into words would shift its glyphs). The click comes from the list
    // (`on_item_click`: which row) and the word from where the pointer last was
    // (`on_mouse_move` on the sheet behind the rows).
    const s = syntax(), strings = new Set([s.string, s["string.escape"]].map(c => c.toLowerCase()));
    const linked = Boolean(view.code) && (this.cmd || this.alt) && !this.picks;
    const blame = this.blameOn, left = numbers + gap + (blame ? this.blameW + BLAME_GAP : 0);
    // What is marked on a line: the selection's part of it and the find bar's hits (the one shown apart).
    const sel = this.selected(), find = this.find, shown = find?.hits[find.at];
    const spans = index => {
      const out = [];
      if (sel && index >= sel.a.line && index <= sel.b.line) out.push({ from: index === sel.a.line ? sel.a.col : 0, to: index === sel.b.line ? sel.b.col : Infinity, kind: "sel" });
      for (const col of find?.rows.get(index) ?? []) out.push({ from: col, to: col + find.len, kind: shown.line === index && shown.col === col ? "at" : "hit" });
      return out;
    };
    // A line's pieces cut where a mark starts or ends, each with the mark it is under.
    const paint = (index, pieces) => {
      const marks = spans(index);
      if (!marks.length) return pieces;
      const out = [];
      let at = 0;
      for (const p of pieces) {
        const end = at + p.text.length;
        const cuts = [...new Set([at, end, ...marks.flatMap(m => [m.from, m.to]).filter(c => c > at && c < end)])].sort((x, y) => x - y);
        for (let k = 0; k + 1 < cuts.length; k++) {
          const kinds = marks.filter(m => m.from <= cuts[k] && cuts[k + 1] <= m.to).map(m => m.kind);
          out.push({ ...p, text: p.text.slice(cuts[k] - at, cuts[k + 1] - at), mark: kinds.includes("at") ? "at" : kinds.includes("sel") ? "sel" : kinds.includes("hit") ? "hit" : null });
        }
        at = end;
      }
      return out;
    };
    const row = index => h_flex().h(ROW).flex_none().items_center().whitespace_nowrap()
      .when(blame && Boolean(this.commit) && this.blame?.[index]?.sha === this.commit?.sha, el => el.bg(t.accent + "1a"))
      .when(index === this.mark, el => el.bg(t.selected))
      .when(blame, el => el.child(this.blameCell(index, t)))
      .when(linked, el => el.id(`files-row-${index}`).cursor_pointer().hover(el => el.bg(t.hover)))
      .child(div().w(numbers).mr(gap).flex_none().text_right().text_color(t.dim).child(String(index + 1)))
      .children(paint(index, view.runs(index).flatMap(run => this.lit(run.text).map(p => ({ ...p, color: run.color })))).map(p =>
        div().flex_none().text_color(p.mark === "at" || (p.lit && !p.mark) ? t.accent_foreground : p.color)
          .when(p.mark === "sel", el => el.bg(t.selection)).when(p.mark === "hit", el => el.bg(t.accent + "55"))
          .when(p.mark === "at" || (p.lit && !p.mark), el => el.bg(t.accent)).child(p.text)))
      // A selection that goes on to the next line shows the line's end as taken too.
      .when(Boolean(sel) && index >= sel.a.line && index < sel.b.line, el => el.child(div().w(CHAR).h_full().flex_none().bg(t.selection)));
    // The column under the pointer: positions come in window pixels, widths before the zoom.
    const column = x => Math.floor(x / (settings().zoom || 1) / CHAR - left / CHAR);
    // The line and the gap between characters under the pointer (the list scrolls inside the sheet).
    const point = e => {
      const zoom = settings().zoom || 1;
      const line = Math.max(0, Math.min(view.count - 1, Math.floor((e.local_position.y / zoom + Math.abs(this.codeScroll.offset().y)) / ROW)));
      const col = Math.max(0, Math.min(this.lineText(line).length, Math.round((e.local_position.x / zoom - left) / CHAR)));
      return { line, col };
    };
    const clicked = (key, cx) => {
      // The end of a drag (or a ⇧-click) selected text: not a click on the line.
      if (this.dragged) { this.dragged = false; return; }
      if (blame && this.pointerX !== undefined && this.pointerX / (settings().zoom || 1) < this.blameW) { this.pickCommit(Number(key), cx); return; }
      // A second plain click on the same line soon after: light the name under the pointer.
      if (!this.cmd && !this.alt && this.pointerX !== undefined) {
        const now = Date.now(), double = this.lastClick?.key === key && now - this.lastClick.at < DOUBLE_MS;
        this.lastClick = double ? null : { key, at: now };
        if (double) {
          const col = column(this.pointerX), text = view.runs(Number(key)).map(r => r.text).join("");
          let word = null;
          for (const m of text.matchAll(NAME)) if (m.index <= col && col < m.index + m[0].length) { word = m[0]; break; }
          this.word = !word || word === this.word ? null : word;
          this.wordRe = this.word ? wordPattern(this.word) : null;
          this.wordCount = null;
          cx.notify();
        }
        return;
      }
      if (!linked || this.pointerX === undefined) return;
      const index = Number(key), col = column(this.pointerX), runs = view.runs(index), text = runs.map(r => r.text).join("");
      if (col < 0 || col >= text.length) return;
      // Inside a string: a quoted path opens that file.
      let at = 0, run = null;
      for (const r of runs) { if (col < at + r.text.length) { run = r; break; } at += r.text.length; }
      if (this.cmd && run && strings.has(String(run.color).toLowerCase())) {
        for (const m of text.matchAll(/(["'`])([^"'`]*)\1/g)) if (m.index < col && col < m.index + m[0].length) { this.openPath(m[2], index + 1, cx); return; }
        return;
      }
      for (const m of text.matchAll(WORD)) if (m.index <= col && col < m.index + m[0].length) {
        if (/^[A-Za-z_$]/.test(m[0]) && !SKIP.has(m[0])) (this.cmd ? this.goto : this.uses).call(this, m[0], index + 1, cx);
        return;
      }
    };
    return div().id("files-code").flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(12)
      // ⌘ on a Mac; on Linux the same keys come as Ctrl or Ctrl+Shift.
      .track_focus(this.codeHandle).on_key_down((e, cx) => {
        const cmd = e.modifiers.platform || e.modifiers.control, k = (e.key ?? "").toLowerCase();
        if (cmd && k === "f") this.openFind(cx);
        else if (k === "escape" && this.find) this.closeFind(cx);
        else if (this.find && this.findFocused && (k === "down" || k === "up")) this.stepFind(k === "down" ? 1 : -1, cx);
        else if (this.findFocused) return; // the field's own keys
        else if (cmd && k === "c" && this.selected()) this.copySelection(cx);
        else if (cmd && k === "a") { this.sel = { anchor: { line: 0, col: 0 }, head: { line: view.count - 1, col: this.lineText(view.count - 1).length } }; cx.notify(); }
        else if (k === "escape" && this.sel) { this.sel = null; cx.notify(); }
        else return;
        cx.stop_propagation();
      })
      .when(Boolean(view.code), el => el.on_hover((hovered, cx) => { if (!hovered && (this.cmd || this.alt)) { this.cmd = this.alt = false; cx.notify(); } }))
      .child(div().id("files-code-x").size_full().overflow_x_scrollbar()
        .child(div().id("files-code-sheet").relative().w_full().min_w(left + view.width + 24).h_full()
          // ⌘ is read off pointer moves: the panel has no keyboard focus to see the key itself.
          // A press starts a selection (⇧: carries the one there on), a drag takes it along.
          .on_mouse_down("left", (e, cx) => {
            this.dragged = false;
            if (this.picks || this.cmd || this.alt || !e.local_position) return;
            if (blame && e.local_position.x / (settings().zoom || 1) < this.blameW) return;
            const p = point(e), carry = e.modifiers.shift && Boolean(this.sel);
            this.sel = { anchor: carry ? this.sel.anchor : p, head: p };
            this.pressing = true; this.dragged = carry;
            if (!this.findFocused) this.codeHandle.focus(); // so ⌘C and ⌘F reach this panel
            cx.notify();
          })
          .on_mouse_up("left", () => { this.pressing = false; })
          .when(true, el => el.on_mouse_move((e, cx) => {
            this.pointerX = e.local_position.x;
            if (this.pressing && e.pressed_button !== "left") this.pressing = false;
            if (this.pressing) {
              const p = point(e);
              if (p.line !== this.sel.head.line || p.col !== this.sel.head.col) { this.sel = { anchor: this.sel.anchor, head: p }; this.dragged = true; cx.notify(); }
            }
            this.cmd = Boolean(view.code && e.modifiers.platform); this.alt = Boolean(view.code && e.modifiers.alt);
            // While ⌘ or ⌥ is held, every move redraws so the lit row follows the pointer
            // (the hover style is only re-read when the list paints).
            const lit = this.cmd || this.alt;
            if (lit || this.litRows) { this.litRows = lit; cx.notify(); }
          }))
          .child(v_virtual_list(id, view.count, ROW, i => String(i),
            range => Array.from({ length: range.end - range.start }, (_, k) => row(range.start + k))).track_scroll(this.codeScroll).size_full()
            .when(true, el => el.on_item_click(clicked)))
          // The blame column's right edge: a grip, lit on hover; drag to resize, double-click for
          // the default. While dragging, a clear sheet over the code takes the pointer.
          .when(blame, el => el.child(div().id("files-blame-resize").absolute().top_0().h_full().left(this.blameW - 3).w(7).cursor_col_resize()
            .border_l(2).border_color(this.blameDrag ? t.accent : "#00000000").hover(s => s.border_color(t.accent))
            .on_mouse_down("left", (e, cx) => {
              cx.stop_propagation();
              if (e.click_count === 2) { this.blameDrag = false; this.blameW = BLAME_W; localStorage.removeItem("blameWidth"); }
              else this.blameDrag = true;
              cx.notify();
            })))
          .when(blame && this.blameDrag, el => el.child(div().id("files-blame-drag").absolute().inset_0().cursor_col_resize()
            .on_mouse_move((e, cx) => {
              const w = Math.max(BLAME_MIN, Math.min(BLAME_MAX, Math.round(e.local_position.x / (settings().zoom || 1))));
              if (w !== this.blameW) { this.blameW = w; cx.notify(); }
            })
            .on_mouse_up("left", (_e, cx) => { this.blameDrag = false; localStorage.setItem("blameWidth", String(this.blameW)); cx.notify(); })
            .on_hover((hovered, cx) => { if (!hovered && this.blameDrag) { this.blameDrag = false; localStorage.setItem("blameWidth", String(this.blameW)); cx.notify(); } })))))
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0())
      .when(Boolean(find), el => el.child(h_flex().id("files-find").absolute().top(6).right(18).w(280).h(30).px(8).gap(6).items_center().rounded(0)
        .bg(t.popover).border_1().border_color(t.accent).shadow_lg().font_family(settings().ui_font_family ?? settings().font_family ?? "JetBrains Mono")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(svg("mods/sapphire-files/search.svg").size(13).flex_none().text_color(t.dim))
        .child(Input.new(this.findInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(find.hits.length ? `${find.at + 1}/${find.hits.length}` : find.query ? "0" : ""))
        .children([["prev", "↑", -1], ["next", "↓", 1]].map(([name, glyph, step]) => div().id(`files-find-${name}`).w(18).flex_none().text_center().cursor_pointer().text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.stepFind(step, cx)).child(glyph)))
        .child(h_flex().id("files-find-close").size(18).flex_none().items_center().justify_center().cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.closeFind(cx)).child(svg("mods/sapphire-files/x.svg").size(12).text_color(t.dim)))))
      .when(blame && Boolean(this.commit), el => el.child(this.commitCard(t)))
      .when(Boolean(this.picks), el => el.child(this.picksView(t)));
  }

  // The places a ⌘-clicked name is defined, or an ⌥-clicked one used: a list over the code,
  // by file, to choose from. Click outside to close.
  picksView(t) {
    const { name, label, from, hits } = this.picks;
    const files = [];
    for (const hit of hits) { const last = files[files.length - 1]; if (last?.path === hit.path) last.hits.push(hit); else files.push({ path: hit.path, hits: [hit] }); }
    const rows = files.flatMap((file, f) => [
      h_flex().id(`files-pick-file-${f}`).h(24).flex_none().items_center().gap(6).px(10).mt(f ? 4 : 0).whitespace_nowrap().text_size(11.5)
        .child(div().min_w(0).truncate().text_color(t.accent).child(file.path)).child(div().flex_none().text_color(t.dim).child(String(file.hits.length))),
      ...file.hits.map((hit, i) => h_flex().id(`files-pick-${f}-${i}`).h(ROW + 5).flex_none().items_center().gap(8).pl(18).pr(10).cursor_pointer().whitespace_nowrap().hover(el => el.bg(t.hover))
        .when(hit.path === from.path && hit.line === from.line, el => el.bg(t.selected))
        .on_click((_e, cx) => this.jump(hit.path, hit.line, from, cx))
        .child(div().w(34).flex_none().text_right().text_color(t.dim).child(String(hit.line)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(hit.text))),
    ]);
    return div().id("files-picks-sheet").absolute().inset_0().on_click((_e, cx) => { this.picks = null; cx.notify(); })
      .child(v_flex().id("files-picks").absolute().top(8).left(12).right(12).max_w(640).max_h(ROW * 18 + 40).rounded(0).overflow_hidden()
        .bg(t.popover).border_1().border_color(t.border).shadow_lg().text_size(12)
        .on_click((_e, cx) => cx.stop_propagation())
        .child(h_flex().h(28).px(10).flex_none().items_center().gap(6).border_b(1).border_color(t.border).text_color(t.dim).text_size(11.5)
          .child(div().font_semibold().text_color(t.foreground).child(name))
          .child(div().child(`· ${hits.length} ${label} in ${files.length} ${files.length === 1 ? "file" : "files"}`))
          .child(div().flex_1()))
        .child(v_flex().id("files-picks-list").flex_1().min_h(0).overflow_y_scrollbar().py(4).children(rows)));
  }

  // The tree's visible rows, flattened in order: what each is, not its elements (a virtual
  // list builds those for the rows on screen, when it asks).
  rows(prefix, depth, out) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      out.push({ path, name: entry.name, dir: entry.dir, depth, open });
      if (entry.dir && open) this.rows(path, depth + 1, out);
    }
    return out;
  }

  // One tree row. No handlers here: a virtual list takes its rows' clicks itself (on_item_click in tree).
  treeRow({ path, name, dir, depth, open }, t) {
    const mark = this.marks[`${this.root}/${path}`];
    return h_flex().h(28).mx(6).pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(0).cursor_pointer().overflow_hidden().whitespace_nowrap()
      .when(path === this.file, el => el.bg(t.selection)).when(path !== this.file, el => el.hover(s => s.bg(t.hover)))
      .child(dir ? svg(`mods/sapphire-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
      .child(svg(`mods/sapphire-files/${dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(name))
      .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)));
  }

  // Changes' "Open in Files": a full path asked for (shared "files.request"), opened once its
  // folder is this panel's (or under it).
  takeRequest(cx) {
    const want = shared("files.request");
    // (A stale one, from before a reload, is let go.)
    if (!want || want.at === this.requestAt || !this.root || Date.now() - want.at > 10000) return;
    this.requestAt = want.at;
    const base = this.root.replace(/\/+$/, "") + "/";
    if (want.path.startsWith(base)) { const path = want.path.slice(base.length); this.open(path, cx); this.scrollTo = { path, at: Date.now() }; }
    else this.say("That file is outside this folder", cx);
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    // Taken after this frame: opening expands folders and redraws, which a render can't do.
    const want = shared("files.request");
    if (want && want.at !== this.requestAt && want.at !== this.requestQueued) {
      this.requestQueued = want.at;
      cx.spawn(async cx => { await cx.sleep(0); this.takeRequest(cx); cx.notify(); });
    }
    // A light/dark switch: the open preview was colored for the other appearance, redo it.
    if (this.file && this.shownDark !== undefined && this.shownDark !== isDark()) this.show(this.file, cx);
    const t = theme(), open = Boolean(this.file), left = panelOnLeft();
    // Beside a preview, the tree takes about a third of the panel. The preview's width is
    // the one animated value: 0 with no file, the rest of the panel beside the tree, all of
    // it with the tree hidden. The tree fills what is left, so both slide together.
    const treeWidth = this.docked();
    const previewWidth = !open ? 0 : this.pinned ? Math.max(0, this.width - treeWidth) : this.width;
    const count = this.content !== null ? this.contentHits.length : this.hits.length; // rows the arrow keys walk
    const searchBar = () => h_flex().id("files-search").track_focus(this.searchHandle).h(30).flex_none().mx(6).mt(6).px(8).gap(6).items_center().rounded(0)
      .border_1().border_color(this.searching ? t.accent : t.border)
      .on_click(() => this.input.focus())
      .on_key_down((e, cx) => {
        if (e.key === "escape") { if (!this.query) return; this.input.set_value(""); this.setQuery("", cx); }
        else if (e.key === "down" && count) this.at = (this.at + 1) % count;
        else if (e.key === "up" && count) this.at = (this.at + count - 1) % count;
        else return;
        if (count) this.hitScroll.scroll_to_item(this.at);
        cx.stop_propagation(); cx.notify();
      })
      .child(svg("mods/sapphire-files/search.svg").size(14).flex_none().text_color(t.dim))
      .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground))
      .when(Boolean(this.query), el => el.child(h_flex().id("files-search-clear").size(18).flex_none().items_center().justify_center().rounded(0).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.input.set_value(""); this.setQuery("", cx); this.input.focus(); })
        .child(svg("mods/sapphire-files/x.svg").size(12).text_color(t.dim))));
    const hit = (found, i) => {
      const { path, base } = found.file, name = path.slice(base), folder = path.slice(0, Math.max(0, base - 1));
      // No handlers here: a virtual list takes its rows' clicks itself (on_item_click below).
      return h_flex().h(28).mx(6).px(8).gap(7).items_center().rounded(0).cursor_pointer().overflow_hidden().whitespace_nowrap()
        .when(i === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .child(svg("mods/sapphire-files/file.svg").size(14).flex_none().text_color(t.muted))
        .child(h_flex().flex_none().children(marked(name, base, found.marks, t.foreground, t.accent)))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().text_size(11.5).children(marked(folder, 0, found.marks, t.dim, t.accent)));
    };
    // `/text`: one row per matching line, the file dim and the line's text after it.
    const contentHit = (found, i) => h_flex().h(28).mx(6).px(8).gap(7).items_center().rounded(0).cursor_pointer().overflow_hidden().whitespace_nowrap().text_size(11.5)
      .when(i === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .child(div().flex_none().max_w(180).truncate().text_color(t.dim).child(`${found.path.split("/").pop()}:${found.line}`))
      .child(div().flex_1().min_w(0).truncate().font_family(settings().font_family ?? "JetBrains Mono").text_color(t.foreground).child(found.text));
    const contentHits = () => this.contentHits.length
      ? div().flex_1().min_h(0).relative().pt(6)
        .child(v_virtual_list("files-content-hits", this.contentHits.length, 28, i => `${this.contentHits[i]?.path}:${this.contentHits[i]?.line}`,
          range => this.contentHits.slice(range.start, range.end).map((found, k) => contentHit(found, range.start + k))).track_scroll(this.hitScroll).size_full()
          .on_item_click((key, cx) => { const i = this.contentHits.findIndex(h => `${h.path}:${h.line}` === key); if (i >= 0) { this.at = i; this.open(this.contentHits[i].path, cx, this.contentHits[i].line); } }))
        .child(Scrollbar.vertical("files-content-hits").viewport_from_layout().absolute().inset_0())
      : div().flex_1().min_h(0).p(14).text_size(12).text_color(t.dim).child(this.contentError || (this.contentBusy ? "Searching…" : this.content.length < 2 ? "Type at least 2 characters" : "No lines match"));
    const hits = () => this.content !== null ? contentHits() : this.hits.length
      ? div().flex_1().min_h(0).relative().pt(6)
        .child(v_virtual_list("files-hits", this.hits.length, 28, i => this.hits[i]?.file.path ?? String(i),
          range => this.hits.slice(range.start, range.end).map((found, k) => hit(found, range.start + k))).track_scroll(this.hitScroll).size_full()
          .on_item_click((path, cx) => { const i = this.hits.findIndex(found => found.file.path === path); if (i >= 0) { this.at = i; this.open(path, cx); } }))
        .child(Scrollbar.vertical("files-hits").viewport_from_layout().absolute().inset_0())
      : div().flex_1().min_h(0).p(14).text_size(12).text_color(t.dim).child(this.searchError || (this.files ? "No files match" : "Searching…"));
    // A virtual list, so code can scroll it: Changes' "Open in Files" puts the file at the top
    // once its folders have loaded (given up after a few seconds, or if another file is opened).
    const tree = () => {
      const paths = this.rows("", 0, []);
      if (this.scrollTo && (this.scrollTo.path !== this.file || Date.now() - this.scrollTo.at > 5000)) this.scrollTo = null;
      const target = this.scrollTo ? paths.findIndex(p => p.path === this.scrollTo.path) : -1;
      if (target >= 0) { this.treeScroll.scroll_to_item(target, "top"); this.scrollTo = null; }
      if (paths.length && !this.error) return div().flex_1().min_h(0).relative().pt(6)
        .child(v_virtual_list("files-tree", paths.length, 28, i => paths[i]?.path ?? String(i), range => paths.slice(range.start, range.end).map(row => this.treeRow(row, t)))
          .track_scroll(this.treeScroll).size_full()
          .on_item_click((path, cx) => { const row = paths.find(p => p.path === path); if (row) row.dir ? this.toggle(path, cx) : this.show(path, cx); }))
        .child(Scrollbar.vertical("files-tree").viewport_from_layout().absolute().inset_0());
      return v_flex().id("files-tree").flex_1().min_h(0).p(6)
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")));
    };
    return v_flex().id("files").size_full().min_h(0).rounded(0).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(open, el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child(div().font_semibold().child("Files"))
        // After a ⌘-click jump: back to where it came from.
        .when(open && this.history.length > 0, el => el.child(h_flex().id("files-history-back").h(22).px(6).flex_none().items_center().gap(4).rounded(0).cursor_pointer()
          .text_size(11.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.back(cx))
          .child("↩").child(div().max_w(160).truncate().child(`${this.history[this.history.length - 1].path.split("/").pop()}:${this.history[this.history.length - 1].line}`))))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(this.notice ? t.blocked : t.dim)
          .child(this.notice ?? (this.looking ? `Looking for ${this.looking}…` : this.file ?? this.root?.split(/[\\/]/).pop() ?? "")))
        // Markdown only: its source, or how it reads.
        .when(open && this.markdown !== null, el => el.child(h_flex().flex_none().gap(2).children([["source", "code", false], ["rendered", "eye", true]].map(([name, icon, rendered]) =>
          h_flex().id(`files-md-${name}`).size(24).flex_none().items_center().justify_center().rounded(0).cursor_pointer()
            .when(this.rendered === rendered, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { this.rendered = rendered; localStorage.setItem("markdown", name); cx.notify(); })
            .child(svg(`mods/sapphire-files/${icon}.svg`).size(15).text_color(this.rendered === rendered ? t.foreground : t.dim))))))
        .when(open && Boolean(this.word) && Boolean(this.view), el => el.child(h_flex().id("files-word").flex_none().max_w(220).gap(4).items_center().text_size(11).cursor_pointer()
          .on_click((_e, cx) => { this.word = this.wordRe = null; cx.notify(); })
          .child(div().min_w(0).truncate().px(5).bg(t.accent).text_color(t.accent_foreground).child(this.word))
          .child(div().flex_none().text_color(t.dim).child(`${this.wordHits()}×`))))
        .when(open && Boolean(this.view), el => el.child(h_flex().id("files-find-toggle").size(24).flex_none().items_center().justify_center().cursor_pointer()
          .when(Boolean(this.find), el => el.bg(t.selected)).hover(s => s.bg(t.hover)).tooltip("Find in file")
          .on_click((_e, cx) => this.find ? this.closeFind(cx) : this.openFind(cx))
          .child(svg("mods/sapphire-files/search.svg").size(14).text_color(this.find ? t.foreground : t.dim))))
        .when(open, el => el.child(h_flex().id("files-blame").h(24).px(7).flex_none().items_center().cursor_pointer().text_size(11.5)
          .when(this.blameOn, el => el.bg(t.selected).text_color(t.foreground)).when(!this.blameOn, el => el.text_color(t.dim)).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleBlame(cx)).child("blame")))
        .when(open && Boolean(this.githubUrl), el => el.child(h_flex().id("files-github").size(24).flex_none().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Open on GitHub")
          .on_click(() => openUrl(this.githubUrl))
          .child(svg("mods/sapphire-files/github.svg").size(15))))
        .when(open, el => el.child(h_flex().id("files-tree-toggle").size(24).flex_none().items_center().justify_center().rounded(0).cursor_pointer()
          .when(this.pinned, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { this.pinned = !this.pinned; localStorage.setItem("tree", this.pinned ? "shown" : "hidden"); cx.notify(); })
          .child(svg(`mods/sapphire-files/panel-${left ? "left" : "right"}.svg`).size(15).text_color(this.pinned ? t.foreground : t.dim)))))
      .child(h_flex().id("files-body").relative().flex_1().min_h(0).items_start()
        // Reported in window pixels; widths written here are before the app's zoom.
        .on_size_change((size, cx) => { const width = Math.round(size.width / (settings().zoom || 1)); if (width !== this.width) { this.width = width; cx.notify(); } })
        // Both sides clip: their content keeps its final width while the edge between them moves.
        // The tree sits right of the preview, or left of it when the panel is on the left.
        .children(left ? [v_flex().id("files-side").flex_1().min_w(0).h_full().min_h(0).overflow_hidden()
          .child(v_flex().w_full().flex_1().min_h(0)
            .when(open, el => el.min_w(treeWidth).when(left, el => el.border_r(1)).when(!left, el => el.border_l(1)).border_color(this.dragging ? t.accent : t.border))
            .child(searchBar())
            .child(this.query.trim() ? hits() : tree())
            // The tree's inner edge (left, or right when mirrored): a grip a few px wide, lit on hover.
            .when(open && this.pinned, el => el.relative().child(div().id("files-resize").absolute().top_0().when(left, el => el.right_0().border_r(2)).when(!left, el => el.left_0().border_l(2)).h_full().w(6).cursor_col_resize()
              .border_color(this.dragging ? t.accent : "#00000000").hover(s => s.border_color(t.accent))
              .on_mouse_down("left", (e, cx) => {
                cx.stop_propagation();
                if (e.click_count === 2) { this.dragging = false; this.treeWidth = null; localStorage.removeItem("treeWidth"); }
                else { this.dragging = true; this.dragSeen = false; }
                cx.notify();
              })))), v_flex().id("files-preview").w(previewWidth).h_full().min_h(0).flex_none().overflow_hidden()
          .when(!this.dragging, el => el.transition("width", { duration: SLIDE, easing: "ease-out" })) // a drag follows the pointer
          .when(open, el => el.child(v_flex().w(previewWidth).flex_1().min_h(0)
            .child(this.view ? this.codeView(t) : this.markdown !== null && this.rendered ? this.markdownView() : this.code ? Editor.new(this.code).flex_1().min_h(0) : this.fileError ? div().p(12).text_color(t.dim).child(this.fileError) : div())))] : [v_flex().id("files-preview").w(previewWidth).h_full().min_h(0).flex_none().overflow_hidden()
          .when(!this.dragging, el => el.transition("width", { duration: SLIDE, easing: "ease-out" })) // a drag follows the pointer
          .when(open, el => el.child(v_flex().w(previewWidth).flex_1().min_h(0)
            .child(this.view ? this.codeView(t) : this.markdown !== null && this.rendered ? this.markdownView() : this.code ? Editor.new(this.code).flex_1().min_h(0) : this.fileError ? div().p(12).text_color(t.dim).child(this.fileError) : div()))), v_flex().id("files-side").flex_1().min_w(0).h_full().min_h(0).overflow_hidden()
          .child(v_flex().w_full().flex_1().min_h(0)
            .when(open, el => el.min_w(treeWidth).when(left, el => el.border_r(1)).when(!left, el => el.border_l(1)).border_color(this.dragging ? t.accent : t.border))
            .child(searchBar())
            .child(this.query.trim() ? hits() : tree())
            // The tree's inner edge (left, or right when mirrored): a grip a few px wide, lit on hover.
            .when(open && this.pinned, el => el.relative().child(div().id("files-resize").absolute().top_0().when(left, el => el.right_0().border_r(2)).when(!left, el => el.left_0().border_l(2)).h_full().w(6).cursor_col_resize()
              .border_color(this.dragging ? t.accent : "#00000000").hover(s => s.border_color(t.accent))
              .on_mouse_down("left", (e, cx) => {
                cx.stop_propagation();
                if (e.click_count === 2) { this.dragging = false; this.treeWidth = null; localStorage.removeItem("treeWidth"); }
                else { this.dragging = true; this.dragSeen = false; }
                cx.notify();
              }))))])
        // While dragging, a clear sheet over both sides takes the pointer: nothing under it
        // (rows, the editor, scrollbars) hovers or steals the moves, and the cursor stays.
        .when(this.dragging, el => el.child(div().id("files-drag").absolute().inset_0().cursor_col_resize()
          .on_mouse_move((e, cx) => {
            this.dragSeen = true;
            if (!e.bounds?.width || !this.width) return;
            const at = e.local_position.x / e.bounds.width, wanted = Math.round(this.width * (left ? at : 1 - at));
            const next = Math.max(TREE_MIN, Math.min(wanted, Math.max(TREE_MIN, this.width - PREVIEW_MIN)));
            if (next !== this.treeWidth) { this.treeWidth = next; cx.notify(); }
          })
          .on_mouse_up("left", (_e, cx) => this.drop(cx))
          .on_hover((hovered, cx) => { if (hovered) this.dragSeen = true; else if (this.dragSeen) this.drop(cx); }))));
  }
}
