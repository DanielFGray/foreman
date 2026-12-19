import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agentTooltip } from "./agent-strip.js";
import { statusColour } from "./parts.js";

// Collapsed density of `agentRailModel`: one source, two densities.
// Each group matches a section of the expanded rail, with helper icons
// nested after their parent.
export const agentStripView = (t, model, { focus, onOpen, onMenu, isLit }) => {
  const now = Date.now();
  return h_flex()
    .id("agent-strip")
    .w_full()
    .min_w(0)
    .flex_none()
    .overflow_x_scroll()
    .gap(16)
    .px(16)
    .py(6)
    .children(model.groups.map(({ id, label, members }) =>
      h_flex()
        .id(`strip-group-${id}`)
        .flex_none()
        .items_center()
        .gap(4)
        .child(div().text_size(11).text_color(t.muted).child(label))
        .children(members.flatMap(({ agent, helpers }) => [
          agentIcon(t, agent, { child: false, focus, onOpen, onMenu, isLit, now }),
          ...helpers.map((helper) => agentIcon(t, helper.agent, { child: true, focus, onOpen, onMenu, isLit, now })),
        ])),
    ));
};

export const agentIcon = (
  t,
  agent,
  { child = false, focus = null, onOpen, onMenu, isLit = null, idPrefix = "strip", now = Date.now() },
) => {
  const size = child ? 18 : 24;
  const glyph = child ? 10 : 14;
  const program = agent.program;
  const tip = agentTooltip(agent, now);
  return h_flex()
    .id(`${idPrefix}-${agent.terminal}`)
    .size(size)
    .rounded(size)
    .flex_none()
    .items_center()
    .justify_center()
    .border(1.5)
    .border_color(statusColour(t, agent.status))
    .when(agent.terminal === focus, (el) => el.bg(t.raised))
    .when(isLit !== null && !isLit(agent.taskKey, agent.terminal), (el) => el.opacity(0.3))
    .cursor_pointer()
    .hover((el) => el.bg(t.hover))
    .tooltip(tip)
    .on_click(() => onOpen(agent))
    .on_mouse_down("right", (_event, cx) => {
      cx.stop_propagation();
      onMenu(agent);
    })
    .child(program?.icon
      ? program.tint
        ? svg(program.icon).size(glyph).text_color(t.foreground)
        : image(program.icon).w(glyph).h(glyph)
      : div().text_size(glyph - 2).child((program?.name ?? agent.name).slice(0, 1)));
};
