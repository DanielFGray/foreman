// The zoomed card's tab row and the tab it shows (`card-tabs.js` folds the data).
//
// `tabs` is the card's prop: `{ tab, task, error, project, history }`, where
// `task` is the focused task (null for an agent with no task), `error` is why
// the shown tab's latest read failed, `project` is `projectTabOf`'s fold and
// `history` is `historyOf`'s with each landing's age as `ago`; only the shown
// tab's data is set, and a tab whose data is not read yet is null. `on.tab(name, cx)` picks
// a tab; `parts.alertActions(alert, index)` is the floor's action row for a
// needs-you alert, so its clicks run the floor's actions.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { picker, tag } from "./parts.js";
import { CARD_TABS } from "./card-tabs.js";

export const cardTabsView = (t, tabs, on, parts) =>
  v_flex()
    .gap(6)
    .child(picker(t, "tab", CARD_TABS, tabs.tab, (tab, cx) => on.tab(tab, cx)))
    .when(tabs.error !== null, (el) => el.child(div().text_color(t.blocked).child(`Could not read: ${tabs.error}`)))
    .child(
      tabs.tab === "agent"
        ? agentTab(t, tabs.task)
        : tabs.tab === "project"
          ? projectTab(t, tabs.project, parts)
          : historyTab(t, tabs.history),
    );

const agentTab = (t, task) => {
  if (task === null) return muted(t, "This agent has no task.");
  return v_flex()
    .gap(4)
    .child(div().font_semibold().child(task.title))
    .child(muted(t, [task.step, task.model ?? "Model unknown"].filter(Boolean).join(" · ")))
    .child(heading("attempts"))
    .child(
      task.attempts === null
        ? muted(t, "Reading…")
        : task.attempts.length === 0
          ? muted(t, "No run yet.")
          : v_flex().gap(2).children(task.attempts.map((attempt) => attemptLine(t, attempt))),
    )
    .when(task.logs.length > 0, (el) => el.child(heading("log")).child(logLines(t, task.logs)));
};

// "opus build · walled · 2 rounds", then the wall's reason.
const attemptLine = (t, attempt) =>
  v_flex()
    .child(
      h_flex()
        .gap(6)
        .child(div().child(`${attempt.rung ?? "by hand"} ${attempt.work}`))
        .child(div().text_color(endingColour(t, attempt.ending)).child(attempt.ending))
        .when(attempt.rounds !== null, (el) =>
          el.child(muted(t, `${attempt.rounds} round${attempt.rounds === 1 ? "" : "s"}`)),
        ),
    )
    .when(attempt.wall !== null, (el) => el.child(muted(t, attempt.wall).truncate()));

const endingColour = (t, ending) =>
  ending === "landed" ? t.done : ending === "walled" || ending === "returned" ? t.blocked : t.muted;

const projectTab = (t, project, parts) =>
  v_flex()
    .gap(6)
    .child(heading(project.needsYou.length === 0 ? "nothing needs you" : `needs you (${project.needsYou.length})`))
    .children(
      project.needsYou.map((alert, index) =>
        v_flex()
          .gap(4)
          .p(6)
          .rounded(4)
          .border_l(2)
          .border_color(t.blocked)
          .child(div().child(alert.text))
          .when(alert.detail !== null, (el) => el.child(muted(t, alert.detail).text_size(10)))
          .when(alert.key !== null && alert.actions.length > 0, (el) =>
            el.child(parts.alertActions(alert, index)),
          ),
      ),
    )
    .child(heading("work queue"))
    .child(taskRows(t, project.entries, "Nothing granted."))
    .child(heading("next in the task list"))
    .child(taskRows(t, project.next, "No ready task."));

const taskRows = (t, rows, empty) =>
  rows === null
    ? muted(t, "Reading…")
    : rows.length === 0
      ? muted(t, empty)
      : v_flex()
          .gap(2)
          .children(
            rows.map((row) =>
              h_flex()
                .gap(6)
                .child(muted(t, row.key).flex_none())
                .when(row.epic, (el) => el.child(tag(t, "epic")))
                .child(div().min_w(0).truncate().child(row.title)),
            ),
          );

const historyTab = (t, history) => {
  if (history === null) return muted(t, "Reading…");
  return v_flex()
    .gap(4)
    .child(heading(`landings, last ${history.days} days`))
    .child(
      history.landings.length === 0
        ? muted(t, "Nothing landed.")
        : v_flex()
            .gap(2)
            .children(
              history.landings.map((landing) =>
                h_flex()
                  .gap(6)
                  .child(muted(t, `${landing.ago} ago`).flex_none())
                  .child(div().child(landing.rung))
                  .child(muted(t, landing.task)),
              ),
            ),
    )
    .child(heading("by rung"))
    .child(
      history.rungs.length === 0
        ? muted(t, "No author run.")
        : v_flex()
            .gap(2)
            .children(
              history.rungs.map((line) =>
                h_flex()
                  .gap(6)
                  .child(div().min_w(0).truncate().child(line.rung))
                  .child(
                    muted(
                      t,
                      [
                        `${line.runs} run${line.runs === 1 ? "" : "s"}`,
                        `${line.landed} landed`,
                        line.meanRounds === null ? null : `${Number(line.meanRounds.toFixed(1))} rounds on average`,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    ),
                  ),
              ),
            ),
    );
};

const heading = (text) => div().font_semibold().child(text);

const muted = (t, text) => div().text_color(t.muted).child(text);

const logLines = (t, lines) =>
  v_flex()
    .p(4)
    .rounded(3)
    .bg(t.canvas)
    .font_family("monospace")
    .text_size(10)
    .text_color(t.muted)
    .children(lines.map((line) => div().truncate().child(line)));
