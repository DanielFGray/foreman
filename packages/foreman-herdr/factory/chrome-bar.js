// The window bar (`part: "bar"`): the layout's own title strip. A mod element
// cannot be a window drag region, so the layout gives this mod its own block
// with `window_drag: true`; the empty gap between the two groups takes the
// press and drags the window, and every button stops its press.
//
// Left group: panel toggles, palette, settings. Right group: the fleet (its
// state, what needs you, running agents against slots, the machine meter),
// the plan usage of every signed-in agent service (`usage-bar.js`), the shown
// space's machine and branch, the clock, then the window buttons where the
// system draws none. The bar is in every layout and every space, so what is
// global to the fleet and the machine lives here, not on the floor. The fleet
// comes from foreman's `Hud` stream over the bar's own connection (`rpc.js`).
// Add a group's items inside `left` or `right` below.
import { div } from "gpui-kit";
import { startUsage, usageSegments } from "./usage-bar.js";
import { button } from "./parts.js";
import { h_flex } from "gpui-base";
import {
  agents,
  checking,
  keys,
  layout,
  props,
  run,
  setShared,
  shared,
  spaces,
  updates,
  window as windowState,
} from "herdr";
import {
  clockText,
  fleetChip,
  NEEDS_YOU_ASKED,
  needsYouChip,
  whereText,
  panelCommands,
  panelSync,
  panelToggles,
  SAVE_HOLD_MS,
  showFloorCommands,
  slotsChip,
  updateReady,
  windowButtons,
} from "./chrome.js";
import { waitingAgents } from "./floor.js";
import { meterOf } from "./power.js";
import { meterView } from "./power-panel.js";
import { DEFAULT_URL, UiClient } from "./rpc.js";
import { openSpaceMenu } from "./show.js";

export const initBar = (view, cx) => {
  view.panels = { space: undefined, pending: null };
  // The last `Hud` value and the socket's state (`UiClient.run`).
  view.hud = null;
  view.connection = "connecting";
  // The clock shows minutes, so a redraw every 15 seconds is never a minute late.
  cx.timer.every(15_000, () => cx.notify());
  if (checking()) return;
  startUsage(cx);
  // init's cx outlives the call, so a stream value redraws through it.
  view.client = new UiClient(props()?.url ?? DEFAULT_URL);
  view.client.stream(
    "Hud",
    null,
    (hud) => {
      view.hud = hud;
      cx.notify();
    },
    (reason) => {
      view.hud = null;
      view.connection = `stream ended: ${reason}`;
      cx.notify();
    },
  );
  cx.spawn((cx) =>
    view.client.run(cx, (state) => {
      view.connection = state;
      cx.notify();
    }),
  );
};

export const chromeBar = (t, view) => {
  const toggles = syncPanels(view);
  const space = spaces().find((one) => one.active)?.id;
  const hint = keys().find((key) => key.section === "global" && key.action === "app.palette")?.keys;
  const left = h_flex()
    .gap(4)
    .items_center()
    .children(
      toggles.map((toggle) =>
        barButton(t, `panel-${toggle.id}`, toggle.label, toggle.on, `Show ${toggle.label}`, () =>
          choosePanel(view, space, toggle.on ? null : toggle.id),
        ),
      ),
    )
    .child(
      barButton(
        t,
        "palette",
        "Search or run",
        false,
        hint ? `Command palette (${hint})` : "Command palette",
        () => run("app.palette"),
      ),
    )
    .child(
      barButton(t, "settings", "Settings", false, "Settings", () => run("app.settings"))
        .relative()
        .when(updateReady(updates()), (el) =>
          el.child(div().absolute().top(2).right(2).size(5).rounded(3).bg(t.accent)),
        ),
    );
  const shown = spaces().find((one) => one.active);
  const right = h_flex()
    .gap(4)
    .items_center()
    .child(fleetGroup(t, view))
    .child(usageSegments(t))
    .child(
      shown === undefined
        ? div().px(6).text_color(t.muted).child(whereText(shown))
        : barButton(
            t,
            "space-menu",
            whereText(shown),
            false,
            `${shown.name} · space & worktree actions`,
            () => openSpaceMenu({ title: shown.name, ids: [shown.id], omitSelect: true }),
          ).on_mouse_down("right", (_event, cx) => {
            cx.stop_propagation();
            openSpaceMenu({ title: shown.name, ids: [shown.id], omitSelect: true });
          }),
    )
    .child(div().px(6).text_color(t.muted).child(clockText(new Date())))
    .children(
      windowButtons(windowState()).map((one) =>
        barButton(t, `window-${one.id}`, one.glyph, false, one.tip, () => run(one.command)),
      ),
    );
  return h_flex()
    .size_full()
    .px(8)
    .gap(8)
    .items_center()
    .bg(t.surface)
    .text_color(t.foreground)
    .text_size(12)
    .border_b(1)
    .border_color(t.border)
    .child(left)
    .child(div().flex_1().h_full())
    .child(right);
};

// The fleet: its state and, while foreman answers, what needs you, running
// agents against slots and the machine meter. Without a live connection only
// the state chip shows, so no old value reads as current.
const fleetGroup = (t, view) => {
  const fleet = fleetChip(view.hud, view.connection);
  const hud = view.connection === "live" ? view.hud : null;
  const group = h_flex()
    .flex_none()
    .gap(8)
    .items_center()
    .child(
      h_flex()
        .id("fleet-state")
        .gap(4)
        .items_center()
        .px(4)
        .tooltip(fleet.tip)
        .child(div().size(6).rounded(3).bg(t[fleet.tone]))
        .child(div().font_semibold().text_color(t[fleet.tone]).child(fleet.text)),
    );
  if (hud === null) return group;
  const needs = needsYouChip(hud, waitingAgents(agents(), hud.taskTerminals).length);
  const slots = slotsChip(hud);
  const meter = meterOf(hud.machine, hud.availableMemory);
  return group
    .child(
      barButton(
        t,
        "needs-you",
        h_flex()
          .gap(4)
          .items_center()
          .child(div().size(6).rounded(3).bg(needs.count > 0 ? t.blocked : t.muted))
          .child(div().child(needs.text)),
        false,
        needs.tip,
        askFloorForNeedsYou,
      ),
    )
    .child(div().id("fleet-slots").px(4).text_color(t.muted).tooltip(slots.tip).child(slots.text))
    .when(meter !== null, (el) => el.child(meterView(t, meter).flex_none()));
};

// Asks the floor to show what needs you, and shows the floor's block when the
// layout hides it. The floor reads the stamp (`NEEDS_YOU_ASKED`) when it draws.
const askFloorForNeedsYou = () => {
  setShared(NEEDS_YOU_ASKED, Date.now());
  for (const [name, args] of showFloorCommands(layout())) run(name, args);
};

const barButton = (t, id, label, on, tip, onClick) =>
  button(
    t,
    id,
    label,
    (cx) => {
      cx.stop_propagation();
      onClick();
      cx.notify();
    },
    { kind: on ? "selected" : "plain" },
  )
    .flex_none()
    .accessibility_label(tip)
    .tooltip(tip)
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation());

// Runs the panel memory for the shown space and returns the toggles to draw.
const syncPanels = (view) => {
  const enabled = shared("workspace.panels") ?? ["files", "changes"];
  const toggles = panelToggles(layout(), enabled);
  const space = spaces().find((one) => one.active)?.id;
  if (toggles.length === 0 || space === undefined || checking()) return toggles;
  const shown = toggles.find((toggle) => toggle.on)?.id ?? null;
  const step = panelSync(view.panels, space, shown, savedPanels()[space], enabled, Date.now());
  view.panels = step.state;
  if (step.apply !== undefined)
    for (const [name, args] of panelCommands(step.apply)) run(name, args);
  if (step.save !== undefined) savePanel(space, step.save);
  return toggles;
};

const choosePanel = (view, space, id) => {
  if (space !== undefined) {
    savePanel(space, id);
    view.panels = { space, pending: { want: id, until: Date.now() + SAVE_HOLD_MS } };
  }
  for (const [name, args] of panelCommands(id)) run(name, args);
};

const savedPanels = () => {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {
    // A damaged store counts as empty.
  }
  return {};
};

const savePanel = (space, id) => {
  const panels = savedPanels();
  if (panels[space] !== id)
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: id }));
};
