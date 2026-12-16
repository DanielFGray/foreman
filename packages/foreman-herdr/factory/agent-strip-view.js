import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { ageText } from "./menu.js";
import { statusColour } from "./parts.js";

export const agentStripView = (t, groups, { focus, onOpen, onMenu, isLit }) =>
  h_flex()
    .id("agent-strip")
    .w_full()
    .min_w(0)
    .flex_none()
    .overflow_x_scroll()
    .gap(16)
    .px(16)
    .py(6)
    .children(groups.map(({ project, members }) =>
      h_flex()
        .flex_none()
        .items_center()
        .gap(4)
        .child(div().text_size(11).text_color(t.muted).child(project ?? "other"))
        .children(members.map((agent) => agentIcon(t, agent, focus, onOpen, onMenu, isLit))),
    ));

const agentIcon = (t, agent, focus, onOpen, onMenu, isLit) => {
  const size = agent.child ? 18 : 24;
  const glyph = agent.child ? 10 : 14;
  const program = agent.program;
  const state = agent.status === "blocked" ? "needs you" : agent.status;
  const age = ageText(agent.created, Date.now());
  const tip = [agent.name, agent.taskTitle, agent.model ?? "Model unknown", age && `Age: ${age}`, state]
    .filter(Boolean)
    .join("\n");
  return h_flex()
    .id(`strip-${agent.terminal}`)
    .size(size)
    .rounded(size)
    .flex_none()
    .items_center()
    .justify_center()
    .border(1.5)
    .border_color(statusColour(t, agent.status))
    .when(agent.terminal === focus, (el) => el.bg(t.raised))
    .when(!isLit(agent.taskKey, agent.terminal), (el) => el.opacity(0.3))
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
