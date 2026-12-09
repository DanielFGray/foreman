// The factory floor: every project's work as foreman's `Factory` stream
// describes it (`src/factory.ts`), drawn live. Each busy project is a
// production line, its pipeline drawing from the `Pipeline` stream, with a
// token per task at the block it stands at. Idle projects share one line.
// Ctrl+wheel or a pinch zooms the floor. The drawings are also the pipeline
// editor (`desk.js`): editing is always on.
//
// The top bar shows the dispatcher, pause and slots (which it can change) and
// each account's usage windows. The side panel shows the selected block's
// settings, the selected token, and the alerts, each with the actions foreman
// offers for it.
//
// The mod talks to `foreman serve`'s UI server through the UI contract
// (`rpc.js`), at ws://127.0.0.1:7341/rpc unless the `url` prop names another.
// It holds no state of foreman's: what it shows is the last factory received.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle } from "gpui-base";
import {
  agents,
  checking,
  closeOverlay,
  exec,
  hc,
  layoutOptions,
  openOverlay,
  panes,
  props,
  run,
  setShared,
  settings,
  knownAgents,
  spaces,
  theme,
} from "herdr";
import { UiClient, reasonOf } from "./rpc.js";
import {
  alertMarksOf,
  floorOf,
  handsOf,
  LANE_NAMES,
  needsYouOf,
  placeOf,
  ridePath,
  startCommand,
  starvedAt,
  tokensByBlock,
} from "./floor.js";
import { button, card, chip, handStrip, picker, row, statusColour, tag } from "./parts.js";
import {
  ageOf,
  fuzzyRank,
  litOf,
  nextEntry,
  projectsOf,
  switcherItems,
  triageOf,
} from "./triage.js";
import { fade } from "./style.js";
import { doingNow, paceOf, paceText, stepOf } from "./progress.js";
import { killCommand, meterOf, panelOf, powerBadges } from "./power.js";
import { badgeView, meterView, powerPanel } from "./power-panel.js";
import { GLANCE_TURNS, glanceText, shouldAskHistory } from "./glance.js";
import { lastLines } from "./screen.js";
import { INITIAL_PICKS, toggled } from "./chart.js";
import { productionPage } from "./production.js";
import { choicesOf } from "./actions.js";
import { findingsOf, findingText } from "./findings.js";
import { projectDrawing } from "./drawing.js";
import { cardOf, detailOf } from "./card.js";
import { CARD_WIDTH, cardView } from "./card-view.js";
import { cardClass } from "./card-entity.js";
import { cardMoves, cardPropsOf } from "./card-props.js";
import { alignedRect, centeredAt, fillZoom, fitZoom, masonry, minimapOf, revealRect } from "./view.js";
import { Desk } from "./desk.js";
import { Drag } from "./drag.js";
import { arrange, pushAside, snap } from "./places.js";
import {
  placementOf,
  routeOf,
  terminalWindowSpec,
  TERMINAL_WINDOWS_KEY,
  tidyPlaces,
  WINDOW_SIZE,
  windowMoves,
  windowSpec,
  WINDOWS_KEY,
} from "./windows.js";
import { asksQuestions, DELIVERY_WAIT_MS, deliveryOf, staleAsks } from "./question.js";
import { readAsk, sendAnswer, stillShown } from "./question-send.js";
import { questionCard } from "./question-view.js";
import { windowBar } from "./window-bar.js";
import { chromeBar, initBar } from "./chrome-bar.js";
import { ageText, chipMenu, spaceMenu, spaceRows, tokenMenu } from "./menu.js";
import { initMenu, menuSize, menuView } from "./menu-view.js";
import { initSay, openSay, sayView } from "./say-view.js";
import { sayChoices } from "./say.js";
import { initEvidence, evidenceView, openEvidence } from "./evidence-view.js";
import { verbsOf } from "./evidence.js";
import { listOf, showInMain, showTerminal } from "./show.js";

const DEFAULT_URL = "ws://127.0.0.1:7341/rpc";
const SLIDE_MS = 450;
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 2;
// The floor scroll area's padding and the gap between lines, at zoom 1.
const FLOOR_PAD = 16;
const SIDE_MARGIN = 8;
const MINIMAP_BOX = { width: 180, height: 120 };
// A goal (fit, zoom to a line) re-applies as the lines are re-measured at the new zoom.
const GOAL_TRIES = 4;
const PRODUCTION_REFRESH_MS = 60_000;
// Screen thumbnails: lines in a hover tooltip, lines and refresh of the selected token.
const GLANCE_LINES = 8;
const PEEK_LINES = 16;
const PEEK_REFRESH_MS = 2000;
const ASK_REFRESH_MS = 3000;
const TABS = ["floor", "production"];
const SIDE_TABS = ["info", "power"];
// The opacity of what a floor filter does not light.
const DIM = 0.3;
// The standard pipelines a project with none can start from (`StartFrom`).
const STANDARDS = ["checkout", "worktree", "direct"];
// The most rows the switcher shows at once.
const SWITCHER_ROWS = 10;
// How long after a floor render the retained cards are brought up to date.
const SYNC_MS = 30;

// Event and measured sizes are window pixels; the scroll handle and layout use script pixels.
const windowZoom = () => Number(settings().zoom) || 1;

export default class Factory extends View {
  init(_props, cx) {
    // The title bar of a task's window (`windows.js`) and the window bar
    // (`chrome-bar.js`) are this mod too.
    this.part = props()?.part ?? "floor";
    if (this.part === "bar") return initBar(this, cx);
    if (this.part === "window") return;
    if (this.part === "menu") return initMenu(this, cx);
    if (this.part === "say") return initSay(this, cx);
    if (this.part === "evidence") return initEvidence(this, cx);
    this.factory = null;
    // Where each alert is marked on the floor (`alertMarksOf`), kept with the last factory.
    this.marks = alertMarksOf([]);
    this.connection = "connecting";
    this.selected = null;
    // Each token's last drawn place and, while it rides a wire, its ride.
    this.drawn = new Map();
    this.armed = null;
    // The side panel's tab ("info" or "power") and the power graph's history level.
    this.sideTab = "info";
    // The selection the side panel was hidden with, or null while it is shown:
    // a later selection shows it again, so a click on a token or block always
    // shows its detail.
    this.sideHiddenWith = localStorage.getItem("side") === "hidden" ? this.selectionKey() : null;
    this.powerLevel = 0;
    this.badgeCache = null;
    // The last screen read of an agent, { key, text }: `glance` for a hover
    // tooltip, `peek` for the selected token's detail. One read per slot runs at a time.
    this.glance = null;
    this.peek = null;
    // Each terminal's last turns from its session history, { at, pending, view }:
    // the hover's text, with the screen read above as the fallback.
    this.histories = new Map();
    this.reading = new Set();
    this.flash = null;
    this.zoom = 1;
    // The projects whose lines the operator expanded to their full pipeline.
    this.expanded = savedExpanded();
    // Navigation: each line's last measured size, where each token last stood in
    // its line, the view goal being settled (`applyGoal`), the key of the token
    // the view follows, and the rectangle the next frame scrolls to reveal.
    this.lineSizes = new Map();
    // Each project's retained summary card (`card-entity.js`) and the stamp of
    // the props it last got (`syncCards`); `themed` counts theme changes.
    this.cards = new Map();
    this.cardStamps = new Map();
    this.cardClass = cardClass(this);
    this.themed = 0;
    this.themeKey = null;
    this.syncing = false;
    // Where the operator placed each card (foreman's `FloorLayout`, project to
    // `{ x, y }` at zoom 1), and the card being dragged: its project, its place
    // when the press began and its size, at zoom 1.
    this.places = new Map();
    this.cardDrag = new Drag();
    this.dragged = null;
    this.tokenAt = new Map();
    this.goal = null;
    this.goalTries = 0;
    this.following = null;
    this.anchor = null;
    this.desk = new Desk(this);
    // The production tab's filters and the last good answer. The answer also
    // feeds the floor drawing's per-block labels, so it is fetched whichever
    // tab shows.
    this.tab = "floor";
    this.production = null;
    this.productionFailed = null;
    this.productionAsk = 0;
    // Every project's step history over a fixed range, apart from the tab's filters: the floor's time-left estimates read it.
    this.pace = null;
    this.range = "24h";
    this.launcher = "all";
    this.project = null;
    this.measure = "cost";
    this.picked = new Set(INITIAL_PICKS);
    this.scroll = ScrollHandle.new();
    this.keys = cx.focus_handle();
    // The switcher (`switcherView`): `{ at }` while open, its query field, and
    // the ranked hits and lit ids of the frame being drawn. `lit` is the set
    // of task keys and terminal ids the floor keeps bright, null for all.
    this.switcher = null;
    // The top bar's triage group ("need", "working" or "idle") the floor is
    // filtered to, and the entry `n` last stepped to.
    this.group = null;
    this.stepped = null;
    this.hits = [];
    this.lit = null;
    this.input = InputState.new({ placeholder: "Find an agent, terminal, task or space…" });
    this.input.on("change", (_event, cx) => this.queried(cx));
    this.input.on("submit", (_event, cx) => this.pickAt(cx));
    if (checking()) return;
    // init's cx outlives the call; a stream value arrives long after any
    // event handler's cx has expired, so every redraw from a stream uses it,
    // and so does work a stream value starts.
    this.redraw = () => cx.notify();
    // The floor's own context, for a handler that runs under a card's: its
    // `notify` would redraw only that card.
    this.floorCx = cx;
    this.after = (ms, fn) => cx.timer.after(ms, fn);
    this.later = (fn) => cx.spawn(async (cx) => fn(cx));
    // Each task's window this floor opened: its overlay id, the terminal it
    // shows and its spec, so a tidy can open it again.
    this.windows = new Map();
    // The questions blocked agents wait on, by terminal (`pollAsks`).
    this.asks = new Map();
    this.asking = false;
    this.checking = false;
    // The open start menu, { key, target }, and the agents it offers (read once).
    this.menu = null;
    this.agents = null;
    this.client = new UiClient(props()?.url ?? DEFAULT_URL);
    this.client.stream(
      "Factory",
      null,
      (factory) => {
        this.factory = factory;
        this.marks = alertMarksOf(factory.alerts);
        const floor = floorOf(factory);
        // A token that left the floor takes its ride with it.
        const keys = new Set(
          floor.lines.flatMap((line) => line.box.tokens.map((token) => token.key)),
        );
        for (const key of this.drawn.keys()) if (!keys.has(key)) this.drawn.delete(key);
        this.followWindows(factory.boxes.flatMap((box) => box.tokens));
        this.desk.follow([
          ...floor.lines.filter((line) => !line.box.outside).map((line) => line.box.project),
          ...floor.idle,
        ]);
        this.syncCards(cx);
        this.redraw();
      },
      (reason) => {
        this.connection = `stream ended: ${reason}`;
        this.redraw();
      },
    );
    this.client.stream(
      "FloorLayout",
      null,
      (layout) => {
        this.places = new Map(Object.entries(layout.cards));
        this.redraw();
      },
      (reason) => console.error(`floor layout ended: ${reason}`),
    );
    cx.spawn((cx) =>
      this.client.run(cx, (state) => {
        this.connection = state;
        cx.notify();
        // A call made while the socket is down fails at once, so each connect asks again.
        if (state === "live") {
          this.fetchProduction();
          this.fetchPace();
        }
      }),
    );
    cx.timer.every(PRODUCTION_REFRESH_MS, () => {
      this.fetchProduction();
      this.fetchPace();
    });
    cx.timer.every(ASK_REFRESH_MS, () => this.pollAsks());
    // Only the selected token's agent is polled.
    cx.timer.every(PEEK_REFRESH_MS, () => {
      const token = this.selectedToken();
      if (token?.terminal != null) this.readScreen(token, PEEK_LINES, "peek");
    });
  }

  // Reads the question of each blocked Claude Code agent from hc (`staleAsks`
  // picks them); `asks` holds them by terminal, `{ since, ask, sent?, delivery?,
  // lost? }`. Each round also checks the answers sent (`checkDeliveries`).
  pollAsks() {
    const { drop, ask } = staleAsks(this.asks, agents());
    for (const terminal of drop) this.asks.delete(terminal);
    this.checkDeliveries();
    if (ask.length === 0 || this.asking) return;
    this.asking = true;
    this.later(async () => {
      for (const terminal of ask) {
        const since = agents().find((agent) => agent.address === terminal)?.since ?? null;
        this.asks.set(terminal, { since, ask: await readAsk(terminal).catch(() => null) });
      }
      this.asking = false;
      this.redraw();
    });
  }

  // For each answer sent and not yet seen to arrive: asks `deliveryOf` once
  // it is old enough to judge, and records the verdict on the entry. An agent
  // that still waits behind a screen that moved on is asked again.
  checkDeliveries() {
    if (this.checking) return;
    const now = Date.now();
    const due = [...this.asks].filter(
      ([, entry]) => entry.sent !== undefined && now - entry.sent.at >= DELIVERY_WAIT_MS,
    );
    if (due.length === 0) return;
    this.checking = true;
    this.later(async () => {
      try {
      for (const [terminal, entry] of due) {
        const agent = agents().find((one) => one.address === terminal);
        const waiting = agent !== undefined && asksQuestions(agent) && agent.since === entry.since;
        const onScreen = waiting && (await stillShown(terminal, entry.ask).catch(() => false));
        const verdict = deliveryOf({ sentAt: entry.sent.at, now, waiting, onScreen });
        if (this.asks.get(terminal) !== entry) continue;
        if (verdict === "undelivered") this.asks.set(terminal, { ...entry, delivery: verdict });
        else if (verdict === "expired")
          this.asks.set(terminal, { since: entry.since, ask: entry.ask, lost: entry.sent.label });
        else if (verdict === "delivered") this.asks.delete(terminal);
      }
      } finally {
        this.checking = false;
      }
      this.redraw();
    });
  }

  // The asked question of a terminal as the cards draw it, or undefined.
  askOf(terminal) {
    const entry = terminal == null ? undefined : this.asks.get(terminal);
    return entry?.ask == null ? undefined : entry;
  }

  // The card of a terminal's question, or nothing when it asks none.
  askCard(t, terminal, title) {
    const entry = this.askOf(terminal);
    if (entry === undefined) return [];
    return [
      questionCard(t, `ask-${terminal}-${title}`, entry, {
        answer: (index, cx) => this.answerAsk(terminal, entry, index, cx),
        open: () => showTerminal({ terminal, title, status: "blocked" }),
      }),
    ];
  }

  // Presses the keys of option `index`; a refusal shows in the side panel.
  answerAsk(terminal, entry, index, cx) {
    const label = entry.ask.options[index];
    cx.spawn(async (cx) => {
      const result = await sendAnswer(terminal, entry.ask, index).catch((error) => ({
        ok: false,
        why: reasonOf(error),
      }));
      if (result.ok)
        this.asks.set(terminal, {
          since: entry.since,
          ask: entry.ask,
          sent: { label, index, at: Date.now() },
        });
      else this.flash = { text: `could not answer: ${result.why}`, failed: true };
      cx.notify();
    });
  }

  selectedToken() {
    if (this.selected === null || !this.factory) return undefined;
    return this.factory.boxes.flatMap((box) => box.tokens).find((x) => x.key === this.selected);
  }

  // Reads a token's agent screen into `this[slot]` and redraws. A read that
  // is already running for the slot makes this one a no-op, so a slow read
  // never piles up behind the 2-second poll.
  readScreen(token, count, slot) {
    if (this.reading.has(slot)) return;
    this.reading.add(slot);
    hc(["read", token.terminal]).then(
      (result) => {
        this.reading.delete(slot);
        if (result.code !== 0) return;
        this[slot] = { key: token.key, text: lastLines(result.stdout, count) };
        this.redraw();
      },
      () => {
        this.reading.delete(slot);
      },
    );
  }

  // Asks for a terminal's last turns (`AgentHistory`) at most every few
  // seconds. A hover shows them when they arrive, else the screen read.
  readHistory(terminal) {
    const entry = this.histories.get(terminal);
    if (!shouldAskHistory(entry, Date.now())) return;
    this.histories.set(terminal, { at: Date.now(), pending: true, view: entry?.view ?? null });
    this.client.call("AgentHistory", { terminal, turns: GLANCE_TURNS }).then(
      (view) => {
        this.histories.set(terminal, { at: Date.now(), pending: false, view });
        this.redraw();
      },
      () => {
        this.histories.set(terminal, { at: Date.now(), pending: false, view: null });
      },
    );
  }

  // The hover's text for a token or chip: its agent's last turns, else its screen lines.
  glanceOf(key, terminal) {
    const screen = this.glance?.key === key ? this.glance.text : "";
    return glanceText(this.histories.get(terminal)?.view, screen);
  }

  // Asks for the step history the time-left estimates read; a failure keeps the last answer.
  fetchPace() {
    this.client.call("Production", { range: "30d", launcher: "all", project: null }).then(
      (view) => {
        this.pace = view;
        this.redraw();
      },
      () => {},
    );
  }

  // How far along a running task's step is (`paceOf`), or null.
  paceOfToken(token) {
    if (token.state !== "running") return null;
    return paceOf({
      startedAt: token.startedAt,
      step: stepOf(this.pace?.blocks, token),
      now: Date.now(),
    });
  }

  // What a task's agent is doing now, in plain words, or "".
  doingOfToken(token) {
    if (token.terminal === null) return "";
    return doingNow(
      panes().find((pane) => pane.terminal === token.terminal)?.title,
      agents().find((agent) => agent.address === token.terminal)?.title,
    );
  }

  // Asks for production under the tab's filters. An answer to an older
  // question than the latest is dropped, and a failure keeps the last answer.
  fetchProduction() {
    const ask = ++this.productionAsk;
    const query = { range: this.range, launcher: this.launcher, project: this.project };
    this.client.call("Production", query).then(
      (view) => {
        if (ask !== this.productionAsk) return;
        this.production = view;
        this.productionFailed = null;
        this.redraw();
      },
      (error) => {
        if (ask !== this.productionAsk) return;
        this.productionFailed = reasonOf(error);
        this.redraw();
      },
    );
  }

  // One filter changed: remember it and ask again (the measure only re-reads
  // the answer already held).
  filter(field, value, cx) {
    this[field] = value;
    cx.notify();
    if (field !== "measure") this.fetchProduction();
  }

  showTab(tab, cx) {
    if (tab === this.tab) return;
    this.tab = tab;
    cx.notify();
    if (tab === "production") this.fetchProduction();
  }

  // The desk focused `project`'s line: the production tab follows it.
  followLine(project) {
    if (project === this.project) return;
    this.project = project;
    this.fetchProduction();
  }

  // Shows a task's agent where the layout's placement choice says (`routeOf`).
  showAgent(token) {
    switch (routeOf(placementOf(layoutOptions()), { task: true, agent: true })) {
      case "window":
        return this.undock(token);
      case "main":
        return showInMain(token.terminal);
      default:
        return run("agent.focus", { terminal: token.terminal });
    }
  }

  // Shows a task's agent in a floating window that follows the task, whatever the placement.
  undock(token) {
    const wanted = listOf(WINDOWS_KEY);
    if (!wanted.includes(token.key)) setShared(WINDOWS_KEY, [...wanted, token.key]);
    this.openWindow(token);
  }

   // The terminals' projects (`projectsOf`) as the floor places them.
  projects() {
    const f = this.factory;
    return projectsOf(
      handsOf(
        f.boxes,
        spaces(),
        panes(),
        f.boxes.flatMap((box) => box.tokens.map((token) => token.terminal)),
      ),
    );
  }

  // Everything the switcher lists, ranked by the field's text.
  rankedItems() {
    const items = switcherItems({
      agents: agents(),
      panes: panes(),
      spaces: spaces(),
      factory: this.factory,
      projects: this.projects(),
    });
    return fuzzyRank(this.input.value(), items);
  }

  openSwitcher(cx) {
    if (this.factory === null || this.tab !== "floor") return;
    this.switcher = { at: 0 };
    this.input.set_value("");
    this.input.focus();
    cx.notify();
  }

  closeSwitcher(cx) {
    this.switcher = null;
    this.input.set_value("");
    this.input.blur();
    this.keys.focus();
    cx.notify();
  }

  // The query changed: the best hit's line comes into view.
  queried(cx) {
    if (this.switcher === null) return;
    this.switcher.at = 0;
    if (this.input.value().trim() !== "") {
      const project = this.rankedItems()[0]?.item.project;
      if (project != null) this.reveal(project);
    }
    cx.notify();
  }

  // Scrolls the floor to a project's line, without changing the zoom.
  reveal(project) {
    const view = this.scroll.viewport_size();
    const lines = this.linePlaces(view);
    const index = lines.known.indexOf(project);
    if (index < 0) return;
    this.stopNavigating();
    this.anchor = revealRect(lines.places[index], view);
  }

  pickAt(cx) {
    const hit = this.hits[this.switcher?.at ?? -1];
    if (hit !== undefined) this.pick(hit.item, cx);
  }

  // Shows what a switcher row names the way a click on it on the floor would.
  pick(item, cx) {
    this.closeSwitcher(cx);
    switch (item.kind) {
      case "task": {
        const token = this.factory.boxes
          .flatMap((box) => box.tokens)
          .find((one) => one.key === item.key);
        if (token === undefined) return;
        this.selected = token.key;
        this.following = token.key;
        if (token.terminal !== null) this.showAgent(token);
        return;
      }
      case "space":
        return run("space.select", { id: item.space });
      default:
        if (item.project != null) this.reveal(item.project);
        return showTerminal({
          terminal: item.terminal,
          title: item.name,
          status: item.status,
        });
    }
  }

  // The herdr agents by what they need (`triageOf`).
  triage() {
    const f = this.factory;
    return triageOf(
      f.alerts,
      agents(),
      f.boxes.flatMap((box) => box.tokens),
      this.projects(),
    );
  }

  toggleGroup(group, cx) {
    this.group = this.group === group ? null : group;
    this.stepped = null;
    cx.notify();
  }

  // Selects and scrolls to the next agent of the active group (need-you when
  // none is active).
  stepNext() {
    const entries = this.triage()[this.group ?? "need"];
    const next = nextEntry(entries, this.stepped?.id ?? this.selected);
    if (next === null) return;
    this.stepped = next;
    if (next.key !== null) {
      this.selected = next.key;
      this.following = next.key;
    } else if (next.project != null) this.reveal(next.project);
  }

  // Shows the entry `n` stepped to, where a click on its token or chip would.
  showStepped() {
    const entry = this.stepped;
    const token =
      entry.key === null
        ? undefined
        : this.factory.boxes.flatMap((box) => box.tokens).find((one) => one.key === entry.key);
    if (token !== undefined) {
      if (token.terminal !== null) this.showAgent(token);
    } else if (entry.terminal !== null)
      showTerminal({ terminal: entry.terminal, title: entry.title, status: entry.status });
  }

  // Whether the floor keeps a thing bright: nothing is filtered, or one of its ids is lit.
  isLit(...ids) {
    return this.lit === null || ids.some((id) => id != null && this.lit.has(id));
  }

  openWindow(token) {
    const spec = windowSpec(token);
    this.windows.set(token.key, { id: openOverlay(spec), terminal: token.terminal, spec });
  }

  // Opens every open window again in a grid over the floor: the task windows
  // this floor opened, then the listed terminal windows whose terminal is still
  // live, built again from its pane. An ended terminal leaves the list.
  tidy() {
    const live = new Map(panes().map((pane) => [pane.terminal, pane]));
    const terminals = listOf(TERMINAL_WINDOWS_KEY).filter((terminal) => live.has(terminal));
    setShared(TERMINAL_WINDOWS_KEY, terminals);
    const specs = [
      ...[...this.windows.values()].map((shown) => shown.spec),
      ...terminals.map((terminal) =>
        terminalWindowSpec({ terminal, title: live.get(terminal).title }),
      ),
    ];
    const places = tidyPlaces(specs.length, window.viewport_size(), WINDOW_SIZE);
    const ids = specs.map((spec, i) => openOverlay({ ...spec, at: places[i] }));
    [...this.windows.values()].forEach((shown, i) => {
      shown.id = ids[i];
    });
  }

  // The RAM badges of the last power reading, built once per reading.
  badges() {
    const power = this.factory?.power ?? null;
    if (power === null) return null;
    if (this.badgeCache?.power !== power) this.badgeCache = { power, badges: powerBadges(power) };
    return this.badgeCache.badges;
  }

  // A right-click on a leftover's button arms it; the next click signals its
  // process, if the pid still carries the name it was read with.
  endLeftover(leftover, cx) {
    const key = `kill:${leftover.pid}`;
    if (this.armed !== key) {
      this.armed = key;
      cx.notify();
      return;
    }
    this.armed = null;
    const [command, args] = killCommand(leftover);
    const label = `${leftover.name} ${leftover.pid}`;
    cx.spawn(async (cx) => {
      try {
        const result = await exec(command, args);
        // Exit 3 is the guard's: the pid is gone or now belongs to another program.
        this.flash =
          result.code === 0
            ? { text: `ended ${label}`, failed: false }
            : result.code === 3
              ? { text: `${label} is already gone`, failed: false }
              : { text: `${label}: ${result.stderr.trim()}`, failed: true };
      } catch (error) {
        this.flash = { text: `${label}: ${reasonOf(error)}`, failed: true };
      }
      cx.notify();
    });
    cx.notify();
  }

  // The hand strip's props: what a click, a right-click and a hover do.
  // `shown` is what the strip reads of the floor: the terminals a filter dims,
  // their RAM badges, screen previews and ages. A card passes its props'.
  handsOf(t, chips, shown = this.shownNow(chips)) {
    const strip = (list) =>
      handStrip(t, list, this.zoom, {
        onOpen: (chip) => showTerminal(chip),
        onMenu: (chip) => this.openMenu(chip.name, chipMenu(chip, this.askOf(chip.terminal)?.ask)),
        onHover: (chip) => {
          this.readScreen({ key: chip.terminal, terminal: chip.terminal }, GLANCE_LINES, "glance");
          this.readHistory(chip.terminal);
        },
        preview: (chip) => shown.preview(chip.terminal),
        badges: shown.badges,
        age: (chip) => shown.age(chip.terminal),
      });
    if (shown.dimmed.size === 0) return strip(chips);
    // A strip dims whole, so a filter splits it: lit chips, then the dimmed.
    const bright = chips.filter((chip) => !shown.dimmed.has(chip.terminal));
    const dimmed = chips.filter((chip) => shown.dimmed.has(chip.terminal));
    return h_flex()
      .flex_wrap()
      .items_center()
      .gap(4 * this.zoom)
      .when(bright.length > 0, (el) => el.child(strip(bright)))
      .when(dimmed.length > 0, (el) => el.child(strip(dimmed).opacity(DIM)));
  }

  // What `handsOf` reads of the floor, as of now.
  shownNow(chips) {
    const now = Date.now();
    return {
      dimmed: new Set(chips.filter((chip) => !this.isLit(chip.terminal)).map((chip) => chip.terminal)),
      badges: this.badges()?.terminals ?? new Map(),
      preview: (terminal) => this.glanceOf(terminal, terminal),
      age: (terminal) => ageText(chips.find((chip) => chip.terminal === terminal)?.since ?? null, now),
    };
  }

  // Opens a right-click menu (`menu.js`) as a popup at the pointer; the popup is
  // another copy of this mod (`menu-view.js`).
  openMenu(title, items) {
    openOverlay({
      mod: "factory",
      kind: "popup",
      props: { part: "menu", title, items },
      ...menuSize(items.length),
    });
  }

  // The menu of a line header or a tile over the spaces `ids`; `project` is null
  // for a tile that is no project's.
  openSpaceMenu(title, project, folder, ids) {
    this.openMenu(
      title,
      spaceMenu({ project, folder, spaces: spaceRows(ids, spaces(), panes()) }),
    );
  }

  // A "+" that opens a row of what can start in `target` ({ project, folder,
  // space }): a shell and each installed agent.
  starter(t, key, target) {
    const open = this.menu?.key === key;
    return h_flex()
      .items_center()
      .gap(4 * this.zoom)
      .child(
        chip(t, open ? "×" : "+", `start-${key}`, (cx) => {
          this.menu = open ? null : { key };
          if (!open && this.agents === null)
            cx.spawn(async () => {
              this.agents = (await knownAgents({})).filter((agent) => agent.installed);
              this.redraw();
            });
          this.redraw();
        }),
      )
      .when(open, (el) =>
        el.children(
          [{ name: "shell", run: null }, ...(this.agents ?? [])].map((choice) =>
            chip(t, choice.name, `start-${key}-${choice.name}`, (cx) => {
              const [command, payload] = startCommand(target, choice.run);
              run(command, payload);
              this.menu = null;
              this.redraw();
            }),
          ),
        ),
      );
  }

  // Brings the open windows in line with a reading.
  followWindows(tokens) {
    const shown = new Map([...this.windows].map(([key, window]) => [key, window.terminal]));
    const { open, close } = windowMoves(listOf(WINDOWS_KEY), shown, tokens);
    for (const token of open) this.openWindow(token);
    if (close.length === 0) return;
    for (const key of close) {
      const window = this.windows.get(key);
      if (window !== undefined) closeOverlay(window.id);
      this.windows.delete(key);
    }
    const closed = new Set(close);
    setShared(
      WINDOWS_KEY,
      listOf(WINDOWS_KEY).filter((key) => !closed.has(key)),
    );
  }

  // The projects the say popup can speak to, and the one it starts on.
  sayChoices() {
    return sayChoices(this.factory.boxes, this.selectedToken()?.project ?? null, this.desk.focus);
  }

  async close() {
    await this.client?.close();
  }

  render() {
    const t = theme();
    if (this.part === "window") return windowBar(t, props());
    if (this.part === "menu") return menuView(t, this);
    if (this.part === "say") return sayView(t, this);
    if (this.part === "evidence") return evidenceView(t, this);
    if (this.part === "bar") return chromeBar(t, this);
    if (this.tab === "production") return this.productionTab(t);
    this.hits = this.switcher === null || this.factory === null ? [] : this.rankedItems();
    this.lit =
      this.switcher !== null && this.input.value().trim() !== ""
        ? litOf(this.hits)
        : this.group !== null && this.factory !== null
          ? litOf(this.triage()[this.group].map((item) => ({ item })))
          : null;
    return v_flex()
      .relative()
      .size_full()
      .bg(t.canvas)
      .text_color(t.foreground)
      .text_size(12)
      .child(this.topBar(t))
      .child(h_flex().relative().flex_1().min_h(0).child(this.floorArea(t)).child(this.side(t)))
      .when(this.switcher !== null, (el) => el.child(this.switcherView(t)));
  }

  // The switcher: a field over the ranked rows, in a card below the top bar.
  // Up and Down move, Enter (the field's submit) shows, Escape closes.
  switcherView(t) {
    const at = Math.min(this.switcher.at, Math.max(0, this.hits.length - 1));
    const first = Math.max(0, Math.min(at - 3, this.hits.length - SWITCHER_ROWS));
    const now = Date.now();
    return card(t, "switcher")
      .absolute()
      .top(44)
      .left(12)
      .w(560)
      .flex()
      .flex_col()
      .gap(6)
      .p(8)
      .on_key_down((event, cx) => {
        const count = this.hits.length;
        if (event.key === "escape") this.closeSwitcher(cx);
        else if (event.key === "down" && count > 0) this.switcher.at = (at + 1) % count;
        else if (event.key === "up" && count > 0) this.switcher.at = (at + count - 1) % count;
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        Input.new(this.input)
          .h(24)
          .px(6)
          .rounded(4)
          .border(1)
          .border_color(t.accent)
          .bg(t.canvas)
          .text_size(12)
          .text_color(t.foreground),
      )
      .when(this.hits.length === 0, (el) =>
        el.child(div().text_color(t.muted).child("nothing matches")),
      )
      .children(
        this.hits.slice(first, first + SWITCHER_ROWS).map(({ item }, offset) => {
          const index = first + offset;
          const age = ageOf(item.since, now);
          return row(t, `switch-${item.id}`, (_event, cx) => this.pick(item, cx))
            .flex()
            .items_center()
            .gap(8)
            .px(6)
            .py(3)
            .rounded(4)
            .when(index === at, (el) => el.bg(t.hover))
            .child(tag(t, item.kind))
            .child(div().flex_1().truncate().child(item.name))
            .when(item.project != null, (el) =>
              el.child(div().text_color(t.muted).child(item.project)),
            )
            .when(item.status !== null, (el) =>
              el.child(div().text_color(statusColour(t, item.status)).child(item.status)),
            )
            .when(age !== null, (el) => el.child(div().text_color(t.muted).child(age)));
        }),
      );
  }

  // Foreman's alerts and the herdr agents that wait on the operator (`needsYouOf`).
  needsYou() {
    const f = this.factory;
    return needsYouOf(
      f.alerts,
      agents(),
      f.boxes.flatMap((box) => box.tokens.map((token) => token.terminal)),
    );
  }

  // The floor's scroll area with its overview. The area holds two children:
  // the lines (child 0) and, while a view change is pending, an invisible
  // anchor at the rectangle to show (child 1). A scroll handle can only reveal
  // a child, so the anchor is how the floor scrolls to a computed place.
  floorArea(t) {
    // A selection change or a token that left the floor ends following.
    if (this.following !== null && (this.following !== this.selected || !this.selectedToken()))
      this.following = null;
    const content = this.floor(t);
    const view = this.scroll.viewport_size();
    const lines = this.linePlaces(view);
    if (this.following !== null) this.anchor = this.followRect(lines, view);
    const wrapper = v_flex().id("floor-content").w_full().p(FLOOR_PAD).child(content);
    const area = div()
      .id("floor")
      .size_full()
      .overflow_scroll()
      .track_scroll(this.scroll)
      .track_focus(this.keys)
      .on_key_down((event, cx) => this.onKey(event, cx))
      .on_scroll_wheel((event, cx) => {
        if (event.modifiers.control) return this.zoomBy(-event.delta.y / 400, cx);
        this.stopNavigating();
        cx.notify();
      })
      .on_pinch((event, cx) => this.zoomBy(event.delta, cx))
      // A block drag (`desk.js`) or a card drag; a release outside the window
      // never arrives, so the next press drops it.
      .on_mouse_down("left", () => {
        this.desk.drag.pressedAnywhere();
        this.cardDrag.pressedAnywhere();
      })
      .on_mouse_move((event, cx) => {
        const point = this.drawnPoint(event.position);
        const block = this.desk.dragMoved(point);
        const card = this.cardDrag.moved(point);
        if (block || card) cx.notify();
      })
      .on_mouse_up("left", (_event, cx) => {
        this.desk.dragReleased(cx);
        this.dropCard(cx);
        cx.notify();
      })
      .child(wrapper);
    if (this.anchor !== null) {
      const a = this.anchor;
      area.child(div().absolute().left(a.x).top(a.y).w(a.w).h(a.h));
      this.scroll.scroll_to_item(1);
      if (this.following === null) this.anchor = null;
    }
    // A flex item's minimum width is its content's unless set: without
    // min_w(0) a wide floor pushes the side panel off the window.
    return div()
      .relative()
      .flex_1()
      .min_w(0)
      .h_full()
      .child(area)
      .when(lines.places.length > 0, (el) => el.child(this.minimap(t, lines, view)));
  }

  // The lines' places in the scroll area, from their measured sizes, wrapped
  // as the floor wraps them. Empty before the first layout.
  linePlaces(view) {
    const { known, arranged } = this.arranged(view);
    const places = arranged.places.map((p) => ({ ...p, x: p.x + FLOOR_PAD, y: p.y + FLOOR_PAD }));
    return {
      known,
      places,
      width: arranged.width + 2 * FLOOR_PAD,
      height: arranged.height + 2 * FLOOR_PAD,
    };
  }

  // The measured cards in floor order, and where each stands in the floor's
  // content (without its padding): placed cards at their saved places, the
  // rest wrapped below them (`arrange`). Sizes are those last measured.
  arranged(view) {
    const order = this.factory === null ? [] : cardOrder(floorOf(this.factory));
    const known = order.filter((project) => this.lineSizes.has(project));
    const open = this.openProjects();
    const arranged = arrange(
      known.map((project) => {
        const size = this.lineSizes.get(project);
        const k = this.zoom / size.zoom;
        return { key: project, w: size.width * k, h: size.height * k, wide: this.isWide(project, open) };
      }),
      this.places,
      this.zoom,
      view.width - 2 * FLOOR_PAD,
      16 * this.zoom,
      CARD_WIDTH * this.zoom,
    );
    return { known, arranged };
  }

  minimap(t, lines, view) {
    const size = this.scroll.content_size();
    const whole = { width: Math.max(size.width, lines.width), height: Math.max(size.height, lines.height) };
    const map = minimapOf(whole, view, this.scroll.offset(), lines.places, MINIMAP_BOX);
    if (map === null) return div();
    const rect = (r) => div().absolute().left(r.x).top(r.y).w(r.w).h(r.h);
    return div()
      .id("minimap")
      .absolute()
      .right(12)
      .bottom(12)
      .w(map.width)
      .h(map.height)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .on_mouse_down("left", (event, cx) => {
        const k = windowZoom();
        const at = { x: event.local_position.x / k, y: event.local_position.y / k };
        this.stopNavigating();
        this.anchor = centeredAt(at, map, view, whole);
        cx.notify();
      })
      .children(map.lines.map((r) => rect(r).bg(t.dim)))
      .child(rect(map.view).border(1).border_color(t.accent));
  }

  onKey(event, cx) {
    // Only the floor itself holds the keyboard: a field inside it keeps its typing.
    if (!this.keys.is_focused()) return;
    const { shift, control, alt, platform } = event.modifiers;
    if (control && !shift && !alt && !platform && event.key === "k") {
      this.openSwitcher(cx);
      cx.stop_propagation();
      return;
    }
    if (control || alt || platform) return;
    const key = event.key;
    if (!shift && key === "/") this.openSwitcher(cx);
    else if (shift && (key === "1" || key === "!")) this.setGoal({ kind: "fit" });
    else if (shift && (key === "2" || key === "@")) {
      const project = this.selectedToken()
        ? this.factory.boxes.find((box) => box.tokens.some((x) => x.key === this.selected))?.project
        : this.desk.focus;
      if (project === undefined || project === null) return;
      this.setGoal({ kind: "line", project });
    } else if (!shift && key === "f") {
      if (!this.selectedToken()) return;
      this.goal = null;
      this.following = this.selected;
    } else if (!shift && key === "n") {
      this.stepNext();
    } else if (key === "enter") {
      if (this.stepped === null) return;
      this.showStepped();
    } else if (key === "escape") {
      this.stopNavigating();
      this.group = null;
      this.stepped = null;
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  setGoal(goal) {
    this.following = null;
    this.goal = goal;
    this.goalTries = 0;
    this.applyGoal();
  }

  // Zooms and scrolls to the goal. It runs again whenever a line is
  // re-measured, because sizes at the new zoom only approximate zoom 1's.
  applyGoal() {
    const view = this.scroll.viewport_size();
    const goal = this.goal;
    const { known } = this.linePlaces(view);
    if (goal === null || known.length === 0 || view.width === 0) return;
    const open = this.openProjects();
    const unit = (project) => {
      const s = this.lineSizes.get(project);
      return { width: s.width / s.zoom, height: s.height / s.zoom, wide: this.isWide(project, open) };
    };
    const room = { width: view.width - 2 * FLOOR_PAD, height: view.height - 2 * FLOOR_PAD };
    const zoom =
      goal.kind === "fit"
        ? fitZoom(known.map(unit), room, 16, CARD_WIDTH, ZOOM_MIN, ZOOM_MAX)
        : known.includes(goal.project)
          ? fillZoom(unit(goal.project), room, ZOOM_MIN, ZOOM_MAX)
          : this.zoom;
    const settled = this.goalTries > 0 && Math.abs(zoom - this.zoom) < 0.002;
    this.zoom = zoom;
    const wrapped = arrange(
      known.map((project) => {
        const s = unit(project);
        return { key: project, w: s.width * zoom, h: s.height * zoom, wide: s.wide };
      }),
      this.places,
      zoom,
      room.width,
      16 * zoom,
      CARD_WIDTH * zoom,
    );
    const at = goal.kind === "fit" ? undefined : wrapped.places[known.indexOf(goal.project)];
    const whole = {
      width: wrapped.width + 2 * FLOOR_PAD,
      height: wrapped.height + 2 * FLOOR_PAD,
    };
    this.anchor = alignedRect(
      at === undefined ? { x: 0, y: 0 } : { x: at.x + FLOOR_PAD, y: at.y + FLOOR_PAD },
      view,
      whole,
    );
    this.goalTries += 1;
    if (settled || this.goalTries >= GOAL_TRIES) this.goal = null;
  }

  // What to keep in view for the followed token: its line, or the token when
  // the line is larger than the view. A token's place in its line is the
  // drawing's own (`this.tokenAt`) plus the line's padding and an estimate of
  // its header, since the header's height is not measured.
  followRect(lines, view) {
    const stood = this.tokenAt.get(this.following);
    const index = stood === undefined ? -1 : lines.known.indexOf(stood.project);
    if (index < 0) return this.anchor;
    const line = lines.places[index];
    if (line.w <= view.width && line.h <= view.height) return revealRect(line, view);
    const z = this.zoom;
    const margin = 40;
    return revealRect(
      {
        x: line.x + 8 * z + stood.x - margin,
        y: line.y + 32 * z + stood.y - margin,
        w: stood.size + 2 * margin,
        h: stood.size + 2 * margin,
      },
      view,
    );
  }

  // A reported point in drawn lengths (events are in window pixels).
  drawnPoint(point) {
    const k = windowZoom();
    return { x: point.x / k, y: point.y / k };
  }

  stopNavigating() {
    this.goal = null;
    this.following = null;
  }

  // A line was laid out: remember its size, and settle a pending goal on it.
  measured(project, size, cx) {
    const k = windowZoom();
    const next = { width: size.width / k, height: size.height / k, zoom: this.zoom };
    const last = this.lineSizes.get(project);
    if (
      last !== undefined &&
      last.zoom === next.zoom &&
      Math.abs(last.width - next.width) < 0.5 &&
      Math.abs(last.height - next.height) < 0.5
    )
      return;
    this.lineSizes.set(project, next);
    if (last !== undefined && last.zoom === next.zoom) this.pushFrom(project, cx);
    this.applyGoal();
    this.redraw();
  }

  productionTab(t) {
    const page = {
      view: this.production,
      failed: this.productionFailed,
      range: this.range,
      launcher: this.launcher,
      project: this.project,
      measure: this.measure,
      picked: this.picked,
    };
    const on = {
      range: (value, cx) => this.filter("range", value, cx),
      launcher: (value, cx) => this.filter("launcher", value, cx),
      project: (value, cx) => this.filter("project", value, cx),
      measure: (value, cx) => this.filter("measure", value, cx),
      toggle: (key, cx) => {
        this.picked = toggled(this.picked, key);
        cx.notify();
      },
    };
    return v_flex()
      .size_full()
      .bg(t.canvas)
      .text_color(t.foreground)
      .text_size(12)
      .child(this.topBar(t))
      .child(
        div()
          .flex_1()
          .min_h(0)
          .child(productionPage(t, page, on)),
      );
  }

  // The two-way switch between the floor and the production tab.
  tabSwitch(t) {
    return h_flex()
      .items_center()
      .children(
        TABS.map((tab) =>
          button(t, `tab-${tab}`, tab, (cx) => this.showTab(tab, cx), {
            kind: tab === this.tab ? "selected" : "plain",
          }).font_semibold(),
        ),
      );
  }

  topBar(t) {
    const f = this.factory;
    const live = this.connection === "live";
    const bar = h_flex()
      .gap(14)
      .px(12)
      .py(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.surface)
      .child(this.tabSwitch(t));
    if (f === null)
      return bar.child(
        div()
          .text_color(t.muted)
          .child(live ? "waiting for the first reading" : this.connection),
      );
    const state = f.dispatcher === null ? "no dispatcher" : f.dispatcher.state;
    const triage = this.triage();
    const meter = meterOf(f.power ?? null, f.availableMemory);
    return bar
      .child(
        div()
          .font_semibold()
          .text_color(state === "failed" ? t.blocked : state === "running" ? t.working : t.idle)
          .child(state),
      )
      .when(!live, (el) => el.child(div().text_color(t.blocked).child(this.connection)))
      .child(
        h_flex()
          .items_center()
          .child(this.groupButton(t, "need", `${triage.need.length} need you`, t.blocked))
          .child(this.groupButton(t, "working", `${triage.working.length} working`, t.working))
          .child(this.groupButton(t, "idle", `${triage.idle.length} idle`, t.idle)),
      )
      .child(
        chip(t, f.paused ? "resume" : "pause", "pause", (cx) =>
          this.run(
            cx,
            f.paused ? "PolicyResume" : "PolicyPause",
            {},
            f.paused ? "resumed" : "paused",
          ),
        ),
      )
      .child(
        chip(t, "say", "say", () => openSay(null, this.sayChoices())),
      )
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .child(div().child(`${f.running} running / ${f.slots} slots`))
          .child(
            chip(
              t,
              "−",
              "slots-down",
              (cx) =>
                f.slots > 1 &&
                this.run(cx, "PolicySlots", { count: f.slots - 1 }, `slots ${f.slots - 1}`),
            ),
          )
          .child(
            chip(t, "+", "slots-up", (cx) =>
              this.run(cx, "PolicySlots", { count: f.slots + 1 }, `slots ${f.slots + 1}`),
            ),
          ),
      )
      .when(meter !== null, (el) =>
        el.child(
          meterView(t, meter, f.power.machine.psi, (cx) => {
            this.sideTab = this.sideTab === "power" ? "info" : "power";
            cx.notify();
          }),
        ),
      )
      .when(meter === null && f.availableMemory !== null, (el) =>
        el.child(
          div()
            .text_color(t.muted)
            .child(`${(f.availableMemory / 2 ** 30).toFixed(1)} GiB free`),
        ),
      )
      .when(f.observedAt !== null, (el) =>
        el.child(
          div()
            .text_color(t.muted)
            .child(`read ${clock(f.observedAt)}`),
        ),
      )
      .child(chip(t, "tidy", "tidy", () => this.tidy()))
      .when(this.following !== null, (el) =>
        el.child(
          h_flex()
            .gap(4)
            .items_center()
            .child(div().text_color(t.accent).child(`following ${this.following}`))
            .child(chip(t, "stop", "follow-stop", (cx) => (this.stopNavigating(), cx.notify()))),
        ),
      )
      .child(div().flex_1())
      .children(f.meters.map((meter) => this.meter(t, meter)));
  }

  // A count in the top bar; a click filters the floor to its agents, and again clears.
  groupButton(t, group, label, colour) {
    return button(
      t,
      `group-${group}`,
      h_flex()
        .items_center()
        .gap(4)
        .child(div().size(6).rounded(3).bg(colour))
        .child(label),
      (cx) => this.toggleGroup(group, cx),
      { kind: this.group === group ? "selected" : "plain" },
    );
  }

  meter(t, meter) {
    const name = meter.plan === null ? meter.provider : `${meter.provider} [${meter.plan}]`;
    const row = h_flex()
      .id(`meter-${meter.provider}`)
      .gap(3)
      .items_center()
      .child(div().text_color(t.muted).child(meter.provider));
    if (meter.unreadable !== null)
      return row
        .tooltip(`${name}: ${meter.unreadable}`)
        .child(div().text_color(t.blocked).child("?"));
    return row
      .tooltip(
        `${name}\n${meter.windows.map((w) => `${w.window} ${Math.round(w.usedPercent)}%${w.resetsAt === null ? "" : `, resets ${clock(w.resetsAt)}`}`).join("\n")}`,
      )
      .children(
        meter.windows.map((w) =>
          div()
            .w(28)
            .h(6)
            .rounded(2)
            .bg(t.dim)
            .child(
              div()
                .h_full()
                .rounded(2)
                .w((28 * Math.min(100, w.usedPercent)) / 100)
                .bg(w.usedPercent >= 100 ? t.blocked : w.usedPercent >= 80 ? t.idle : t.working),
            ),
        ),
      );
  }

  floor(t) {
    const f = this.factory;
    if (f === null) return div();
    const floor = floorOf(f);
    const hands = this.handsNow(f);
    const tiles = hands.unplaced;
    this.scheduleSync();
    const open = this.openProjects();
    const place = ({ box, waitsFor = [] }, free) => {
      const chips = hands.byProject.get(box.project) ?? [];
      const spaceIds = hands.spaceIds.get(box.project) ?? [];
      return box.outside || this.isWide(box.project, open)
        ? this.line(t, { box, waitsFor }, chips, spaceIds, !free && this.expanded.has(box.project))
        : (this.cards.get(box.project) ?? div());
    };
    const boxes = [
      ...floor.lines,
      ...floor.idle.map((name) => ({ box: f.boxes.find((box) => box.project === name) })),
    ];
    // A card the operator placed stands where `places` says, in a layer at the
    // top of the floor; the others wrap below it. The card being dragged
    // floats above both.
    const z = this.zoom;
    const lifted = this.cardDrag.dragging() ? this.dragged?.project : undefined;
    const placed = boxes.filter(({ box }) => this.places.has(box.project) && box.project !== lifted);
    const wrapped = boxes.filter(({ box }) => !this.places.has(box.project) && box.project !== lifted);
    const layer = arrange(
      placed.flatMap(({ box }) => {
        const size = this.lineSizes.get(box.project);
        return size === undefined ? [] : [{ key: box.project, w: size.width, h: size.height }];
      }),
      this.places,
      z,
      0,
      16 * z,
      CARD_WIDTH * z,
    );
    return v_flex()
      .relative()
      .gap(16 * z)
      .when(placed.length > 0, (el) =>
        el.child(
          div()
            .relative()
            .w_full()
            .h(Math.max(0, layer.height))
            .children(
              placed.map((one) => {
                const at = this.places.get(one.box.project);
                return div().absolute().left(at.x * z).top(at.y * z).child(place(one, true));
              }),
            ),
        ),
      )
      .when(lifted !== undefined, (el) => this.draggedCard(el, t, boxes, place))
      .child(this.packed(wrapped, open, (one) => place(one, false)))
      .when(tiles.length > 0, (el) =>
        el.child(
          h_flex()
            .flex_wrap()
            .items_start()
            .gap(8 * this.zoom)
            .children(tiles.map((tile) => this.tile(t, tile))),
        ),
      );
  }

  // Whether a project shows as its full line (expanded, selected, focused, or
  // zoomed in past the cards) rather than a card. A full line is wider than a
  // column, so the floor packs it alone (`masonry`).
  // `open` is `openProjects()`, read once by the caller: finding the selected
  // token walks every token, too slow to repeat per project inside a render.
  isWide(project, open) {
    const box = this.factory?.boxes.find((one) => one.project === project);
    if (box === undefined || box.outside) return false;
    return detailOf(project, open, this.zoom) === "full";
  }

  // The projects shown as full lines whatever the zoom: expanded, holding the
  // selected token, or focused on the desk.
  openProjects() {
    return new Set([...this.expanded, this.selectedToken()?.project, this.desk.focus]);
  }

  // The unplaced cards in masonry columns, drawn from the same sizes and width
  // `arranged` packs them with, so what the floor shows is where it computes.
  // A card not measured yet counts as a card of no height until it is.
  packed(items, open, draw) {
    const z = this.zoom;
    const view = this.scroll.viewport_size();
    const sizes = items.map(({ box }) => {
      const size = this.lineSizes.get(box.project);
      const wide = this.isWide(box.project, open);
      return size === undefined
        ? { width: CARD_WIDTH * z, height: 0, wide }
        : { width: (size.width * z) / size.zoom, height: (size.height * z) / size.zoom, wide };
    });
    const { bands } = masonry(sizes, view.width - 2 * FLOOR_PAD, 16 * z, CARD_WIDTH * z);
    return v_flex()
      .gap(16 * z)
      .children(
        bands.map((band) =>
          band.wide !== undefined
            ? draw(items[band.wide])
            : h_flex()
                .items_start()
                .gap(16 * z)
                .children(
                  band.columns.map((column) =>
                    v_flex()
                      .flex_none()
                      .w(CARD_WIDTH * z)
                      .gap(16 * z)
                      .children(column.map((at) => draw(items[at]))),
                  ),
                ),
        ),
      );
  }

  // An idle project, or a space in no project: its name over its terminals.
  tile(t, { key, name, chips, project, folder, space, spaceIds = [space] }) {
    const z = this.zoom;
    return card(t, `tile-${key}`)
      .on_mouse_down("right", () => this.openSpaceMenu(name, project ?? null, folder, spaceIds))
      .flex()
      .flex_col()
      .flex_none()
      .gap(4 * z)
      .p(6 * z)
      .text_size(11 * z)
      .when(!this.isLit(...chips.map((chip) => chip.terminal)), (el) => el.opacity(DIM))
      .child(
        h_flex()
          .items_center()
          .gap(4 * z)
          .child(div().text_color(t.muted).child(name))
          .when(folder !== null, (el) =>
            el.child(this.starter(t, key, { project: project ?? name, folder, space })),
          ),
      )
      .when(chips.length > 0, (el) => el.child(this.handsOf(t, chips)));
  }

  // The terminals as the floor places them, read from herdr-app's live lists.
  handsNow(f) {
    return handsOf(
      f.boxes,
      spaces(),
      panes(),
      f.boxes.flatMap((box) => box.tokens.map((token) => token.terminal)),
      agents(),
    );
  }

  // Runs `syncCards` once, after the render that asked: herdr-app's live data
  // (agents, panes, theme) rebuilds only this view, and a retained card can be
  // updated from a task, never from a render.
  scheduleSync() {
    if (this.syncing || this.after === undefined) return;
    this.syncing = true;
    this.after(SYNC_MS, (cx) => {
      this.syncing = false;
      this.syncCards(cx);
    });
  }

  // Brings each project's retained card (`card-entity.js`) in line with the
  // floor: creates the missing, pushes props to a card whose props changed,
  // releases a card whose project left. Everything a card draws is in its
  // props (`cardPropsOf`), so a card re-renders exactly when one of them changes.
  // `cx` is a context legal for `cx.new`: init's, or a timer's.
  syncCards(cx) {
    const f = this.factory;
    if (f === null) return;
    const themeKey = JSON.stringify(theme());
    if (themeKey !== this.themeKey) {
      this.themeKey = themeKey;
      this.themed += 1;
    }
    const hands = this.handsNow(f);
    const findings = findingsOf(
      this.production,
      f.boxes.map((box) => ({
        project: box.project,
        drawing: this.desk.drawingOf(box.project),
        tokens: box.tokens,
      })),
      f.power ?? null,
    );
    const badges = this.badges();
    const now = Date.now();
    const wanted = new Map(
      f.boxes
        .filter((box) => !box.outside)
        .map((box) => [
          box.project,
          cardPropsOf({
            box,
            data: cardOf(box, this.production, f.power ?? null, findings, this.desk.drawingOf(box.project)),
            chips: hands.byProject.get(box.project) ?? [],
            spaceIds: hands.spaceIds.get(box.project) ?? [],
            isLit: this.lit === null ? null : (...ids) => this.isLit(...ids),
            mark: this.marks.lines.get(box.project) ?? null,
            lineBadge: badges?.lines.get(box.project) ?? null,
            badges: badges?.terminals ?? new Map(),
            glance: (terminal) => this.glanceOf(terminal, terminal),
            now,
            menu: this.menu?.key === box.project ? { agents: this.agents } : null,
            zoom: this.zoom,
            themed: this.themed,
          }),
        ]),
    );
    const moves = cardMoves(this.cardStamps, wanted);
    for (const project of moves.release) {
      this.cards.get(project)?.release();
      this.cards.delete(project);
    }
    for (const project of moves.create)
      this.cards.set(project, cx.new(this.cardClass, wanted.get(project)));
    for (const project of moves.update) this.cards.get(project).set_props(wanted.get(project));
    this.cardStamps = moves.stamps;
    // A card made now mounts at the next floor render.
    if (moves.create.length > 0) this.redraw();
  }

  // A project's summary card (`card.js`), the line's default look, drawn from
  // the props `syncCards` gave it.
  drawCard(t, props) {
    const project = props.project;
    const rootCx = this.floorCx;
    const draw = () => {
      this.setExpanded(project, true, rootCx);
      this.desk.select(project, null, rootCx);
    };
    return this.draggable(
      cardView(t, props.data, props.zoom, {
        on: {
          expand: () => this.setExpanded(project, true, rootCx),
          say: () => openSay(project, this.sayChoices()),
          draw,
        },
        parts: {
          measured: (size, cx) => this.measured(project, size, cx),
          menu: () => this.openSpaceMenu(project, project, props.directory, props.spaceIds),
          alert:
            props.mark === null
              ? null
              : this.alertIcon(t, `alert-line-${project}`, props.mark, draw)
                  .size(14 * props.zoom)
                  .text_size(10 * props.zoom),
          badge:
            props.lineBadge === null
              ? null
              : badgeView(t, props.lineBadge, `power-line-${project}`, 11 * props.zoom),
          starter:
            props.directory === null
              ? null
              : this.starter(t, project, {
                  project,
                  folder: props.directory,
                  space: props.spaceIds[0] ?? null,
                }),
          hands:
            props.chips.length > 0
              ? this.handsOf(t, props.chips, {
                  dimmed: new Set(props.dimmed),
                  badges: new Map(Object.entries(props.badges)),
                  preview: (terminal) => props.previews[terminal] ?? "",
                  age: (terminal) => props.ages[terminal] ?? "",
                })
              : null,
        },
        colour: colorOf,
        dim: props.dim,
      }),
      project,
    );
  }

  // `el` starts a drag of `project`'s card on a press. A press that moves only
  // a few pixels is a click, and nothing here reacts to it.
  draggable(el, project) {
    return el.on_mouse_down("left", (event, _cx) => this.pressCard(project, event));
  }

  // Where each measured card stands now, at zoom 1: `{ key, x, y, w, h }`, rounded.
  standing(view) {
    const { known, arranged } = this.arranged(view);
    const z = this.zoom;
    return known.map((project, at) => {
      const p = arranged.places[at];
      return {
        key: project,
        x: Math.round(p.x / z),
        y: Math.round(p.y / z),
        w: Math.round(p.w / z),
        h: Math.round(p.h / z),
      };
    });
  }

  pressCard(project, event) {
    const stood = this.standing(this.scroll.viewport_size()).find((rect) => rect.key === project);
    if (stood === undefined) return;
    this.dragged = { project, start: { x: stood.x, y: stood.y }, size: { w: stood.w, h: stood.h } };
    // The rectangle sits at the origin, so `floating()` is how far the pointer moved.
    this.cardDrag.press(project, this.drawnPoint(event.position), { x: 0, y: 0, width: 0, height: 0 }, () => []);
  }

  // The dragged card's place now, at zoom 1: where the pointer took it, and
  // that snapped to the grid.
  dragPlace() {
    const move = this.cardDrag.floating();
    if (move === null || this.dragged === null) return null;
    const { start } = this.dragged;
    const at = { x: start.x + move.x / this.zoom, y: start.y + move.y / this.zoom };
    return { at, snapped: { x: snap(at.x), y: snap(at.y) } };
  }

  // The dragged card floats under the pointer, with an outline where a drop
  // would put it.
  draggedCard(el, t, boxes, place) {
    const drag = this.dragPlace();
    const one = boxes.find(({ box }) => box.project === this.dragged?.project);
    if (drag === null || one === undefined) return el;
    const z = this.zoom;
    const { size } = this.dragged;
    return el
      .child(
        div()
          .absolute()
          .left(drag.snapped.x * z)
          .top(drag.snapped.y * z)
          .w(size.w * z)
          .h(size.h * z)
          .rounded(6)
          .border(2)
          .border_color(t.accent),
      )
      .child(div().absolute().left(drag.at.x * z).top(drag.at.y * z).opacity(0.9).child(place(one, true)));
  }

  // The drag ended: put the card on its snapped place, push the cards it
  // overlaps aside, and have foreman save every place that changed.
  dropCard(cx) {
    const dragged = this.dragged;
    const drag = this.dragPlace();
    this.cardDrag.released();
    this.dragged = null;
    cx.notify();
    if (dragged === null || drag === null) return;
    this.settle(dragged.project, drag.snapped, dragged.size);
  }

  // Sets `project`'s place and pushes the placed cards it overlaps aside.
  settle(project, place, size) {
    const rects = this.standing(this.scroll.viewport_size()).filter(
      (rect) => this.places.has(rect.key) && rect.key !== project,
    );
    const mover = { key: project, ...place, w: size.w, h: size.h };
    const moved = pushAside([...rects, mover], project);
    this.save([{ key: project, ...place }, ...moved]);
  }

  // A placed card's size changed (expanded, collapsed): it pushes the placed
  // cards it now overlaps. It keeps its own place.
  pushFrom(project, cx) {
    if (!this.places.has(project) || this.cardDrag.dragging()) return;
    const rects = this.standing(this.scroll.viewport_size()).filter((rect) => this.places.has(rect.key));
    const moved = pushAside(rects, project);
    if (moved.length > 0) this.save(moved);
    this.redraw();
  }

  // Keeps the places at once and has foreman save them; foreman's layout
  // stream then confirms them.
  save(cards) {
    for (const { key, x, y } of cards) this.places.set(key, { x, y });
    this.redraw();
    this.client
      .call("FloorPlace", { places: cards.map(({ key, x, y }) => ({ project: key, x, y })) })
      .catch((error) => console.error(`floor place: ${reasonOf(error)}`));
  }

  // A project with no blocks starts from one of the standard pipelines (`StartFrom`).
  starting(t, project) {
    return h_flex()
      .gap(6 * this.zoom)
      .items_center()
      .child(div().text_color(t.muted).child("no pipeline yet, start from"))
      .children(
        STANDARDS.map((standard) =>
          button(t, `start-from-${project}-${standard}`, standard, (cx) => {
            this.desk.select(project, null, cx);
            this.desk.change({ _tag: "StartFrom", standard }, cx);
          }),
        ),
      );
  }

  // Expanding a line is kept across reloads.
  setExpanded(project, on, cx) {
    if (on) this.expanded.add(project);
    else this.expanded.delete(project);
    localStorage.setItem("expanded", JSON.stringify([...this.expanded]));
    cx.notify();
  }

  // One project's production line: its name and trouble, the projects it
  // waits for, and its drawing with its tokens.
  line(t, { box, waitsFor }, chips, spaceIds, expanded = false) {
    const z = this.zoom;
    const counts = `${box.tokens.length} task${box.tokens.length === 1 ? "" : "s"}`;
    const trouble =
      box.stopped.length > 0
        ? "pipeline stopped"
        : box.unreachable !== null
          ? "tracker unreachable"
          : null;
    const drawing = this.desk.drawingOf(box.project);
    const definitionOpen = this.desk.lines.get(box.project)?.definition != null;
    const body = box.outside
      ? v_flex().children(
          box.holds.map((held) =>
            div().text_color(t.muted).child(`holds ${held.key} ${held.label}`),
          ),
        )
      : drawing === undefined
        ? div().text_color(t.muted).child("drawing…")
        : drawing.failed !== undefined
          ? div().text_color(t.blocked).child(drawing.failed)
          : drawing.blocks.length === 0
            ? this.starting(t, box.project)
            : projectDrawing(
              t,
              drawing,
              definitionOpen ? [] : box.tokens,
              {
                block: (block, tokens) =>
                  this.desk.blockView(
                    t,
                    box.project,
                    block,
                    tokens,
                    this.quotaBadge(t, box, block),
                  ),
                token: (token, x, y, size, wire) => {
                  this.tokenAt.set(token.key, { project: box.project, x, y, size });
                  return this.token(t, { token, x, y, size, wire });
                },
                over: this.desk.pluses(t, box.project, drawing),
              },
              z,
              this.production?.blocks.filter((block) => block.project === box.project) ?? [],
            );
    const tools = box.outside ? null : this.desk.tools(t, box.project);
    return card(t, `line-${box.project}`)
      .flex()
      .flex_col()
      .on_size_change((size, cx) => this.measured(box.project, size, cx))
      .flex_none()
      .when(expanded, (el) => el.w_full())
      .gap(6 * z)
      .p(8 * z)
      .when(trouble !== null, (el) => el.border_color(t.blocked))
      .when(box.outside, (el) => el.opacity(0.55))
      .when(
        !this.isLit(
          ...box.tokens.flatMap((token) => [token.key, token.terminal]),
          ...chips.map((chip) => chip.terminal),
        ),
        (el) => el.opacity(DIM),
      )
      .child(
        this.draggable(h_flex(), box.project)
          .on_mouse_down("right", () =>
            this.openSpaceMenu(box.project, box.project, box.directory, spaceIds),
          )
          .gap(10)
          .items_center()
          .text_size(12 * z)
          .child(div().font_semibold().child(box.project))
          .when(this.marks.lines.has(box.project), (el) =>
            el.child(
              this.alertIcon(
                t,
                `alert-line-${box.project}`,
                this.marks.lines.get(box.project),
                (cx) => this.desk.select(box.project, null, cx),
              )
                .size(14 * z)
                .text_size(10 * z),
            ),
          )
          .child(
            div()
              .text_color(trouble !== null ? t.blocked : t.muted)
              .child(trouble ?? (box.outside ? "no open space" : counts)),
          )
          .when(this.badges()?.lines.has(box.project), (el) =>
            el.child(
              badgeView(t, this.badges().lines.get(box.project), `power-line-${box.project}`, 11 * z),
            ),
          )
          .children(
            waitsFor.map((wait) =>
              div().text_color(t.blocked).child(`waits for ${wait.project} (${wait.count})`),
            ),
          )
          .when(box.directory !== null, (el) =>
            el.child(
              this.starter(t, box.project, {
                project: box.project,
                folder: box.directory,
                space: spaceIds[0] ?? null,
              }),
            ),
          )
          .when(chips.length > 0, (el) => el.child(this.handsOf(t, chips)))
          .when(expanded, (el) =>
            el.child(button(t, `collapse-${box.project}`, "collapse", (cx) => this.setExpanded(box.project, false, cx))),
          ),
      )
      .when(tools !== null, (el) => el.child(tools))
      .child(body);
  }

  // Ctrl+wheel and a pinch zoom the floor; a plain wheel scrolls it.
  zoomBy(delta, cx) {
    const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, this.zoom * (1 + delta)));
    this.stopNavigating();
    if (zoom === this.zoom) return;
    this.zoom = zoom;
    cx.notify();
  }

  // Where to draw a token now. A token that moved to a place on a wire rides
  // it: it is drawn at each waypoint of `ridePath` in turn, and GPUI slides it
  // straight to each. The ride ends at the live position, so a slot that
  // shifted meanwhile is not missed. A token that moves again drops its ride.
  ridePosition(token, x, y, wire) {
    const place = placeOf(token);
    const last = this.drawn.get(token.key);
    let ride = last?.ride;
    if (last !== undefined && last.place !== place) {
      ride = undefined;
      if (wire !== undefined) {
        const steps = ridePath(wire, [last.x, last.y], [x, y]);
        if (steps.length > 0) ride = { steps, at: 0 };
      }
    }
    const here = ride === undefined ? { x, y, ms: SLIDE_MS } : ride.steps[ride.at];
    const entry = { place, x: here.x, y: here.y, ride };
    this.drawn.set(token.key, entry);
    if (ride !== undefined && last?.ride !== ride) {
      this.after(here.ms, () => this.advanceRide(token.key, ride));
    }
    return here;
  }

  advanceRide(key, ride) {
    const entry = this.drawn.get(key);
    // The token left the floor, or moved again: this ride is not its ride.
    if (entry?.ride !== ride) return;
    ride.at += 1;
    if (ride.at >= ride.steps.length) entry.ride = undefined;
    else this.after(ride.steps[ride.at].ms, () => this.advanceRide(key, ride));
    this.redraw();
  }

  token(t, { token, x, y, size, wire }) {
    const here = this.ridePosition(token, x, y, wire);
    const selected = this.selected === token.key;
    const dim = !this.isLit(token.key, token.terminal);
    const pace = this.paceOfToken(token);
    const doing = this.doingOfToken(token);
    return div()
      .id(`token-${token.key}`)
      .absolute()
      .left(here.x)
      .top(here.y)
      .w(size)
      .h(size)
      .rounded(3)
      .bg(colorOf(t, token.state))
      .border(selected ? 2 : 1)
      .border_color(selected ? t.accent : t.canvas)
      .transition("left", here.ms)
      .transition("top", here.ms)
      .when(token.state === "running" && !dim, (el) =>
        el.loop("opacity", { from: 0.55, to: 1, period: 1400 }),
      )
      .when(dim, (el) => el.opacity(DIM))
      .when(this.marks.tasks.has(token.key), (el) =>
        el.child(
          this.alertIcon(t, `alert-${token.key}`, this.marks.tasks.get(token.key), (cx) => {
            this.selected = token.key;
            this.armed = null;
            cx.notify();
          })
            .absolute()
            .top(-size * 0.3)
            .right(-size * 0.3)
            .size(Math.max(8, size * 0.7)),
        ),
      )
      .when(pace?.fraction != null, (el) =>
        // The progress bar: the share of the step's median time spent, along the token's foot.
        el.child(
          div()
            .absolute()
            .left(0)
            .bottom(0)
            .h(Math.max(2, size * 0.2))
            .w(size * pace.fraction)
            .bg(t.foreground),
        ),
      )
      .when(this.badges()?.tasks.has(token.key), (el) =>
        el.child(
          badgeView(t, this.badges().tasks.get(token.key), `power-${token.key}`, 8)
            .absolute()
            .top(size + 1)
            .left(0)
            .whitespace_nowrap(),
        ),
      )
      .cursor_pointer()
      .hover((s) => s.border_color(t.accent))
      .on_mouse_down("right", () => this.openMenu(token.key, tokenMenu(token, this.client.url)))
      .tooltip(
        `${token.key}  ${token.label}\n${token.state}${token.node === null ? "" : ` at ${token.node}`}${doing === "" ? "" : `\n${doing}`}${pace === null ? "" : `\n${paceText(pace)}`}${token.terminal === null ? "" : "\ndouble-click: its agent's terminal"}${this.askOf(token.terminal) === undefined ? "" : `\nasks: ${this.askOf(token.terminal).ask.question}`}${this.glanceOf(token.key, token.terminal) !== "" ? `\n\n${this.glanceOf(token.key, token.terminal)}` : ""}`,
      )
      .on_hover((hovered) => {
        if (hovered && token.terminal !== null) {
          this.readScreen(token, GLANCE_LINES, "glance");
          this.readHistory(token.terminal);
        }
      })
      .on_click((event, cx) => {
        // The first click of a double-click already selected the token.
        if (event.click_count === 2) {
          if (token.terminal !== null) this.showAgent(token);
          return;
        }
        this.selected = selected ? null : token.key;
        this.armed = null;
        cx.notify();
      });
  }

  // A small round "!" for the alerts that mark one token or line. Its tooltip
  // gives each reason; a click runs `onClick` and goes no further, so a token's
  // own click does not also fire.
  alertIcon(t, id, alerts, onClick) {
    return div()
      .id(id)
      .flex_none()
      .rounded(99)
      .bg(t.blocked)
      .text_color(t.canvas)
      .font_semibold()
      .text_size(9)
      .cursor_pointer()
      .hover((s) => s.bg(fade(t.blocked, 0.75)))
      .flex()
      .items_center()
      .justify_center()
      .tooltip(
        alerts.map((a) => (a.detail === null ? a.text : `${a.text}\n${a.detail}`)).join("\n\n"),
      )
      .on_click((_event, cx) => {
        cx.stop_propagation();
        onClick(cx);
      })
      .child("!");
  }

  // A small "quota" tag on the corner of an agent block that cannot run now
  // because every seat it may use is on a spent account. The tooltip names the
  // accounts. Null for any other block.
  quotaBadge(t, box, block) {
    const accounts = starvedAt(box.starved, block);
    if (accounts.length === 0) return null;
    return div()
      .id(`quota-${box.project}-${block.id}`)
      .absolute()
      .top(-5 * this.zoom)
      .right(-5 * this.zoom)
      .px(3)
      .rounded(99)
      .bg(t.blocked)
      .text_color(t.canvas)
      .font_semibold()
      .text_size(8 * this.zoom)
      .tooltip(`out of quota: ${accounts.join(", ")}`)
      .child("quota");
  }

  // The side panel floats over the floor's top right corner, only as tall as
  // what it shows, so the floor runs under it to the pane's edge instead of
  // stopping at a column that is mostly empty. Past the floor's height it
  // scrolls.
  side(t) {
    if (this.sideHiddenWith !== null && this.sideHiddenWith === this.selectionKey()) return this.sideButton(t);
    const inspector = this.inspector(t);
    const room = this.scroll.viewport_size().height - 2 * SIDE_MARGIN;
    const panel = v_flex()
      .id("side")
      .absolute()
      .top(SIDE_MARGIN)
      .right(SIDE_MARGIN)
      .w(inspector === null ? 320 : 420)
      .when(room > 0, (el) => el.max_h(room))
      .overflow_y_scroll()
      .rounded(8)
      .border(1)
      .border_color(t.border)
      .bg(t.surface)
      .p(10)
      .gap(10);
    const f = this.factory;
    if (f === null) return panel;
    const needs = this.needsYou();
    const token = this.selectedToken();
    const power = f.power ?? null;
    return panel
      .when(this.flash !== null, (el) =>
        el.child(
          div()
            .text_color(this.flash?.failed ? t.blocked : t.done)
            .child(this.flash?.text ?? ""),
        ),
      )
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .when(power !== null, (el) =>
            el.child(
              picker(t, "panel", SIDE_TABS, this.sideTab, (tab, cx) => {
                this.sideTab = tab;
                cx.notify();
              }),
            ),
          )
          .child(div().flex_1())
          .child(button(t, "side-hide", "hide", (cx) => this.showSide(false, cx))),
      )
      .when(power !== null && this.sideTab === "power", (el) =>
        el.child(
          powerPanel(t, panelOf(power, Date.now()), power, { level: this.powerLevel, armed: this.armed }, {
            level: (index, cx) => {
              this.powerLevel = index;
              cx.notify();
            },
            end: (leftover, cx) => this.endLeftover(leftover, cx),
          }),
        ),
      )
      .when(this.sideTab === "info" || power === null, (el) =>
        el.child(this.sideInfo(t, inspector, needs, token)),
      );
  }

  // The hidden side panel: one button in its corner that shows it again, with
  // the count of what needs the operator and the last action's result.
  sideButton(t) {
    const needs = this.factory === null ? 0 : this.needsYou().count;
    const label = needs === 0 ? "panel" : `panel · needs you ${needs}`;
    return h_flex()
      .absolute()
      .top(SIDE_MARGIN)
      .right(SIDE_MARGIN)
      .items_center()
      .gap(6)
      .when(this.flash !== null, (el) =>
        el.child(
          div()
            .px(6)
            .rounded(4)
            .bg(t.surface)
            .text_color(this.flash?.failed ? t.blocked : t.done)
            .child(this.flash?.text ?? ""),
        ),
      )
      .child(button(t, "side-show", label, (cx) => this.showSide(true, cx), { kind: needs === 0 ? "plain" : "danger" }));
  }

  showSide(shown, cx) {
    this.sideHiddenWith = shown ? null : this.selectionKey();
    localStorage.setItem("side", shown ? "open" : "hidden");
    cx.notify();
  }

  // What is selected on the floor: a token and a pipeline block.
  selectionKey() {
    return `${this.selected ?? ""} ${this.desk?.selected ?? ""}`;
  }

  sideInfo(t, inspector, needs, token) {
    return v_flex()
      .gap(10)
      .when(inspector !== null, (el) => el.child(inspector))
      .when(token !== undefined, (el) => el.child(this.detail(t, token)))
      .children(token === undefined ? [] : this.askCard(t, token.terminal, token.label))
      .child(this.findings(t))
      .child(
        div()
          .font_semibold()
          .child(needs.count === 0 ? "nothing needs you" : `needs you (${needs.count})`),
      )
      .children(
        needs.agents.map((agent) =>
          v_flex().gap(4).child(row(t, `needs-${agent.terminal}`, () =>
            showTerminal({ terminal: agent.terminal, title: agent.title, status: "blocked" }),
          )
            .flex()
            .flex_col()
            .gap(2)
            .p(6)
            .rounded(4)
            .border_l(2)
            .border_color(t.blocked)
            .tooltip("Show this terminal")
            .child(div().child(`${agent.program}: ${agent.title}`))
            .child(div().text_color(t.muted).text_size(11).child(agent.space)))
            .children(this.askCard(t, agent.terminal, agent.title)),
        ),
      )
      .children(
        needs.alerts.map((alert, index) =>
          card(t, null)
            .flex()
            .flex_col()
            .gap(4)
            .p(8)
            .child(div().child(alert.text))
            .when(alert.detail !== null, (el) =>
              el.child(div().text_color(t.muted).text_size(11).child(alert.detail)),
            )
            .when(alert.key !== null && alert.actions.length > 0, (el) =>
              el.child(this.actions(t, `alert-${index}`, alert.key, alert.actions)),
            ),
        ),
      );
  }

  // What the production numbers say (`findings.js`), one line each; a click
  // selects the block the finding is about. Empty while there is nothing to say.
  findings(t) {
    const lines = this.factory.boxes.map((box) => ({
      project: box.project,
      drawing: this.desk.drawingOf(box.project),
      tokens: box.tokens,
    }));
    const found = findingsOf(this.production, lines, this.factory.power ?? null);
    return v_flex()
      .gap(4)
      .when(found.length > 0, (el) => el.child(div().font_semibold().child("findings")))
      .children(
        found.map((finding, index) => {
          const toPower = finding.kind === "hog" || finding.kind === "leftover";
          const onClick = toPower
            ? (_event, cx) => {
                this.sideTab = "power";
                cx.notify();
              }
            : finding.block !== undefined
              ? (_event, cx) => this.desk.select(finding.project, finding.block, cx)
              : undefined;
          return card(t, `finding-${index}`, { onClick })
            .p(6)
            .text_size(11)
            .text_color(t.muted)
            .child(findingText(finding));
        }),
      );
  }

  // The selected block's settings, with the tasks standing at it.
  inspector(t) {
    const desk = this.desk;
    if (desk.selected === null || desk.shown === null) return null;
    const box = this.factory?.boxes.find((one) => one.project === desk.focus);
    const tokens =
      desk.definition !== null || box === undefined
        ? []
        : (tokensByBlock(desk.view().drawing, box.tokens).get(desk.selected) ?? []);
    return desk.inspector(t, tokens);
  }

  detail(t, token) {
    return card(t, null, { selected: true })
      .flex()
      .flex_col()
      .gap(4)
      .p(8)
      .child(div().font_semibold().child(`${token.key}  ${token.label}`))
      .child(
        div()
          .text_color(t.muted)
          .child(
            `${token.project} · ${LANE_NAMES[token.lane]} · ${token.state}${token.node === null ? "" : ` at ${token.node}`}`,
          ),
      )
      .when(this.doingOfToken(token) !== "", (el) =>
        el.child(div().child(this.doingOfToken(token))),
      )
      .when(this.paceOfToken(token) !== null, (el) =>
        el.child(div().text_color(t.muted).child(paceText(this.paceOfToken(token)))),
      )
      .children(
        token.waitsFor.map((blocker) =>
          div()
            .text_color(t.muted)
            .child(
              `waits for ${blocker.key} (${blocker.project}, ${blocker.status}) ${blocker.label}`,
            ),
        ),
      )
      .when(token.terminal !== null, (el) =>
        el.child(
          h_flex()
            .gap(6)
            .child(chip(t, "agent", `token-${token.key}-agent`, () => this.showAgent(token)))
            .when(placementOf(layoutOptions()) !== "window", (el) =>
              el.child(chip(t, "window", `token-${token.key}-window`, () => this.undock(token))),
            ),
        ),
      )
      .when(token.terminal !== null && this.peek?.key === token.key && this.peek.text !== "", (el) =>
        el.child(
          div()
            .font_family("monospace")
            .text_size(10)
            .text_color(t.muted)
            .p(4)
            .rounded(3)
            .bg(t.canvas)
            .child(this.peek.text),
        ),
      )
      .when(token.actions.length > 0, (el) =>
        el.child(this.actions(t, `token-${token.key}`, token.key, token.actions)),
      );
  }

  actions(t, id, key, names) {
    return h_flex()
      .flex_wrap()
      .gap(4)
      .when(verbsOf(names).accept !== null, (el) =>
        el.child(chip(t, "evidence", `${id}-evidence`, () => this.showEvidence(key, names))),
      )
      .children(
        choicesOf(names).map((choice) => {
          const armed = this.armed === `${key}:${choice.label}`;
          return chip(
            t,
            armed ? `${choice.label}?` : choice.label,
            `${id}-${choice.label}`,
            (cx) => {
              if (choice.confirm && !armed) {
                this.armed = `${key}:${choice.label}`;
                cx.notify();
                return;
              }
              this.armed = null;
              this.run(
                cx,
                "TaskAction",
                { id: key, action: choice.action },
                `${choice.label} ${key}`,
              );
            },
            { kind: choice.confirm ? "danger" : "plain", armed },
          );
        }),
      );
  }

  // Opens the accept card (`evidence-view.js`) of the task `key`.
  showEvidence(key, actions) {
    const token = this.factory.boxes.flatMap((box) => box.tokens).find((one) => one.key === key);
    openEvidence({ key, label: token?.label ?? "", actions }, this.client.url);
  }

  // Sends one call, and shows what came of it in the side panel.
  run(cx, tag, payload, done) {
    cx.spawn(async (cx) => {
      try {
        await this.client.call(tag, payload);
        this.flash = { text: done, failed: false };
      } catch (error) {
        this.flash = { text: `${done}: ${reasonOf(error)}`, failed: true };
      }
      cx.notify();
    });
  }
}

const savedExpanded = () => {
  try {
    const saved = JSON.parse(localStorage.getItem("expanded") ?? "[]");
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    // A damaged store counts as empty.
    return new Set();
  }
};

// Lines in floor order, then the idle projects, which draw as cards after them.
const cardOrder = (floor) => [...floor.lines.map((line) => line.box.project), ...floor.idle];

const colorOf = (t, state) => {
  switch (state) {
    case "running":
      return t.working;
    case "blocked":
      return t.blocked;
    case "landed":
    case "ended":
      return t.done;
    case "parked":
    case "gone":
    case "idle":
      return t.idle;
    default:
      return t.muted;
  }
};

const clock = (iso) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
};
