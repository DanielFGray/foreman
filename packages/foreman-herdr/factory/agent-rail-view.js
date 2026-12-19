// Collapsible side rail (`part: "rail"`): one list of every agent across
// spaces and machines, built on the same `agentRailModel` as the collapsed
// top-bar strip (`agent-strip-view.js`). Mirrors herdr-dfg's agent list
// (program icon, space · tab, machine, status sections or space grouping,
// time in status from AgentInfo.since, pins, helper sub-agent trees, and
// setAgentOrder for alt-up/alt-down), and adds foreman's task, project and
// model on each worker row.
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  agents,
  checking,
  focused,
  hc,
  layoutOptions,
  openOverlay,
  panes,
  props,
  setAgentOrder,
  setShared,
  shared,
  terminals,
} from "herdr";
import {
  agentLocation,
  agentRailModel,
  agentWorkLabel,
  stripAgents,
  urgencyOf,
} from "./agent-strip.js";
import { ageText, chipMenu } from "./menu.js";
import { menuSize } from "./menu-view.js";
import { statusColour } from "./parts.js";
import { DEFAULT_URL, UiClient } from "./rpc.js";
import { focusAgent } from "./show.js";

const SORT_KEY = "agents.sort";
const COLLAPSED_KEY = "agent-rail.collapsed";
const IDLE_OPEN_KEY = "agent-rail.idle.open";
const HELPERS_FOLDED_KEY = "helpers.folded";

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

const openTerminalMenu = (agent) => {
  const items = chipMenu(agent, null);
  const { width, height } = menuSize(items);
  openOverlay({
    mod: "factory",
    kind: "popup",
    width,
    height,
    props: { part: "menu", title: agent.name, items },
  });
};

export const initRail = (view, cx) => {
  view.railFactory = null;
  view.railCollapsed = localStorage.getItem(COLLAPSED_KEY) === "true";
  view.railIdleOpen = localStorage.getItem(IDLE_OPEN_KEY) === "true";
  view.railFolded = new Set();
  view.railHovered = null;
  view.railPendingPins = new Map();
  view.railWritingPins = new Set();
  cx.timer.every(30_000, () => {
    if (agents().length > 0) cx.notify();
  });
  if (checking()) return;
  view.client = new UiClient(props()?.url ?? DEFAULT_URL);
  view.client.stream(
    "Factory",
    null,
    (factory) => {
      view.railFactory = factory;
      cx.notify();
    },
    () => {
      view.railFactory = null;
      cx.notify();
    },
  );
  cx.spawn((cx) => view.client.run(cx, () => cx.notify()));
};

const applyPendingPins = (view, list) =>
  list.map((agent) => {
    const request = view.railPendingPins.get(agent.address);
    if (!request?.visible) return agent;
    if (request.accepted && agent.pinned === request.pinned) {
      view.railPendingPins.delete(agent.address);
      return agent;
    }
    return { ...agent, pinned: request.pinned };
  });

const writePin = (view, address, pinned, cx) => {
  const request = { pinned, accepted: false, visible: true };
  view.railPendingPins.set(address, request);
  view.railHovered = null;
  cx.notify();
  cx.timer.after(4000, () => {
    if (view.railPendingPins.get(address) !== request) return;
    request.visible = false;
    if (request.accepted) view.railPendingPins.delete(address);
    cx.notify();
  });
  if (view.railWritingPins.has(address)) return;
  view.railWritingPins.add(address);
  cx.spawn(async () => {
    try {
      for (let next = view.railPendingPins.get(address); next; next = view.railPendingPins.get(address)) {
        let accepted = false;
        try {
          const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
          accepted = result.code === 0;
        } catch {
          // Leave pin unconfirmed if hc rejects or fails.
        }
        if (view.railPendingPins.get(address) !== next) continue;
        if (accepted && next.visible) next.accepted = true;
        else view.railPendingPins.delete(address);
        cx.notify();
        break;
      }
    } finally {
      view.railWritingPins.delete(address);
    }
  });
};

const togglePin = (view, agent, cx) => {
  const request = view.railPendingPins.get(agent.terminal);
  writePin(view, agent.terminal, !(request?.visible ? request.pinned : agent.pinned), cx);
};

export const agentRailView = (t, view) => {
  const boxes = view.railFactory?.boxes ?? [];
  const listed = applyPendingPins(view, agents());
  const entries = stripAgents(boxes, listed, terminals(), panes());
  const sort = agentSort();
  const model = agentRailModel(entries, { sort });
  setAgentOrder(model.order);
  const now = Date.now();
  const shown = focused()?.terminal ?? null;

  if (view.railCollapsed) return collapsedRail(t, view, model, now, shown);

  const byPriority = model.sort === "status";
  const choices = helperChoices();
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
        .children(
          model.groups.flatMap((group) =>
            renderGroup(t, view, group, { byPriority, choices, now, shown }),
          ),
        ),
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
        .on_click((_event, cx) => {
          view.railCollapsed = true;
          localStorage.setItem(COLLAPSED_KEY, "true");
          cx.notify();
        })
        .child(svg("mods/workspace-chrome/chevron-left.svg").size(13)),
    );

const collapsedRail = (t, view, model, now, shown) =>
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
        .on_click((_event, cx) => {
          view.railCollapsed = false;
          localStorage.setItem(COLLAPSED_KEY, "false");
          cx.notify();
        })
        .child(svg("mods/workspace-chrome/chevron-right.svg").size(13)),
    )
    .child(
      v_flex()
        .flex_1()
        .min_h(0)
        .w_full()
        .items_center()
        .overflow_y_scroll()
        .gap(3)
        .children(
          model.ordered.map(({ agent }, index) => {
            const location = agentLocation(agent);
            const age = ageText(agent.since, now);
            const tip = [
              agent.name,
              location,
              agent.machine,
              agent.project,
              agent.taskTitle,
              agent.model ?? "Model unknown",
              age && `In status: ${age}`,
              agent.status === "blocked" ? "needs you" : agent.status,
            ]
              .filter(Boolean)
              .join("\n");
            return h_flex()
              .id(`rail-icon-${agent.terminal}`)
              .size(26)
              .rounded(26)
              .flex_none()
              .items_center()
              .justify_center()
              .border(1.5)
              .border_color(statusColour(t, agent.status))
              .when(agent.terminal === shown, (el) => el.bg(t.selected))
              .cursor_pointer()
              .hover((el) => el.bg(t.hover))
              .tooltip(tip)
              .on_click(() => focusAgent(agent))
              .on_mouse_down("right", (_event, cx) => {
                cx.stop_propagation();
                openTerminalMenu(agent);
              })
              .child(
                appIcon(agent.program, 14, t)
                  ?? div().text_size(10).text_color(t.muted).child(String(index + 1)),
              );
          }),
        ),
    );

const renderGroup = (t, view, { id, label, members, state }, { byPriority, choices, now, shown }) => {
  const idle = state === "idle";
  const open = idle ? view.railIdleOpen : !view.railFolded.has(id);
  const top = members.reduce(
    (best, { agent }) => (urgencyOf(agent.status) > urgencyOf(best) ? agent.status : best),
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
    .child(div().font_medium().truncate().child(label))
    .when(byPriority || !open, (el) => el.child(div().text_color(t.muted).child(String(members.length))))
    .child(div().flex_1())
    .when(!open && !byPriority && top && top !== "idle", (el) => el.child(statusMark(t, top, true)))
    .when(!open || idle, (el) =>
      el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.muted)),
    );

  if (!open) return [header];
  return [
    header,
    ...members.flatMap(({ agent, helpers }) => {
      const forced = helpers.some((kid) => kid.status === "blocked");
      const folded = (choices[agent.terminal] ?? layoutOptions().helpers === "folded") && !forced;
      return [
        agentRow(t, view, agent, helpers, { now, shown, byPriority, folded, forced }),
        ...(folded ? [] : helpers.map((kid) => helperRow(t, agent.terminal, kid, shown, byPriority))),
      ];
    }),
  ];
};

const agentRow = (t, view, agent, helpers, { now, shown, byPriority, folded, forced }) => {
  const toggleHelpers = (_event, cx) => {
    cx.stop_propagation();
    saveHelperChoices({ ...helperChoices(), [agent.terminal]: !folded });
    cx.notify();
  };
  const duration = ageText(agent.since, now);
  const location = agentLocation(agent);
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
  const tip = [
    agent.name,
    location,
    agent.machine,
    agent.project,
    agent.taskTitle,
    agent.model ?? "Model unknown",
    duration && `In status: ${duration}`,
    agent.status === "blocked" ? "needs you" : agent.status,
  ]
    .filter(Boolean)
    .join("\n");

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
    .on_click(() => focusAgent(agent))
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
                togglePin(view, agent, cx);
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

const helperRow = (t, parent, { agent: kid, status, lines }, shown, byPriority) => {
  const pic = appIcon(kid.program, 13, t);
  return h_flex()
    .id(`rail-helper-${parent}-${kid.terminal}`)
    .h(24)
    .pl(24)
    .pr(6)
    .rounded(6)
    .flex_none()
    .items_center()
    .when(kid.terminal === shown, (el) => el.bg(t.selected ?? t.raised))
    .hover((el) => el.bg(t.hover))
    .cursor_pointer()
    .on_click(() => focusAgent(kid))
    .on_mouse_down("right", (_event, cx) => {
      cx.stop_propagation();
      openTerminalMenu(kid);
    })
    .children(
      lines.map((line) =>
        div()
          .self_start()
          .mt(-3)
          .w(9)
          .h(16)
          .mr(4)
          .flex_none()
          .when(Boolean(line), (el) => el.border_l(1.5).border_color(t.border))
          .when(line === "└" || line === "├", (el) => el.border_b(1.5).rounded_bl(6)),
      ),
    )
    .when(Boolean(pic), (el) => el.child(div().mr(6).child(pic)))
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_size(11.5)
        .text_color(kid.terminal === shown ? t.foreground : t.muted)
        .child(kid.name || kid.program?.name || kid.terminal),
    )
    .child(statusMark(t, status, byPriority));
};
