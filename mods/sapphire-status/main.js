import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, run, layout } from "herdr";

// Where the side panel (Files / Changes / Graph) sits beside the terminals: read off the
// layout's work-body (a row or a column, the panel first or last), and moved by rewriting
// those two fields of the tree (layout.set): the panel's size, shown state and tabs stay.
const SIDES = [["left", "Panel on the left"], ["top", "Panel on top"], ["bottom", "Panel at the bottom"], ["right", "Panel on the right"]];
function sideOf(tree) {
  const body = find(tree, "work-body");
  if (!body) return null;
  const first = body.children?.[0]?.id === "panel";
  return body.type === "column" ? (first ? "top" : "bottom") : (first ? "left" : "right");
}
function dock(side) {
  const tree = JSON.parse(JSON.stringify(layout())), body = find(tree, "work-body");
  const main = body?.children?.find(c => c.id === "main"), panel = body?.children?.find(c => c.id === "panel");
  if (!main || !panel) return;
  body.type = side === "top" || side === "bottom" ? "column" : "row";
  body.children = side === "left" || side === "top" ? [panel, main] : [main, panel];
  run("layout.set", { layout: tree });
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class WorkspaceStatus extends View {
  render() {
    const t = theme();
    const side = sideOf(layout());
    return h_flex().size_full().px(8).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      // Where the side panel sits: left, top, bottom, right.
      .child(h_flex().flex_none().items_center().children(SIDES.map(([where, tip]) => {
        const on = side === where;
        return h_flex().id(`dock-${where}`).size(22).flex_none().items_center().justify_center().cursor_pointer()
          .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(tip).on_click(() => { if (!on) dock(where); })
          .child(svg(`mods/sapphire-status/dock-${where}.svg`).size(13));
      })))
      .child(div().flex_1())
      // Settings, where the sidebar's footer had it (that footer is gone from sapphire).
      .child(div().id("settings").size(22).flex_none().flex().items_center().justify_center().cursor_pointer().text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Settings")
        .on_click(() => run("app.settings")).child(svg("mods/workspace-chrome/settings.svg").size(14)));
  }
}
