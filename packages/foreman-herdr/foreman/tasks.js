// The Tasks view's Graph mode: the project's open and claimed tasks and
// epics, each in a column right of the items it waits for, and the modes the
// scopes set on each. foreman lays the graph out and names each gated step's
// mode (`foreman pipeline graph <project> --json`), so this file draws cards
// and sets and clears scope modes.
//
// A click picks a card, a shift-click adds it to the picked cards or takes it
// out, and `send through` sets each picked card's own mode to `on` for the
// steps the policy holds (`foreman policy set <step> on --scope <id>`).
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { chip } from "./parts.js";
import { clearingOf } from "./scopes.js";
import { refusalOf } from "./status.js";

// A graph card is wide enough for a few words a line. Its title wraps instead
// of being cut: the graph's columns grow to fit their cards.
const CARD_W = 220;
const GAP = 6;

export class Tasks {
  constructor(pane) {
    this.pane = pane;
    this.report = null;
    this.problem = null;
    this.loading = false;
    this.picked = new Set();
  }

  // Drops what was read for another project.
  clear() { this.report = null; this.problem = null; this.picked = new Set(); }

  load(cx) {
    const project = this.pane.project();
    if (this.loading || project === null) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      const result = await this.pane.foreman(["pipeline", "graph", project, "--json"]);
      this.loading = false;
      // The space moved to another project while this read ran: read for the one shown now.
      if (this.pane.project() !== project) { this.load(cx); return; }
      if (result.code !== 0) this.problem = refusalOf(result);
      else {
        try {
          this.report = JSON.parse(result.stdout);
          this.problem = null;
          const shown = new Set(this.report.items.map((item) => item.id));
          this.picked = new Set([...this.picked].filter((id) => shown.has(id)));
        } catch (error) { this.problem = String(error.message ?? error); }
      }
      cx.notify();
    });
  }

  // Runs each foreman command in turn, stopping at the first refusal, then reads the graph again.
  run(commands, cx) {
    this.pane.busy = true; this.pane.problem = null; cx.notify();
    cx.spawn(async (cx) => {
      for (const args of commands) {
        const result = await this.pane.foreman(args);
        if (result.code !== 0) { this.pane.problem = refusalOf(result); break; }
      }
      this.pane.busy = false;
      this.load(cx);
    });
  }

  sendThrough(ids, cx) {
    const steps = this.report?.heldSteps ?? [];
    if (steps.length === 0) { this.pane.problem = "every step this pipeline gates on is on, so setting a mode changes nothing"; cx.notify(); return; }
    this.run(ids.flatMap((id) => steps.map((step) => ["policy", "set", step, "on", "--scope", id])), cx);
  }

  clearScopes(scopes, cx) {
    this.run(scopes.map((scope) => ["policy", "clear", "--scope", scope]), cx);
  }

  // A click picks the card alone, or unpicks it when it was the one picked; a
  // shift-click adds it to the picked cards or takes it out.
  pick(id, add, cx) {
    const had = this.picked.has(id);
    if (add) {
      const picked = new Set(this.picked);
      if (had) picked.delete(id); else picked.add(id);
      this.picked = picked;
    } else this.picked = new Set(had && this.picked.size === 1 ? [] : [id]);
    cx.notify();
  }

  view(t) {
    const view = v_flex().id("tasks").flex_1().min_h(0).w_full().bg(t.canvas);
    if (this.problem !== null) return view.p(GAP).child(div().text_color(t.blocked).child(this.problem));
    if (this.report === null) return view.p(GAP).child(div().text_color(t.muted).child("reading the tasks…"));
    const columns = [];
    for (const item of this.report.items) (columns[item.column] ??= []).push(item);
    for (const column of columns) column?.sort((a, b) => a.row - b.row);
    const placed = new Map(this.pane.placements().map((one) => [one.key, one]));
    return view
      .child(this.bar(t))
      .child(div().id("task-graph").flex_1().overflow_scrollbar().p(GAP)
        .child(h_flex().items_start().gap(GAP)
          .children(columns.map((column, index) => v_flex().id(`column-${index}`).w(CARD_W).gap(GAP)
            .children((column ?? []).map((item) => this.card(item, placed.get(item.id), t)))))));
  }

  // What the policy holds, the picked cards, and what can be done with them.
  bar(t) {
    const { heldSteps, steps } = this.report;
    const picked = this.report.items.filter((item) => this.picked.has(item.id));
    const one = picked.length === 1 ? picked[0] : null;
    // The pick row keeps one height, picked or not, so a pick never moves the
    // cards under the pointer before the next click.
    const row = h_flex().h(22).flex_none().gap(6).items_center().overflow_hidden();
    const clearing = one === null ? null : clearingOf(one);
    return v_flex().px(GAP).py(4).gap(3).bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().text_color(t.muted).truncate().child(stepsLine(steps, heldSteps)))
      .child(picked.length === 0
        ? row.child(div().text_color(t.dim).truncate().child("click a card to pick it, shift-click to pick more"))
        : row
          .child(div().flex_none().child(one === null ? `${picked.length} picked` : one.id))
          .when(heldSteps.length > 0, (el) => el.child(chip(t, picked.length === 1 ? "send through" : `send ${picked.length} through`, "send-through", (cx) => this.sendThrough(picked.map((item) => item.id), cx)).flex_none()))
          .when(clearing !== null, (el) => el.child(chip(t, clearing.label, "clear-modes", (cx) => this.clearScopes(clearing.scopes, cx)).flex_none()))
          .child(chip(t, "clear", "clear-picked", (cx) => { this.picked = new Set(); cx.notify(); }).flex_none())
          .when(one !== null, (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(one.title))));
  }

  card(item, placement, t) {
    const picked = this.picked.has(item.id);
    const scoped = scopedOf(item);
    return v_flex().id(`card-${item.id}`).w(CARD_W).p(4).gap(1).rounded(4).border(picked ? 2 : 1)
      .border_color(picked ? t.accent : scoped !== null ? t.done : t.border)
      .bg(item.type === "epic" ? t.canvas : t.surface)
      .hover((s) => s.bg(t.hover))
      .on_click((event, cx) => this.pick(item.id, event.modifiers?.shift === true, cx))
      .child(h_flex().gap(4).text_size(10)
        .child(div().text_color(t.muted).child(item.type === "epic" ? `epic ${item.id}` : item.id))
        .child(div().flex_1())
        .when(scoped !== null, (el) => el.child(div().text_color(t.done)
          .child(scoped))))
      .child(div().text_size(11).whitespace_normal().child(item.title))
      .child(div().text_size(10).text_color(t.dim).truncate().child(standing(item, placement)));
  }
}

// Where a card's task stands: at a block on the board, waiting for its
// blockers, or neither yet.
const standing = (item, placement) => {
  if (item.waitsFor.length > 0) return `waits for ${item.waitsFor.join(", ")}`;
  if (placement !== undefined) return `at ${placement.node}, ${placement.state}`;
  return item.type === "epic" ? item.status : `${item.status}, not placed`;
};

// What the policy holds here, against what runs for every task anyway.
const stepsLine = (steps, heldSteps) => {
  if (steps.length === 0) return "this pipeline has no gate, so every task goes through";
  const on = steps.filter(({ mode }) => mode === "on").map(({ step }) => step);
  if (heldSteps.length === 0) return `${words(on)} run for every task, so setting a mode changes nothing`;
  const rest = on.length === 0 ? "no step runs without one" : `${words(on)} run for every task`;
  return `send a card through to set its own mode for ${words(heldSteps)}; ${rest}`;
};

const words = (list) => list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;

// The steps a task's or epic's own entry decides, in a few words: which steps
// and modes, and by which scope when it is not the card's own.
const scopedOf = (item) => {
  const scoped = (item.modes ?? []).filter((one) => one.scope !== null);
  if (scoped.length === 0) return null;
  const what = scoped.map((one) => `${one.step}:${one.mode}`).join(", ");
  const scopes = [...new Set(scoped.map((one) => one.scope))];
  return scopes.length === 1 && scopes[0] === item.id ? what : `${what} by ${scopes.join(", ")}`;
};
