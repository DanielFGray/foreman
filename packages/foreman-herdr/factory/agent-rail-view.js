// Collapsible side rail (`part: "rail"`) built on `agentRailModel`.
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  agents,
  checking,
  focused,
  layout,
  layoutOptions,
  panes,
  props,
  run,
  setAgentOrder,
  setShared,
  shared,
  spaces,
  terminals,
} from "herdr";
import {
  agentRailModel,
  attentionOf,
  agentTooltip,
  agentWorkLabel,
  stripAgents,
  urgencyOf,
} from "./agent-strip.js";
import { agentIcon } from "./agent-strip-view.js";
import { ageText } from "./menu.js";
import { DEFAULT_URL, UiClient } from "./rpc.js";
import { focusAgent, openSpaceMenu, openTerminalMenu, showTaskAgent } from "./show.js";
import { button, card } from "./parts.js";
import { findingText } from "./findings.js";
import { panelOf } from "./power.js";
import { powerPanel } from "./power-panel.js";

const SORT_KEY = "agents.sort";
const COLLAPSED_KEY = "agent-rail.collapsed";
const WIDTH_KEY = "agent-rail.width";
const IDLE_OPEN_KEY = "agent-rail.idle.open";
const HELPERS_FOLDED_KEY = "helpers.folded";

const RAIL_BLOCK_ID = "agent-rail";
const RAIL_EXPANDED_WIDTH = 260;
const RAIL_COLLAPSED_WIDTH = 44;
const RAIL_EXPANDED_MIN = 120;

const findNode = (node, id) => {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
};

const isRailCollapsed = (view) => {
  const node = findNode(layout(), RAIL_BLOCK_ID);
  if (node && typeof node.size?.px === "number") return node.size.px < RAIL_EXPANDED_MIN;
  return view.railCollapsed;
};

const collapseRail = (view, cx) => {
  const node = findNode(layout(), RAIL_BLOCK_ID);
  if (node && typeof node.size?.px === "number" && node.size.px >= RAIL_EXPANDED_MIN) {
    localStorage.setItem(WIDTH_KEY, String(node.size.px));
  }
  if (node) run("layout.resize", { id: RAIL_BLOCK_ID, px: RAIL_COLLAPSED_WIDTH });
  view.railCollapsed = true;
  localStorage.setItem(COLLAPSED_KEY, "true");
  cx.notify();
};

const expandRail = (view, cx) => {
  const saved = Number(localStorage.getItem(WIDTH_KEY));
  const width = saved >= RAIL_EXPANDED_MIN ? saved : RAIL_EXPANDED_WIDTH;
  if (findNode(layout(), RAIL_BLOCK_ID)) run("layout.resize", { id: RAIL_BLOCK_ID, px: width });
  view.railCollapsed = false;
  localStorage.setItem(COLLAPSED_KEY, "false");
  cx.notify();
};

export const agentSort = () => (shared(SORT_KEY) === "grouped" ? "space" : "status");

const readJsonObject = (key) => {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

const helperChoices = () => readJsonObject(HELPERS_FOLDED_KEY);
const saveHelperChoices = (choices) => localStorage.setItem(HELPERS_FOLDED_KEY, JSON.stringify(choices));

const appIcon = (program, size, t) => {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
};

const statusMark = (t, status, compact = false) => {
  if (status === "blocked") {
    return h_flex()
      .h(18)
      .px(compact ? 4 : 6)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .bg(`${t.blocked}26`)
      .text_color(t.blocked)
      .text_size(10.5)
      .font_semibold()
      .child(compact ? "!" : "Needs you");
  }
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") {
    return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  }
  const dot = div().size(7).rounded(7);
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.muted));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
};

export const initRail = (view, cx) => {
  view.factory = null;
  view.asks = new Map();
  view.asking = false;
  view.checking = false;
  view.armed = null;
  view.flash = null;
  view.powerLevel = 0;
  view.powerOpen = false;
  view.needsOpen = new Set();
  view.railCollapsed = localStorage.getItem(COLLAPSED_KEY) === "true";
  view.railIdleOpen = localStorage.getItem(IDLE_OPEN_KEY) === "true";
  view.railFolded = new Set();
  view.railHovered = null;
  if (checking()) return;
  view.redraw = () => cx.notify();
  view.later = (fn) => cx.spawn(async (cx) => fn(cx));
  cx.timer.every(3000, () => view.pollAsks());
  cx.timer.every(30_000, () => {
    if (agents().length > 0) cx.notify();
  });
  view.client = new UiClient(props()?.url ?? DEFAULT_URL);
  view.client.stream(
    "Factory",
    null,
    (factory) => {
      view.factory = factory;
      cx.notify();
    },
    () => {
      view.factory = null;
      cx.notify();
    },
  );
  cx.spawn((cx) => view.client.run(cx, () => cx.notify()));
};

export const agentRailView = (t, view) => {
  const boxes = view.factory?.boxes ?? [];
  const entries = stripAgents(boxes, agents(), terminals(), panes());
  const sort = agentSort();
  const { tied, other } = attentionOf(boxes, view.factory?.alerts ?? [], entries);
  const model = agentRailModel(entries, { sort, tied });
  setAgentOrder(model.order);
  const now = Date.now();
  const shown = focused()?.terminal ?? null;

  if (isRailCollapsed(view)) return collapsedRail(t, view, model, now, shown, other.length);

  const byPriority = model.sort === "status";
  const choices = helperChoices();
  const hasNeedsGroup = model.groups.some((group) => group.state === "blocked");
  return v_flex()
    .id("agent-rail")
    .size_full()
    .min_w(0)
    .min_h(0)
    .bg(t.surface)
    .border_r(1)
    .border_color(t.border)
    .text_color(t.foreground)
    .text_size(12)
    .child(railHeader(t, view, model, byPriority))
    .child(
      v_flex()
        .id("agent-rail-list")
        .flex_1()
        .min_h(0)
        .overflow_y_scroll()
        .px(6)
        .pb(8)
        .gap(2)
        .children(attentionRows(t, view, hasNeedsGroup ? [] : other))
        .children(
          model.groups.flatMap((group) =>
            renderGroup(t, view, group, { byPriority, choices, now, shown, tied, other }),
          ),
        )
        .children(findingRows(t, view)),
    );
};

const railHeader = (t, view, model, byPriority) =>
  h_flex()
    .id("agent-rail-header")
    .h(32)
    .px(8)
    .gap(6)
    .flex_none()
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .text_size(11.5)
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(6)
        .items_center()
        .child(div().font_semibold().text_color(t.muted).child("Agents"))
        .when(model.count > 0, (el) => el.child(div().text_color(t.muted).child(String(model.count))))
        .when(!byPriority && model.needsCount > 0, (el) =>
          el.child(
            div()
              .text_color(t.blocked)
              .child(`${model.needsCount} ${model.needsCount === 1 ? "needs" : "need"} you`),
          ),
        ),
    )
    .child(
      div()
        .id("agent-rail-sort")
        .px(5)
        .py(2)
        .rounded(4)
        .text_size(11)
        .text_color(t.muted)
        .cursor_pointer()
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .tooltip(byPriority ? "Group by space" : "Group by status")
        .on_click((_event, cx) => {
          setShared(SORT_KEY, byPriority ? "grouped" : "status");
          cx.notify();
        })
        .child(byPriority ? "Status" : "Space"),
    )
    .child(
      h_flex()
        .id("agent-rail-collapse")
        .size(22)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(4)
        .text_color(t.muted)
        .cursor_pointer()
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .tooltip("Collapse agents")
        .on_click((_event, cx) => collapseRail(view, cx))
        .child(svg("mods/workspace-chrome/chevron-left.svg").size(13)),
    );

const collapsedRail = (t, view, model, now, shown, otherCount) =>
  v_flex()
    .id("agent-rail-collapsed")
    .size_full()
    .min_h(0)
    .items_center()
    .bg(t.surface)
    .border_r(1)
    .border_color(t.border)
    .py(6)
    .gap(4)
    .child(
      h_flex()
        .id("agent-rail-expand")
        .size(26)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_color(t.muted)
        .cursor_pointer()
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .tooltip("Expand agents")
        .on_click((_event, cx) => expandRail(view, cx))
        .child(svg("mods/workspace-chrome/chevron-right.svg").size(13)),
    )
    .when(otherCount > 0, (el) => el.child(
      button(t, "rail-other-needs", `!${otherCount}`, (cx) => expandRail(view, cx)),
    ))
    .child(
      v_flex()
        .flex_1()
        .min_h(0)
        .w_full()
        .items_center()
        .overflow_y_scroll()
        .gap(3)
        .children(
          model.ordered.flatMap(({ agent, helpers }) => [
            agentIcon(t, agent, {
              child: false,
              idPrefix: "rail-icon",
              focus: shown,
              onOpen: focusAgent,
              onMenu: (entry) => openTerminalMenu(entry),
              now,
            }),
            ...helpers.map((helper) =>
              agentIcon(t, helper.agent, {
                child: true,
                idPrefix: "rail-icon",
                focus: shown,
                onOpen: focusAgent,
                onMenu: (entry) => openTerminalMenu(entry),
                now,
              }),
            ),
          ]),
        ),
    );

const renderGroup = (t, view, { id, label, members, state, space }, { byPriority, choices, now, shown, tied, other }) => {
  const idle = state === "idle";
  const extra = state === "blocked" ? other : [];
  const open = idle ? view.railIdleOpen : !view.railFolded.has(id);
  const top = members.reduce(
    (best, { state }) => (urgencyOf(state) > urgencyOf(best) ? state : best),
    null,
  );
  const header = h_flex()
    .id(`rail-section-${id}`)
    .mt(4)
    .h(24)
    .px(6)
    .gap(6)
    .flex_none()
    .items_center()
    .text_size(11)
    .text_color(idle ? t.muted : (t[state] ?? t.muted))
    .rounded(6)
    .cursor_pointer()
    .hover((el) => el.bg(t.hover))
    .on_click((_event, cx) => {
      if (idle) {
        view.railIdleOpen = !open;
        localStorage.setItem(IDLE_OPEN_KEY, String(view.railIdleOpen));
      } else if (open) {
        view.railFolded.add(id);
      } else {
        view.railFolded.delete(id);
      }
      cx.notify();
    })
    .when(Boolean(space), (el) =>
      el.on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        const target = spaces().find((one) => one.id === space);
        if (target) openSpaceMenu({ title: target.name, ids: [target.id], omitSelect: Boolean(target.active) });
      }),
    )
    .child(div().font_medium().truncate().child(label))
    .when(byPriority || !open, (el) => el.child(div().text_color(t.muted).child(String(members.length + extra.length))))
    .child(div().flex_1())
    .when(!open && !byPriority && top && top !== "idle", (el) => el.child(statusMark(t, top, true)))
    .when(!open || idle, (el) =>
      el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.muted)),
    );

  if (!open) return [header];
  return [
    header,
    ...extra.map((item) => alertRow(t, view, item)),
    ...members.flatMap(({ agent, helpers }) => {
      const forced = helpers.some((kid) => kid.status === "blocked" || tied.has(kid.agent.terminal));
      const folded = (choices[agent.terminal] ?? layoutOptions().helpers === "folded") && !forced;
      return [
        withNeeds(t, view, agent, agentRow(t, view, agent, helpers, { now, shown, byPriority, folded, forced, needs: tied.has(agent.terminal) }), tied.get(agent.terminal) ?? []),
        ...(folded ? [] : helpers.map((kid) => withNeeds(t, view, kid.agent, helperRow(t, view, agent.terminal, kid, { now, shown, byPriority, needs: tied.has(kid.agent.terminal) }), tied.get(kid.agent.terminal) ?? []))),
      ];
    }),
  ];
};

const agentRow = (t, view, agent, helpers, { now, shown, byPriority, folded, forced, needs }) => {
  const toggleHelpers = (_event, cx) => {
    cx.stop_propagation();
    saveHelperChoices({ ...helperChoices(), [agent.terminal]: !folded });
    cx.notify();
  };
  const duration = ageText(agent.since, now);
  const work = agentWorkLabel(agent);
  const meta = [work, agent.model].filter(Boolean).join(" · ") || null;
  const full = byPriority || agent.pinned;
  const primary = full ? (agent.spaceName || agent.name) : (agent.tabName || agent.name);
  const secondary = full ? agent.tabName : null;
  const helperStatus = helpers.reduce(
    (top, kid) => (urgencyOf(kid.status) > urgencyOf(top) ? kid.status : top),
    null,
  );
  const pic = appIcon(agent.program, 15, t);
  const hovered = view.railHovered === agent.terminal;
  const tip = agentTooltip(agent, now);

  return v_flex()
    .id(`rail-agent-${agent.terminal}`)
    .px(6)
    .py(4)
    .gap(2)
    .rounded(6)
    .flex_none()
    .when(agent.terminal === shown || agent.focused, (el) => el.bg(t.selected ?? t.raised))
    .hover((el) => el.bg(t.hover))
    .cursor_pointer()
    .tooltip(tip)
    .on_hover((over, cx) => {
      if (over) view.railHovered = agent.terminal;
      else if (view.railHovered === agent.terminal) view.railHovered = null;
      cx.notify();
    })
    .on_click((_event, cx) => clickAgent(view, agent, needs, cx))
    .on_mouse_down("right", (_event, cx) => {
      cx.stop_propagation();
      openTerminalMenu(agent);
    })
    .child(
      h_flex()
        .w_full()
        .min_w(0)
        .items_center()
        .gap(6)
        .when(Boolean(pic), (el) =>
          el.child(
            div()
              .id(`rail-icon-toggle-${agent.terminal}`)
              .flex_none()
              .child(pic)
              .when(helpers.length > 0 && !forced, (icon) => icon.on_click(toggleHelpers)),
          ),
        )
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .items_center()
            .gap(4)
            .child(
              div()
                .min_w(0)
                .truncate()
                .text_color(agent.status === "idle" && !agent.focused ? t.muted : t.foreground)
                .child(primary),
            )
            .when(Boolean(secondary), (el) =>
              el.child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`· ${secondary}`)),
            ),
        )
        .when(Boolean(agent.machine), (el) =>
          el.child(div().flex_none().text_size(10).text_color(t.muted).child(agent.machine)),
        )
        .when(helpers.length > 0, (el) =>
          el.child(
            h_flex()
              .id(`rail-helpers-${agent.terminal}`)
              .gap(2)
              .flex_none()
              .items_center()
              .text_size(11)
              .text_color(folded ? (t[helperStatus] ?? t.muted) : t.muted)
              .when(!forced, (btn) =>
                btn
                  .h(18)
                  .px(3)
                  .rounded(4)
                  .cursor_pointer()
                  .hover((el) => el.bg(t.hover).text_color(t.foreground))
                  .on_click(toggleHelpers)
                  .tooltip(folded ? "Show helpers" : "Hide helpers"),
              )
              .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
              .when(folded, (btn) => btn.child(String(helpers.length))),
          ),
        )
        .when(hovered, (el) =>
          el.child(
            div()
              .id(`rail-pin-${agent.terminal}`)
              .p(2)
              .rounded(4)
              .flex_none()
              .text_color(t.muted)
              .cursor_pointer()
              .hover((el) => el.bg(t.hover).text_color(t.foreground))
              .tooltip(agent.pinned ? "Unpin" : "Pin to the top")
              .on_click((_event, cx) => {
                cx.stop_propagation();
                view.railHovered = null;
                run("terminal.pin", { terminal: agent.terminal, pinned: !agent.pinned });
                cx.notify();
              })
              .child(svg(`mods/workspace-chrome/${agent.pinned ? "pin-off" : "pin"}.svg`).size(12)),
          ),
        )
        .when(!hovered && Boolean(duration), (el) =>
          el.child(div().flex_none().text_size(11).text_color(t.muted).child(duration)),
        )
        .child(statusMark(t, agent.status, byPriority && !agent.pinned)),
    )
    .when(Boolean(meta), (el) =>
      el.child(
        div()
          .pl(pic ? 21 : 0)
          .min_w(0)
          .truncate()
          .text_size(10.5)
          .text_color(t.muted)
          .child(meta),
      ),
    );
};

const helperRow = (t, view, parent, { agent: kid, status, lines }, { now, shown, byPriority, needs }) => {
  const pic = appIcon(kid.program, 13, t);
  const duration = ageText(kid.since, now);
  const work = agentWorkLabel(kid);
  const meta = [work, kid.model].filter(Boolean).join(" · ") || null;
  const tip = agentTooltip(kid, now);
  const indent = lines.length * 13 + (pic ? 19 : 0);
  return v_flex()
    .id(`rail-helper-${parent}-${kid.terminal}`)
    .pl(24)
    .pr(6)
    .py(3)
    .gap(2)
    .rounded(6)
    .flex_none()
    .when(kid.terminal === shown || kid.focused, (el) => el.bg(t.selected ?? t.raised))
    .hover((el) => el.bg(t.hover))
    .cursor_pointer()
    .tooltip(tip)
    .on_click((_event, cx) => clickAgent(view, kid, needs, cx))
    .on_mouse_down("right", (_event, cx) => {
      cx.stop_propagation();
      openTerminalMenu(kid);
    })
    .child(
      h_flex()
        .w_full()
        .min_w(0)
        .h(18)
        .items_center()
        .gap(4)
        .children(
          lines.map((line) =>
            div()
              .self_start()
              .mt(-3)
              .w(9)
              .h(16)
              .flex_none()
              .when(Boolean(line), (el) => el.border_l(1.5).border_color(t.border))
              .when(line === "└" || line === "├", (el) => el.border_b(1.5).rounded_bl(6)),
          ),
        )
        .when(Boolean(pic), (el) => el.child(div().mr(2).child(pic)))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .text_color(kid.terminal === shown || kid.focused ? t.foreground : t.muted)
            .child(kid.name || kid.program?.name || kid.terminal),
        )
        .when(Boolean(kid.machine), (el) =>
          el.child(div().flex_none().text_size(10).text_color(t.muted).child(kid.machine)),
        )
        .when(Boolean(duration), (el) =>
          el.child(div().flex_none().text_size(11).text_color(t.muted).child(duration)),
        )
        .child(statusMark(t, status, byPriority)),
    )
    .when(Boolean(meta), (el) =>
      el.child(
        div()
          .pl(indent)
          .min_w(0)
          .truncate()
          .text_size(10.5)
          .text_color(t.muted)
          .child(meta),
      ),
    );
};


// Attention details sit directly below the agent's normal navigation row.
const clickAgent = (view, agent, needs, cx) => {
  if (!needs && agent.status !== "blocked") return focusAgent(agent);
  toggleNeed(view, `rail-need-${agent.terminal}`, cx);
};

const toggleNeed = (view, id, cx) => {
  if (view.needsOpen.has(id)) view.needsOpen.delete(id);
  else view.needsOpen.add(id);
  cx.notify();
};

const withNeeds = (t, view, agent, row, alerts) => {
  if (agent.status !== "blocked" && alerts.length === 0) return row;
  const id = `rail-need-${agent.terminal}`;
  const ask = view.askOf(agent.terminal);
  const title = agent.reportedTitle ?? agent.title;
  const identity = [agent.program?.name, title].filter(Boolean).join(": ");
  return v_flex().gap(2).flex_none()
    .child(row)
    .child(expandable(t, view, id, ask?.ask.question ?? alerts[0]?.alert.text ?? `Waiting: ${identity}`,
      () => focusAgent(agent),
      () => v_flex().gap(4)
        .child(card(t, `${id}-details`).p(6).flex().flex_col().gap(3)
          .child(div().child(identity))
          .when(Boolean(agent.spaceName), (el) => el.child(div().text_color(t.muted).child(agent.spaceName)))
          .child(button(t, `${id}-open`, "Open terminal", () => focusAgent(agent))))
        .children(view.askCard(t, agent.terminal, agent.title))
        .children(alerts.map((item) => alertCard(t, view, item)))));
};

const expandable = (t, view, id, summary, openTerminal, details) => {
  const expanded = view.needsOpen.has(id);
  return v_flex().gap(3).flex_none()
    .child(h_flex().gap(4).items_center()
      .child(div().id(id).flex_1().min_w(0).truncate().cursor_pointer()
        .text_color(t.blocked).hover((el) => el.bg(t.hover))
        .on_click((_event, cx) => {
          toggleNeed(view, id, cx);
        })
        .child(`${expanded ? "▾" : "▸"} ${summary}`))
      .when(openTerminal !== null, (el) =>
        el.child(button(t, `${id}-terminal`, "Open", openTerminal))))
    .when(expanded, (el) => el.child(details()));
};

const alertCard = (t, view, { alert, id }) =>
  card(t, id).flex().flex_col().gap(4).p(6)
    .child(div().child(alert.text))
    .when(alert.detail !== null, (el) => el.child(div().text_color(t.muted).child(alert.detail)))
    .when(alert.key !== null && alert.actions.length > 0, (el) =>
      el.child(view.actions(t, id, alert.key, alert.actions, alert.protectedHold)));

const alertRow = (t, view, item) =>
  expandable(t, view, item.id + "-row", item.alert.text,
    item.token?.terminal != null ? () => showTaskAgent(item.token) : null,
    () => alertCard(t, view, item));

const attentionRows = (t, view, other) => {
  return [
    ...(view.flash === null ? [] : [div().text_color(view.flash.failed ? t.blocked : t.done).child(view.flash.text)]),
    ...(other.length === 0 ? [] : [
      div().font_medium().text_color(t.blocked).child("Needs you"),
      ...other.map((item) => alertRow(t, view, item)),
    ]),
  ];
};

const findingRows = (t, view) => {
  const findings = shared("factory.findings") ?? [];
  const power = view.factory?.power ?? null;
  return [
    ...findings.map((finding, index) => card(t, `rail-finding-${index}`).p(6).text_size(11)
      .child(findingText(finding))
      .when(finding.kind === "hog" || finding.kind === "leftover", (el) =>
        el.cursor_pointer().on_click((_event, cx) => { view.powerOpen = true; cx.notify(); }))
      .when(finding.block !== undefined, (el) =>
        el.cursor_pointer().on_click(() => view.editProject(finding.project)))),
    ...(power === null ? [] : [
      button(t, "rail-power", view.powerOpen ? "Hide power" : "Power", (cx) => {
        view.powerOpen = !view.powerOpen;
        cx.notify();
      }),
      ...(view.powerOpen ? [powerPanel(t, panelOf(power, Date.now()), power,
        { level: view.powerLevel, armed: view.armed, width: Math.max(80, (findNode(layout(), RAIL_BLOCK_ID)?.size?.px ?? RAIL_EXPANDED_WIDTH) - 20) }, {
          level: (index, cx) => { view.powerLevel = index; cx.notify(); },
          end: (leftover, cx) => view.endLeftover(leftover, cx),
        })] : []),
    ]),
  ];
};
