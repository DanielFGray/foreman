// The editing desk: every line's pipeline as foreman shows it, the requests
// that change each one's draft, and the one block the operator has selected.
//
// The floor's desk is read-only: it holds each line's reading for the cards and
// the drawings, and a click on a block asks the floor to open that project's
// editor window. A window's desk (`pipeline-window.js`) is editable: a click on
// a block selects it and makes its line the focused one; the focused line shows
// the "+" on its wires and what the editor asks for next, and the window's
// inspector shows the selected block's settings.
//
// Each line reads its pipeline from a `Pipeline` stream, which foreman sends
// again whenever the pipelines, drafts or prompts files change. A composite
// definition opened from a line has no stream: its reading is the answer to
// each request, and `CompositeShow` after a save or discard.
//
// The desk is also the `pane` the editor (`editor.js`) talks to: `change`,
// `selection`, `selectedNode`, `definition`, `shown`, `view`, `zoom`,
// `openDefinition`, and the instructions and prompt reads.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { Editor } from "./editor.js";
import { Requests } from "./requests.js";
import { card, chip } from "./parts.js";
import { definitionRefusal } from "./definition.js";
import { entrySummary } from "./editor-exits.js";
import { reasonOf } from "./rpc.js";
import { agentAt } from "./floor.js";
import { Drag } from "./drag.js";
import { droppedAt, moveOf } from "./block-drag.js";

const FLOW = "across";

export class Desk {
  // `floor` gives the client, the zoom, `redraw()`, `later(fn)` (which runs
  // `fn(cx)` with a context that outlives event handlers, for work a stream
  // starts), `flash`, `showAgent(token)` and `drawn(point)`. A read-only desk
  // calls the floor's `editProject(project)` on a block's click.
  constructor(floor, { editable = false } = {}) {
    this.floor = floor;
    this.editable = editable;
    // By project: the line's pipeline requests, its stream, a stream failure,
    // and the composite definition open on it, if any.
    this.lines = new Map();
    this.focus = null;
    this.selected = null;
    // Blocks picked for MakeComposite (shift-click), on the focused line.
    this.selection = new Set();
    // The selected node when the editor last loaded or followed it.
    this.followed = undefined;
    this.editor = new Editor(this);
    // The one drag: a press on a block, which moves it on release (`block-drag.js`).
    this.drag = new Drag();
    // Set by a drop, so the click that ends the same press does not select the block.
    this.dropped = false;
    // The last drop's change by project, drawn until its edit is answered.
    this.placing = new Map();
  }

  // Keeps one Pipeline stream open for each project on the floor.
  follow(projects) {
    const wanted = new Set(projects);
    for (const [project, line] of this.lines) {
      if (wanted.has(project)) continue;
      this.floor.client.stop(line.stream);
      this.lines.delete(project);
      if (this.focus === project) this.unfocus();
    }
    for (const project of wanted) {
      if (this.lines.has(project)) continue;
      const line = { project, failed: null, definition: null, stream: null };
      line.requests = this.requestsFor(
        project,
        (request) =>
          request._tag === "Edit"
            ? this.call("PipelineEdit", { project, change: request.change, flow: FLOW })
            : this.call(request._tag === "Save" ? "PipelineSave" : "PipelineDiscard", { project }),
        () => this.call("PipelineShow", { project, flow: FLOW }),
      );
      line.stream = this.floor.client.stream(
        "Pipeline",
        { project, flow: FLOW },
        (shown) => {
          line.failed = null;
          line.requests.observe(shown);
        },
        (reason) => {
          line.failed = reason;
          this.floor.redraw();
        },
      );
      this.lines.set(project, line);
    }
  }

  // What a line draws: its open definition, else its draft, else the pipeline
  // it runs. Undefined before the first reading; `{ failed }` when it failed.
  drawingOf(project) {
    const line = this.lines.get(project);
    if (line === undefined) return undefined;
    if (line.failed !== null) return { failed: line.failed };
    const shown = this.shownOf(line);
    if (shown === null) return undefined;
    return (line.definition === null ? (shown.draft ?? shown) : shown).drawing;
  }

  // ---- the pane the editor talks to ----

  get shown() {
    const line = this.lines.get(this.focus);
    return line === undefined ? null : this.shownOf(line);
  }

  get definition() {
    return this.lines.get(this.focus)?.definition?.name ?? null;
  }

  get zoom() {
    return this.floor.zoom;
  }

  view() {
    const shown = this.shown;
    return this.definition !== null ? shown : (shown.draft ?? shown);
  }

  selectedNode() {
    if (this.selected === null || this.shown === null) return undefined;
    return this.view().pipeline.nodes.find((node) => node.id === this.selected);
  }

  // Sends one change to the focused line's draft, or its open definition's.
  change(change, _cx) {
    const line = this.lines.get(this.focus);
    if (line === undefined) return;
    (line.definition?.requests ?? line.requests).enqueue({ _tag: "Edit", change });
  }

  openDefinition(name, cx) {
    const line = this.lines.get(this.focus);
    if (line === undefined) return;
    const refusal = definitionRefusal(name, line.requests.base?.choices);
    if (refusal !== null) {
      line.requests.message = refusal;
      cx.notify();
      return;
    }
    const show = () => this.call("CompositeShow", { name, flow: FLOW });
    const requests = this.requestsFor(
      line.project,
      (request) =>
        request._tag === "Edit"
          ? this.call("CompositeEdit", { name, change: request.change, flow: FLOW })
          : this.call(request._tag === "Save" ? "CompositeSave" : "CompositeDiscard", { name }),
      show,
    );
    line.definition = { name, requests };
    this.select(line.project, null, cx);
    cx.spawn(async () => {
      const outcome = await show();
      if (line.definition?.requests !== requests) return;
      if (outcome.ok) requests.observe(outcome.value);
      else {
        requests.message = outcome.reason;
        this.floor.redraw();
      }
    });
  }

  closeDefinition(project, cx) {
    const line = this.lines.get(project);
    if (line === undefined) return;
    line.definition = null;
    if (this.focus === project) this.select(project, null, cx);
    cx.notify();
  }

  // The text of the instructions file `name`, or null when it has none yet.
  async readInstructions(name) {
    const outcome = await this.call("PipelineInstructions", { name });
    return outcome.ok && outcome.value._tag === "Read" ? outcome.value.text : null;
  }

  writeInstructions(name, text, cx, after) {
    cx.spawn(async (cx) => {
      const outcome = await this.call("PipelineInstructions", { name, text });
      if (!outcome.ok) this.floor.flash = { text: outcome.reason, failed: true };
      after(outcome.ok, cx);
    });
  }

  // The prompt block `id` of the shown draft sends a pretend task.
  async prompt(id) {
    const line = this.lines.get(this.focus);
    if (line === undefined) return null;
    const outcome =
      line.definition === null
        ? await this.call("PipelinePrompt", { project: line.project, block: id })
        : await this.call("CompositePrompt", { name: line.definition.name, block: id });
    return outcome.ok ? { ok: true, text: outcome.value } : outcome;
  }

  // ---- selection ----

  // Selects block `id` of `project`'s line, or nothing with null; selecting
  // on another line moves the focus there and drops what the editor waited for.
  select(project, id, cx) {
    if (project !== this.focus) {
      this.focus = project;
      this.selection = new Set();
      this.editor.abandon();
    }
    this.selected = id;
    if (id === null) this.selection = new Set();
    this.followed = this.selectedNode();
    this.editor.load(this.followed, cx);
  }

  unfocus() {
    this.focus = null;
    this.selected = null;
    this.selection = new Set();
    this.editor.abandon();
  }

  // ---- dragging a block ----

  // A press on a block of `project`'s drawing; `position` is the pointer in
  // drawn lengths. An open definition stores no positions, so it has no drag.
  pressBlock(project, block, position) {
    this.dropped = false;
    if (this.lines.get(project)?.definition != null) return;
    const rect = { x: position.x, y: position.y, width: 0, height: 0 };
    this.drag.press(`${project}/${block.id}`, position, rect, () => [
      // A block may be dropped anywhere: the drop point alone sets its place.
      {
        rect: { x: -1e9, y: -1e9, width: 2e9, height: 2e9 },
        run: (now, cx) => this.dropBlock(project, block, now, cx),
      },
    ]);
  }

  // Follows the pointer. Answers whether the floor must draw again.
  dragMoved(position) {
    return this.drag.moved(position);
  }

  // The release: a drag moves the block; a click is left to the block's click.
  dragReleased(cx) {
    const now = this.drag.now;
    const target = this.drag.released();
    if (now?.dragging === true) this.dropped = true;
    if (target?.run != null) target.run(now, cx);
  }

  // Sends the block's new place into the project's draft, which opens one if none is open.
  dropBlock(project, block, now, cx) {
    const change = moveOf(block, now.from, now.at, this.zoom);
    if (change === null) return;
    this.placing.set(project, change);
    this.select(project, block.id, cx);
    this.change(change, cx);
  }

  // The block as drawn now: at the snapped place under the pointer while it
  // drags, and where it was dropped until the edit is answered.
  placed(project, block) {
    const now = this.drag.now;
    if (now?.dragging === true && now.key === `${project}/${block.id}`)
      return { ...block, ...droppedAt(block, now.from, now.at, this.zoom) };
    const drop = this.placing.get(project);
    if (drop?.id !== block.id) return block;
    if (this.lines.get(project)?.requests.pending.length > 0)
      return { ...block, x: drop.x, y: drop.y };
    this.placing.delete(project);
    return block;
  }

  // ---- drawing ----

  // One block on a line. On the floor a click opens the project's editor
  // window. In a window a click selects it (shift-click picks it for a
  // composite), or answers the editor when it waits for a block.
  blockView(t, project, shown, tokens, badge = null) {
    const z = this.zoom;
    const block = this.placed(project, shown);
    const focused = this.focus === project;
    const selected = focused && this.selected === block.id;
    const picked = focused && this.selection.has(block.id);
    const running = tokens.some((token) => token.state === "running");
    const waiting = focused && this.editor.rejoining !== null;
    const marked = waiting || picked || selected;
    const agent = agentAt(tokens);
    const onClick = (event, cx) => {
      if (this.dropped) {
        this.dropped = false;
        return;
      }
      // The first click of a double-click already selected the block.
      if (event.click_count === 2) {
        if (agent !== null) this.floor.showAgent(agent);
        return;
      }
      if (!this.editable) return this.floor.editProject(project);
      if (focused && this.editor.clickedBlock(block, cx)) return;
      if (focused && event.modifiers?.shift === true && this.definition === null) {
        if (this.selection.has(block.id)) this.selection.delete(block.id);
        else this.selection.add(block.id);
        this.selected = block.id;
        this.followed = this.selectedNode();
        this.editor.load(this.followed, cx);
        cx.notify();
        return;
      }
      this.selection = new Set();
      this.select(project, selected ? null : block.id, cx);
      cx.notify();
    };
    return card(t, `block-${project}-${block.id}`, { onClick, selected: marked })
      .flex()
      .absolute()
      .when(this.editable, (el) =>
        // A press the mod does not stop drags the window instead.
        el.cursor_grab().on_mouse_down("left", (event, cx) => {
          cx.stop_propagation();
          this.pressBlock(project, shown, this.floor.drawn(event.position));
        }),
      )
      .left(block.x * z)
      .top(block.y * z)
      .w(block.w * z)
      .h(block.h * z)
      .px(6 * z)
      .gap(4 * z)
      .items_center()
      .rounded(5 * z)
      // A block stands inside its line's card, so it sinks to the canvas to stay a step apart.
      .bg(selected || picked ? t.selected : t.canvas)
      .when(!marked && running, (el) => el.border_color(t.working))
      .text_size(11 * z)
      .tooltip(
        `${block.id}\n${block.summary}${block.h >= 40 ? `\n${entrySummary(block)}` : ""}${agent === null ? "" : "\ndouble-click: its agent's terminal"}`,
      )
      .child(div().child(block.icon))
      .child(
        div()
          .flex_1()
          .truncate()
          .child(block.summary || block.id),
      )
      .children(badge === null ? [] : [badge]);
  }

  // The "+" on each wire of the focused line.
  pluses(t, project, drawing) {
    if (this.focus !== project || drawing.wires === undefined) return [];
    return drawing.wires.map((wire, index) => this.editor.plus(wire, index, t));
  }

  // What sits under a line's name: its draft and its definition, with save
  // and discard, and, on the focused line, what the editor asks for next.
  // Only an editable desk has them.
  tools(t, project) {
    if (!this.editable) return null;
    const line = this.lines.get(project);
    if (line === undefined) return null;
    const shown = this.shownOf(line);
    if (shown === null) return null;
    const requests = line.definition?.requests ?? line.requests;
    const draftOpen = shown.draft !== null;
    const problems = line.definition === null ? (shown.draft?.problems ?? []) : [];
    const warnings = line.definition === null ? (shown.draft?.warnings ?? []) : [];
    const id = (name) => `${name}-${project}`;
    const bar = h_flex()
      .flex_wrap()
      .gap_x(8)
      .gap_y(4)
      .items_center()
      .when(line.definition !== null, (el) =>
        el
          .child(div().text_color(t.accent).child(`definition ${line.definition.name}`))
          .child(
            chip(t, "back to pipeline", id("close-definition"), (cx) =>
              this.closeDefinition(project, cx),
            ),
          ),
      )
      .when(draftOpen, (el) =>
        el
          .child(div().text_color(t.accent).child("draft"))
          .child(chip(t, "save", id("save"), () => requests.enqueue({ _tag: "Save" })))
          .child(chip(t, "discard", id("discard"), () => requests.enqueue({ _tag: "Discard" }))),
      )
      .when(requests.pending.length > 0, (el) =>
        el.child(div().text_color(t.muted).child(`${requests.pending.length} waiting`)),
      )
      .when(this.focus === project, (el) => el.child(this.editor.toolbar(t)));
    return v_flex()
      .gap(2)
      .child(bar)
      .when(requests.message !== null, (el) =>
        el.child(div().text_color(t.blocked).child(requests.message)),
      )
      .when(problems.length > 0, (el) =>
        el
          .child(div().text_color(t.blocked).child("the draft cannot run yet:"))
          .children(problems.map((problem) => div().text_color(t.muted).child(problem))),
      )
      .when(warnings.length > 0, (el) =>
        el.child(
          div()
            .text_color(t.muted)
            .child(`the draft warns: ${warnings.join("; ")}`),
        ),
      );
  }

  // The selected block in the window's side column: its words, the tasks at it, and its
  // settings, exits and instructions.
  inspector(t, tokens) {
    const node = this.selectedNode();
    if (node === undefined) return null;
    const { drawing } = this.view();
    const block = drawing.blocks.find((one) => one.id === node.id);
    if (block === undefined) return null;
    const text = this.editor.instructionsView(t, node);
    return card(t, null, { selected: true })
      .flex()
      .flex_col()
      .gap(6)
      .p(8)
      .child(div().font_semibold().child(`${block.icon} ${block.id}`))
      .child(div().text_color(t.muted).child(`${this.focus} · ${block.kind} · ${block.summary}`))
      .child(this.editor.settings(t, node))
      .child(this.editor.exits(t, drawing, node))
      .when(text !== null, (el) => el.child(div().h(420).child(text)))
      .child(
        div()
          .text_color(t.muted)
          .child(
            tokens.length === 0
              ? "no task stands here"
              : `${tokens.length} task${tokens.length === 1 ? "" : "s"} here`,
          ),
      )
      .children(
        tokens
          .filter((token) => token.terminal !== null)
          .map((token) =>
            h_flex()
              .gap(6)
              .items_center()
              .child(chip(t, "agent", `agent-${token.key}`, () => this.floor.showAgent(token)))
              .child(div().flex_1().truncate().child(`${token.key}  ${token.label}`)),
          ),
      );
  }

  // ---- helpers ----

  shownOf(line) {
    return line.definition === null ? line.requests.base : line.definition.requests.base;
  }

  // One line's requests. When an answer changes the focused line's reading,
  // the editor follows it: it selects the block an edit added, drops a
  // selection the reading lacks, and refills its inputs.
  requestsFor(project, send, refresh) {
    const requests = new Requests({
      send,
      refresh,
      changed: (added) => {
        if (this.focus === project) this.floor.later((cx) => this.followReading(added, cx));
        this.floor.redraw();
      },
    });
    return requests;
  }

  followReading(added, cx) {
    if (added !== null) {
      this.select(this.focus, added, cx);
      return;
    }
    const after = this.selectedNode();
    if (this.selected !== null && after === undefined) {
      this.select(this.focus, null, cx);
      return;
    }
    this.editor.follow(this.followed, after, cx);
    this.followed = after;
  }

  // One contract call, as `{ ok: true, value }` or `{ ok: false, reason }`.
  async call(tag, payload) {
    try {
      return { ok: true, value: await this.floor.client.call(tag, payload) };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }
}
