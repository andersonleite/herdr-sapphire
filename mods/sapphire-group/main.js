// Groups of spaces (sapphire-spaces draws them and keeps them in shared "space.groups":
// { list: [{ id, name }], of: { <space id>: <group id> } }). Two looks, by props().mode:
// "menu": a group's right-click menu (rename, delete); "name": a prompt that names a
// new group (no props().group) or renames one. Deleting a group leaves its spaces, ungrouped.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, shared, setShared } from "herdr";

const read = () => {
  const g = shared("space.groups");
  return { list: [...(g?.list ?? [])], of: { ...(g?.of ?? {}) } };
};

const ITEMS = [["Rename", "square-pen"], ["Delete group", "x"]];

export default class Group extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.at = 0;
    this.handle = cx.focus_handle();
    if (p.mode !== "name") { this.handle.focus(); return; }
    this.text = read().list.find((g) => g.id === p.group)?.name ?? "";
    this.input = InputState.new({ value: this.text });
    if (this.text) this.input.set_selected_range({ start: 0, end: this.text.length });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("submit", () => this.save());
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
  }

  save() {
    const p = props() ?? {};
    const name = (this.text ?? "").trim();
    closeOverlay(p.overlay);
    if (!name) return;
    const G = read();
    if (p.group) G.list = G.list.map((g) => (g.id === p.group ? { ...g, name } : g));
    else G.list.push({ id: `g${Date.now().toString(36)}`, name });
    setShared("space.groups", G);
  }

  choose(i) {
    const p = props() ?? {};
    closeOverlay(p.overlay);
    if (i === 0) openOverlay({ mod: "sapphire-group", kind: "dialog", width: 380, height: 210, props: { mode: "name", group: p.group } });
    else if (i === 1) {
      const G = read();
      G.list = G.list.filter((g) => g.id !== p.group);
      for (const [space, g] of Object.entries(G.of)) if (g === p.group) delete G.of[space];
      setShared("space.groups", G);
    }
  }

  menu(t) {
    return v_flex().id("group-menu").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % ITEMS.length;
        else if (e.key === "up") this.at = (this.at + ITEMS.length - 1) % ITEMS.length;
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(ITEMS.map(([label, icon], i) => h_flex().id(`gi-${i}`).h(31).px(8).gap(9).rounded(0).items_center()
        .text_color(t.foreground)
        .when(i === this.at, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.choose(i))
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(label))));
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    if (p.mode !== "name") return this.menu(t);
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(0)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("group-name").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); } })
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child(p.group ? "Rename group" : "New group"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Name"))
      .child(Input.new(this.input).h(36).px(10).rounded(0).border_1().border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(button("gn-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(button("gn-save", "Save", true, () => this.save())));
  }
}
