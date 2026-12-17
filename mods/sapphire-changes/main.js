import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, run, setShared } from "herdr";

// The GitHub page of a remote URL (git@github.com:o/r.git, https://github.com/o/r), else null.
function github(url) {
  const m = url?.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}
import { appearance, colorize } from "./diff-highlight.js";

// Opaque GitHub-style diff fills: independent of the terminal's ANSI palette.
// Keep the number gutter stronger, and readable even when the row is selected.
const DIFF_COLORS = {
  dark: {
    "+": { background: "#183c29", gutter: "#245b38", foreground: "#aff5b4" },
    "-": { background: "#4b2328", gutter: "#703139", foreground: "#ffdcd7" },
  },
  light: {
    "+": { background: "#dafbe1", gutter: "#aceebb", foreground: "#116329" },
    "-": { background: "#ffebe9", gutter: "#ffcecb", foreground: "#82071e" },
  },
};

// Abre uma URL no navegador: `open` no macOS, `xdg-open` no Linux.
const openUrl = (url) => exec("sh", ["-c", 'if command -v xdg-open >/dev/null 2>&1; then xdg-open "$1"; else open "$1"; fi', "sh", url]).catch(() => null);

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const HOLD = 1200; // ms a diff waits for its colors before showing plain
// Double-click on a diff line lights the name under the pointer. The column comes from the
// pointer's x: the code starts after the 30px number column and the 10px gap, in an 11px
// mono font whose glyphs are 0.6em wide.
const DOUBLE_MS = 450, TEXT_LEFT = 40, FONT = 11, CHAR_EM = 0.6, NAME = /[A-Za-z_$][\w$]*/g;
// A tab is drawn as this many spaces (as in Files), so a column on screen maps back to text.
const TAB = 2, TAB_TEXT = " ".repeat(TAB);
const countLines =(text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: line.slice(1) || " " };
    if (kind === "+") return { kind, number: next++, text: line.slice(1) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: line.slice(1) || " " }; }
    return { kind: "", text: line };
  });
}

export default class Changes extends View {
  init(_props, cx) {
    this.files = []; this.rows = []; this.diffWidth = 0; this.message = ""; this.handle = cx.focus_handle();
    this.listH = Number(localStorage.getItem("listHeight")) || null; this.dragging = false;
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch { this.watched = null; }
    });
  }

  refresh(cx) {
    if (this.loading || this.busy) return;
    const { cwd, on } = location(), context = key();
    if (context !== this.context) {
      this.context = context; this.root = null; this.files = []; this.open = null; this.word = this.wordRe = this.wordFiles = this.wordTotal = null;
      this.setLines([]); this.message = ""; this.input.set_value(""); this.error = null; this.note = null; this.watched = null; this.closed = false; this.limited = false;
    }
    if (!cwd) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (key() !== context) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.setLines([]); this.open = null; this.error = "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
        if (status.code !== 0) throw new Error(status.stderr);
        const head = await git(["rev-parse", "--verify", "HEAD"]);
        const stats = {};
        const results = head.code === 0 ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        const entries = status.stdout.split("\0").filter(Boolean);
        for (const entry of entries.slice(0, 1000)) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        if (key() !== context) return;
        // For each file's GitHub link: the repository's page, and the branch this one tracks
        // there (else the default branch, "HEAD").
        if (this.remoteRoot !== root) {
          const [origin, upstream] = await Promise.all([git(["remote", "get-url", "origin"]), git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])]);
          this.remote = origin.code === 0 ? github(origin.stdout) : null;
          this.remoteRef = upstream.code === 0 ? upstream.stdout.trim().replace(/^[^/]+\//, "") : "HEAD";
          this.remoteRoot = root;
        }
        this.root = root; this.on = on; this.hasHead = head.code === 0; this.files = files; this.limited = entries.length > 1000; this.error = null;
        this.watch(root, cx);
        if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; this.setLines([]); }
        // The first file's diff shows until you pick another.
        if (!this.open && !this.closed && files.length) this.open = files[0].path;
        if (this.open) {
          try { await this.load(this.open, context, cx); }
          catch { if (key() === context) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (e) { if (key() === context) this.error = String(e); }
      finally { this.loading = false; cx.notify(); }
    });
  }

  async load(path, context, cx) {
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on;
    if (!file) return;
    let lines;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    // Where each side of the diff lives, for its colors: the file on disk and the HEAD version.
    const source = { root, on, newRef: file.status === "D" ? null : "worktree", oldRef: this.hasHead && !file.fresh && file.status !== "A" ? "HEAD" : null };
    if (key() === context && this.open === path) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line), path, cx, source);
  }

  setLines(lines, path, cx, source) {
    // The same diff again (the 10-second refresh, mostly): keep the rows, colors included.
    const text = lines.join("\n");
    if (path && this.lines === text && this.linesPath === path) return;
    this.lines = text; this.linesPath = path;
    const rows = diffRows(lines), width = Math.max(300, ...lines.map(line => (line.length + (line.match(/\t/g)?.length ?? 0) * (TAB - 1)) * 7 + 50));
    const show = () => { this.rows = rows; this.diffWidth = width; this.sel = null; this.countWord(); };
    if (!(path && cx)) { show(); return; }
    // The diff shows once its GitHub colors are in, or after HOLD ms plain (the colors come when they come),
    // so it appears colored at once rather than plain and then colored.
    const colors = colorize(path, rows, source);
    cx.spawn(async (cx) => {
      await Promise.race([colors, cx.sleep(HOLD)]);
      if (this.lines === text && this.linesPath === path) { show(); cx.notify(); }
      if (await colors && this.rows === rows) cx.notify();
    });
  }

  pick(path, cx) {
    this.open = this.open === path ? null : path; this.setLines([]); this.note = null;
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(path, context, cx); }
      catch (e) { if (key() === context && this.open === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  commit(cx) {
    if (!this.message.trim() || !this.root || this.busy || this.loading || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (key() === context) { this.message = ""; this.input.set_value(""); }
      } catch (e) { if (key() === context) this.note = `Commit failed: ${e}`; }
      finally { this.busy = false; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  // Lines picked for copying: a click picks one, ⇧-click extends from it. (A virtual list
  // reports clicks per row, not drags, so the selection is by whole lines.)
  select(index, cx) {
    if (!this.rows[index]) return;
    // A second click on the same row soon after is a double-click: light the word under the pointer.
    const now = Date.now(), double = this.lastClick && this.lastClick.index === index && now - this.lastClick.at < DOUBLE_MS;
    this.lastClick = double ? null : { index, at: now };
    if (double) { this.lightWord(index, cx); return; }
    this.sel = this.shift && this.sel ? { anchor: this.sel.anchor, end: index } : { anchor: index, end: index };
    this.handle.focus(); // so ⌘C reaches this panel
    cx.notify();
  }

  selected() {
    if (!this.sel) return null;
    const from = Math.min(this.sel.anchor, this.sel.end), to = Math.max(this.sel.anchor, this.sel.end);
    return { from, to, rows: this.rows.slice(from, to + 1).filter((r) => r.kind !== "@") };
  }

  // ⌘C: the selected lines as code (without the +/- marks). ⌥⌘C: the same, headed by the
  // file and its line range, for handing to an agent.
  copy(withPlace, cx) {
    const picked = this.selected();
    if (!picked || !picked.rows.length) return;
    // With the place, removed lines are left out (when anything else is selected) so the
    // code is exactly what the file holds at those lines.
    const kept = withPlace && picked.rows.some((r) => r.kind !== "-") ? picked.rows.filter((r) => r.kind !== "-") : picked.rows;
    const code = kept.map((r) => (r.text === " " ? "" : r.text)).join("\n");
    let text = code;
    if (withPlace) {
      const numbers = kept.filter((r) => r.kind !== "-" && r.number !== undefined).map((r) => r.number);
      const lines = numbers.length ? (numbers[0] === numbers.at(-1) ? `:${numbers[0]}` : `:${numbers[0]}-${numbers.at(-1)}`) : "";
      text = `${this.linesPath}${lines}\n\`\`\`\n${code}\n\`\`\``;
    }
    cx.write_to_clipboard(text);
    const n = kept.length;
    this.copied = `Copied ${n} line${n === 1 ? "" : "s"}`;
    const mark = this.copied;
    cx.timer.after(1500, (cx) => { if (this.copied === mark) { this.copied = null; cx.notify(); } });
    cx.notify();
  }

  // The name under the pointer on a double-clicked row, lit everywhere in this diff;
  // double-clicking it again (or Esc) turns it off.
  lightWord(index, cx) {
    const row = this.rows[index];
    if (!row || row.kind === "@") return;
    const zoom = settings().zoom || 1, col = Math.floor(((this.pointerX ?? 0) / zoom - TEXT_LEFT) / (FONT * CHAR_EM));
    // The character under that screen column: tabs take TAB columns.
    let at = 0, pos = -1;
    for (let i = 0; i < row.text.length; i++) { const w = row.text[i] === "\t" ? TAB : 1; if (col < at + w) { pos = i; break; } at += w; }
    let word = null;
    for (const m of row.text.matchAll(NAME)) if (m.index <= pos && pos < m.index + m[0].length) { word = m[0]; break; }
    this.word = !word || word === this.word ? null : word;
    this.wordRe = this.word ? new RegExp(`(?<![\\w$])${this.word.replace(/\$/g, "\\$")}(?![\\w$])`, "g") : null;
    this.countWord();
    this.wordFiles = null; this.wordTotal = null;
    if (this.word) this.findWord(this.word, cx);
    cx.notify();
  }

  countWord() {
    this.wordCount = this.word ? this.rows.reduce((n, r) => n + (r.kind === "@" ? 0 : (r.text.match(this.wordRe) ?? []).length), 0) : 0;
  }

  // Where else the word is, in the whole repository (tracked and untracked, .gitignore honored):
  // a count per file, shown on the changed files that have it, and a total in the header.
  findWord(word, cx) {
    const root = this.root, on = this.on, context = this.context;
    if (!root) return;
    cx.spawn(async (cx) => {
      const r = await exec("git", [...READ, "grep", "-c", "-w", "-F", "-I", "--untracked", "-z", "-e", word, "--", "."], { cwd: root, on }).catch(() => null);
      if (!r || (r.code !== 0 && r.code !== 1) || this.word !== word || this.context !== context) return;
      const files = {};
      let total = 0;
      // -z -c: "path\0count\n" per file.
      for (const line of r.stdout.split("\n")) {
        const [path, count] = line.split("\0");
        if (path && count) { files[path] = Number(count); total += Number(count); }
      }
      this.wordFiles = files; this.wordTotal = total;
      cx.notify();
    });
  }

  // A run's text in pieces, the lit word marked: [{ text, lit }].
  pieces(text) {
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

  rowIcon(id, icon, tip, t, f) {
    return div().id(id).size(18).flex_none().flex().items_center().justify_center().text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); f(cx); })
      .child(svg(`mods/sapphire-changes/${icon}.svg`).size(13));
  }

  // The Files panel opens it: a request it reads when it draws (by full path, since its folder
  // can be above this repository), then the panel switches to Files.
  openInFiles(path, cx) {
    setShared("files.request", { path: `${this.root}/${path}`, at: Date.now() });
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
  }

  diffRow({ kind, number, text, runs }, t, picked) {
    if (kind === "@") return div().w_full().px(12).h(20).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    const diff = DIFF_COLORS[appearance()][kind];
    const parts = (runs ?? [{ text, color: t.foreground }]).flatMap((run) => this.pieces(run.text).map((p) => ({ ...p, text: p.text.replace(/\t/g, TAB_TEXT), color: run.color })));
    return h_flex().w_full().h(20).flex_none().gap(10).when(Boolean(diff), (e) => e.bg(diff.background)).when(picked, (e) => e.bg(t.selected))
      .child(div().w(30).h(20).flex_none().text_right().text_color(diff ? diff.foreground : t.dim).when(Boolean(diff), (e) => e.bg(diff.gutter)).child(number === undefined ? "" : String(number)))
      .child(h_flex().flex_1().min_w(0).items_center().whitespace_nowrap().children(parts.map((p) =>
        div().flex_none().text_color(p.lit ? t.accent_foreground : p.color).when(p.lit, (e) => e.bg(t.accent).rounded(0)).child(p.text))));
  }

  render(cx) {
    if (key() !== this.context) this.refresh(cx);
    const t = theme(), add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    // The file list's height: the person's own once they drag the line under it (remembered;
    // double-click it for the automatic one), else fitted to the files, up to 200 px.
    const HEADER = 42, auto = Math.min(200, Math.max(44, this.files.length * 28 + 12));
    const listH = this.listH ? Math.max(44, Math.min(this.listH, Math.max(44, (this.height ?? 600) - HEADER - 80))) : auto;
    return v_flex().id("changes").relative().size_full().min_h(0).rounded(0).overflow_hidden()
      // Reported in window pixels; heights written here are before the app's zoom.
      .on_size_change((size, cx) => { const h = Math.round(size.height / (settings().zoom || 1)); if (h !== this.height) { this.height = h; cx.notify(); } }).bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
        // ⌥C types "ç" on a Mac keyboard, so ⌥⌘C can arrive as either key. On Linux ⌘C comes as Ctrl(+Shift)+C.
        else if (!this.typing && (e.modifiers.platform || e.modifiers.control) && this.sel && (e.key === "c" || e.key === "ç" || /(^|-)[cç]$/i.test(e.keystroke ?? ""))) {
          this.copy(e.modifiers.alt, cx); cx.stop_propagation();
        }
        else if (!this.typing && e.key === "escape" && (this.sel || this.word)) { this.sel = null; this.word = this.wordRe = this.wordFiles = this.wordTotal = null; cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Changes"))
        .child(div().px(5).py(1).rounded(0).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${this.files.length} files`))
        .child(div().flex_1()).when(Boolean(this.copied), (e) => e.child(div().text_size(11).text_color(t.dim).child(this.copied)))
        .when(Boolean(this.word) && !this.copied, (e) => e.child(h_flex().max_w(260).min_w(0).gap(4).items_center().text_size(11)
          .child(div().min_w(0).truncate().px(5).rounded(0).bg(t.accent).text_color(t.accent_foreground).child(this.word))
          .child(div().flex_none().text_color(t.dim).child(`${this.wordCount} here${this.wordTotal === null || this.wordTotal === undefined ? "" : ` · ${this.wordTotal} in project`}`))))
        .child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
      .child(v_flex().id("changes-list").flex_none().h(listH).overflow_y_scrollbar().p(6).border_b(1).border_color(this.dragging ? t.accent : t.border).children(this.files.map((f) => {
        const parts = f.path.split("/"), name = parts.pop();
        return h_flex().id(`change-${f.path}`).h(28).flex_none().px(8).gap(8).items_center().rounded(0).cursor_pointer().when(this.open === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(f.path, cx))
          .child(div().w(14).text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
          .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().max_w(260).min_w(0).truncate().child(name)))
          .when(Boolean(this.wordFiles?.[f.path]), (e) => e.child(div().px(5).rounded(0).bg(t.accent).text_color(t.accent_foreground).text_size(10).child(`${this.wordFiles[f.path]}×`)))
          // Open the file in the Files panel (not a deleted one), or on GitHub (not one GitHub
          // can't have yet: new, untracked).
          // Fixed slots, so the icons and the counts line up from row to row whatever a row has.
          .child(h_flex().flex_none().items_center().gap(2)
            .child(f.status !== "D" ? this.rowIcon(`change-files-${f.path}`, "file", "Open in Files", t, (cx) => this.openInFiles(f.path, cx)) : div().w(18).flex_none())
            .when(Boolean(this.remote), (e) => e.child(f.status !== "A" ? this.rowIcon(`change-gh-${f.path}`, "github", "Open on GitHub", t, () => openUrl(`${this.remote}/blob/${this.remoteRef}/${f.path.split("/").map(encodeURIComponent).join("/")}`)) : div().w(18).flex_none()))
            .child(div().w(30).flex_none().text_right().text_size(11).text_color(t.ansi2).child(f.add > 0 ? `+${f.add}` : ""))
            .child(div().w(30).flex_none().text_right().text_size(11).text_color(t.ansi1).child(f.del > 0 ? `−${f.del}` : "")));
      })).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder")))))
      // The line under the list: a grip a few px tall, lit on hover; drag to resize.
      .child(div().id("changes-resize").relative().h(0).flex_none()
        .child(div().id("changes-resize-grip").absolute().left_0().right_0().top(-4).h(7).cursor_row_resize()
          .border_b(2).border_color(this.dragging ? t.accent : "#00000000").hover((s) => s.border_color(t.accent))
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            if (e.click_count === 2) { this.dragging = false; this.listH = null; localStorage.removeItem("listHeight"); }
            else { this.dragging = true; this.listH = listH; }
            cx.notify();
          })))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
        .child(div().id("changes-diff-x").size_full().overflow_x_scrollbar()
          // ⇧ is read off pointer moves, for ⇧-click: the list's click reports only the row.
          .child(div().id("changes-diff-sheet").w_full().min_w(this.diffWidth).h_full().on_mouse_move((e) => { this.shift = Boolean(e.modifiers.shift); this.pointerX = e.local_position.x; })
            .child(v_virtual_list("changes-diff", this.rows.length, 20, (i) => String(i), (range) => {
              const picked = this.selected();
              return this.rows.slice(range.start, range.end).map((row, k) => {
                const i = range.start + k;
                return this.diffRow(row, t, Boolean(picked) && i >= picked.from && i <= picked.to);
              });
            }).size_full().on_item_click((key, cx) => this.select(Number(key), cx)))))
        .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
        .when(!this.open && this.files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_color(t.dim).child("Select a file to view its changes"))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      // While dragging, a clear sheet over the panel takes the pointer (nothing under it hovers
      // or steals the moves) and the cursor stays.
      .when(this.dragging, (e) => e.child(div().id("changes-drag").absolute().inset_0().cursor_row_resize()
        .on_mouse_move((e, cx) => {
          const next = Math.round(e.local_position.y / (settings().zoom || 1)) - HEADER;
          const fitted = Math.max(44, Math.min(next, Math.max(44, (this.height ?? 600) - HEADER - 80)));
          if (fitted !== this.listH) { this.listH = fitted; cx.notify(); }
        })
        .on_mouse_up("left", (_e, cx) => { this.dragging = false; localStorage.setItem("listHeight", String(this.listH)); cx.notify(); })
        .on_hover((hovered, cx) => { if (!hovered && this.dragging) { this.dragging = false; localStorage.setItem("listHeight", String(this.listH)); cx.notify(); } })));
  }
}
