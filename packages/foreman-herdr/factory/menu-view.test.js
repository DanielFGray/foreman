import { describe, expect, mock, test } from "bun:test";
import { gpuiBase, gpuiKit, herdr, renderElements } from "../foreman/gpui-stub.js";

// Drives a space menu's colour picker through its rendered rows: opens the
// menu with openMenu, clicks the colour action, then a colour row.
let overlay = null;
let closed = null;
let props = {};
let saved = { s2: "ansi5" };
mock.module(
  "herdr",
  herdr({
    props: () => props,
    openOverlay: (spec) => {
      overlay = spec;
    },
    closeOverlay: (id) => {
      closed = id;
    },
    shared: (key) => (key === "space.colors" ? saved : undefined),
    setShared: (key, value) => {
      if (key === "space.colors") saved = value;
    },
  }),
);
mock.module("gpui-kit", gpuiKit);
mock.module("gpui-base", () => ({
  ...gpuiBase(),
  InputState: { new: () => ({ on() {}, set_value() {}, focus() {}, value: () => "" }) },
}));
mock.module("websocket", () => ({ WebSocket: {} }));
const { openMenu } = await import("./show.js");
const { ITEM_HEIGHT, spaceMenu } = await import("./menu.js");
const { initMenu, menuView } = await import("./menu-view.js");
const { colorsFor } = await import("./move-pane.js");

// Every node of a rendered tree, depth first.
const nodesOf = (node) => (typeof node === "object" && node !== null ? [node, ...node.items.flatMap(nodesOf)] : []);

describe("space menu colour picker", () => {
  test("a tile with no project sizes its popup for the picker and sets the chosen colour", () => {
    const space = { id: "s1", name: "scratch", terminals: 0 };
    overlay = null;
    closed = null;
    saved = { s2: "ansi5" };
    openMenu("scratch", spaceMenu({ project: null, folder: null, spaces: [space] }));
    props = { ...overlay.props, overlay: "popup" };

    const view = {};
    const cx = { notify() {}, stop_propagation() {} };
    initMenu(view, cx);
    const render = () => nodesOf(renderElements(() => menuView({}, view)));
    const click = (id) => render().find((node) => node.attributes.id === id).attributes.on_click({}, cx);

    click("menu-colour:s1");
    const picker = render().filter((node) => node.attributes.id?.startsWith("menu-colour:ansi"));
    expect(picker).toHaveLength(6);
    expect(overlay.height).toBeGreaterThanOrEqual(picker.length * ITEM_HEIGHT);

    click("menu-colour:ansi3");
    expect(saved).toEqual({ s2: "ansi5", s1: "ansi3" });
    expect(closed).toBe("popup");
    expect(colorsFor([space, { id: "s2", name: "other" }], saved).colors).toEqual({ s1: "ansi3", s2: "ansi5" });
  });
});
