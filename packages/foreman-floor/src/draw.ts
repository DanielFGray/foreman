/**
 * Draws a floor in an element and moves the camera over it. The floor is one
 * layer that a single CSS transform moves, so a frame of a drag or a zoom
 * costs the same however much stands on it. Terminals start and stop only
 * when the camera rests.
 */
import { Option } from "effect";
import type { TerminalCard } from "trellis/panels/dom";
import { stallText } from "foreman/floor-view";
import {
  type Camera,
  dragged,
  fitted,
  MAX_ZOOM,
  tiltAt,
  transformOf,
  type Vec,
  zoomedAt,
} from "./camera.ts";
import type { Floor, FloorTask } from "./contract.ts";
import { countText, stagesOf, tasksAt } from "./floor-state.ts";
import { CARD, extentOf, liveCards, placeCards, type PlacedCard, riseOf } from "./placement.ts";

export interface FloorHost {
  readonly terminal: TerminalCard;
  /** The person picks another project. */
  readonly pick: (project: string) => void;
  readonly camera: {
    readonly read: () => Option.Option<Camera>;
    readonly write: (camera: Camera) => void;
  };
}

/** How long the camera must rest before terminals start and stop. */
const REST_MS = 150;
/** Pixels a press must move to be a drag and not a click. */
const DRAG_FROM = 4;
/** Tasks a block names on the floor; a click on the block lists all of them. */
const NAMED = 3;
const SVG = "http://www.w3.org/2000/svg";

export const drawFloor = (element: HTMLElement, host: FloorHost) => {
  const over = new AbortController();
  const { signal } = over;
  const root = make("div", "foreman-floor");
  const view = make("div", "floor-view");
  view.tabIndex = 0;
  view.ariaLabel = "Floor: drag to move, turn the wheel to zoom";
  const world = make("div", "floor-world");
  const line = make("div", "floor-line");
  const cardLayer = make("div", "floor-cards");
  const strip = make("div", "floor-strip");
  const note = make("p", "floor-note");
  note.textContent = "connecting…";
  const list = make("div", "floor-list");
  list.hidden = true;
  const picker = make("select", "floor-picker");
  picker.ariaLabel = "Project";
  picker.addEventListener("change", () => host.pick(picker.value), { signal });
  const stalls = make("div", "floor-stalls");
  strip.append(
    picker,
    button("−", "Zoom out", () => zoomBy(1 / 1.4)),
    button("+", "Zoom in", () => zoomBy(1.4)),
    button("fit", "Show all of the floor", () => look(home())),
    stalls,
  );
  world.append(line, cardLayer);
  view.append(world);
  root.append(strip, note, view, list);
  element.append(root);

  let camera: Camera = Option.getOrElse(host.camera.read(), () => ({
    at: { x: 0, y: 0 },
    zoom: 1,
  }));
  /** Whether the camera stands where a person or a past visit left it. */
  let placed = Option.isSome(host.camera.read());
  let shown = Option.none<Floor>();
  let listed = Option.none<string>();
  let cards: ReadonlyArray<PlacedCard> = [];
  const cardViews = new Map<string, ReturnType<typeof drawCard>>();
  let pane: Vec = { x: view.clientWidth, y: view.clientHeight };

  // CAMERA

  const home = () =>
    Option.match(shown, {
      onNone: () => camera,
      onSome: (floor) => fitted(extentOf(floor, cards), pane),
    });
  let frame = 0;
  let rest = 0;
  const look = (next: Camera) => {
    camera = next;
    placed = true;
    host.camera.write(camera);
    if (!world.classList.contains("moving")) world.classList.add("moving");
    clearTimeout(rest);
    rest = window.setTimeout(settle, REST_MS);
    if (frame === 0) frame = requestAnimationFrame(move);
  };
  const move = () => {
    frame = 0;
    world.classList.toggle("tilted", tiltAt(camera.zoom) > 0);
    world.style.transform = transformOf(camera);
  };
  // At rest the browser draws the floor again at its size on the screen, sharp.
  const settle = () => {
    world.classList.remove("moving");
    const live = new Set([...cardViews].filter(([, card]) => card.isLive()).map(([key]) => key));
    const wanted = liveCards(cards, camera, pane, live);
    for (const [address, card] of cardViews) card.run(wanted.has(address) || card.isFocused());
  };
  const zoomBy = (by: number, at: Vec = { x: 0, y: 0 }) =>
    look(zoomedAt(camera, camera.zoom * by, at));
  const fromMiddle = ({ clientX, clientY }: MouseEvent): Vec => {
    const box = view.getBoundingClientRect();
    return { x: clientX - box.x - box.width / 2, y: clientY - box.y - box.height / 2 };
  };

  // A terminal that has the keyboard also has the wheel and the pointer.
  // Everywhere else they are the camera's, so the floor hears them first.
  const isTerminals = (target: EventTarget | null) =>
    [...cardViews.values()].some((card) => card.isFocused() && card.holds(target));
  view.addEventListener(
    "wheel",
    (event) => {
      if (isTerminals(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      const lines =
        event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY / 100 : event.deltaY / 3;
      zoomBy(Math.exp(-lines * (event.ctrlKey ? 1 : 0.2)), fromMiddle(event));
    },
    { capture: true, passive: false, signal },
  );
  const pointers = new Map<number, Vec>();
  let isDragging = false;
  view.addEventListener(
    "pointerdown",
    (event) => {
      if (isTerminals(event.target) || (event.pointerType === "mouse" && event.button !== 0))
        return;
      if (pointers.size === 0) isDragging = false;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    },
    { capture: true, signal },
  );
  view.addEventListener(
    "pointermove",
    (event) => {
      const last = pointers.get(event.pointerId);
      if (last === undefined) return;
      const now = { x: event.clientX, y: event.clientY };
      const by = { x: now.x - last.x, y: now.y - last.y };
      if (!isDragging && Math.hypot(by.x, by.y) < DRAG_FROM) return;
      if (!isDragging) {
        isDragging = true;
        view.setPointerCapture(event.pointerId);
      }
      pointers.set(event.pointerId, now);
      const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
      if (other === undefined) return look(dragged(camera, by));
      // Two fingers: each moves the floor by half, and their distance is the zoom.
      const spread = (from: Vec) => Math.max(1, Math.hypot(from.x - other.x, from.y - other.y));
      look(
        zoomedAt(
          dragged(camera, { x: by.x / 2, y: by.y / 2 }),
          (camera.zoom * spread(now)) / spread(last),
          fromMiddle(event),
        ),
      );
    },
    { capture: true, signal },
  );
  for (const end of ["pointerup", "pointercancel"] as const)
    view.addEventListener(end, (event) => pointers.delete(event.pointerId), {
      capture: true,
      signal,
    });
  // A terminal takes the keyboard at the press. A press on one that does not have it can be the
  // start of a drag, so the floor keeps the press and gives the keyboard at the click.
  for (const name of ["mousedown", "mousemove", "mouseup"] as const)
    view.addEventListener(
      name,
      (event) => {
        if (isTerminals(event.target)) return;
        event.stopPropagation();
        if (name === "mousedown" && !isButton(event.target)) {
          event.preventDefault();
          view.focus({ preventScroll: true });
        }
      },
      { capture: true, signal },
    );
  view.addEventListener(
    "click",
    (event) => {
      if (isTerminals(event.target)) return;
      if (isDragging) return event.stopPropagation();
      for (const card of cardViews.values()) if (card.holds(event.target)) card.focus();
    },
    { capture: true, signal },
  );
  view.addEventListener(
    "dblclick",
    (event) => {
      const card = cards.find(({ address }) => cardViews.get(address)?.holds(event.target));
      look(card === undefined ? home() : fitted(card.rect, pane, MAX_ZOOM));
    },
    { signal },
  );
  view.addEventListener(
    "keydown",
    (event) => {
      if (event.target !== view) return;
      const step = 80;
      const moves = new Map<string, () => void>([
        ["+", () => zoomBy(1.4)],
        ["=", () => zoomBy(1.4)],
        ["-", () => zoomBy(1 / 1.4)],
        ["0", () => look(home())],
        ["ArrowLeft", () => look(dragged(camera, { x: step, y: 0 }))],
        ["ArrowRight", () => look(dragged(camera, { x: -step, y: 0 }))],
        ["ArrowUp", () => look(dragged(camera, { x: 0, y: step }))],
        ["ArrowDown", () => look(dragged(camera, { x: 0, y: -step }))],
      ]);
      const act = moves.get(event.key);
      if (act === undefined || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      act();
    },
    { signal },
  );

  // WHAT STANDS ON THE FLOOR

  const drawList = () => {
    const found = Option.flatMap(shown, (floor) =>
      Option.map(listed, (block) => ({ block, tasks: tasksAt(floor, block) })),
    );
    list.hidden = Option.isNone(found);
    Option.map(found, ({ block, tasks }) => {
      const head = make("header");
      head.append(
        `${block}: ${countText(tasks) || "no tasks"}`,
        button("×", "Close the list", () => pickBlock(Option.none())),
      );
      const rows = make("ul");
      rows.append(
        ...tasks.map((task) => {
          const row = make("li", `state-${task.state}`);
          row.append(make("code", "", task.key), ` ${task.state} `, task.label);
          return row;
        }),
      );
      const top = list.scrollTop;
      list.replaceChildren(head, rows);
      list.scrollTop = top;
    });
  };
  const pickBlock = (block: Option.Option<string>) => {
    listed = block;
    drawList();
  };

  const drawCards = () => {
    const gone = new Set(cardViews.keys());
    for (const card of cards) {
      gone.delete(card.address);
      const existing = cardViews.get(card.address);
      const at = existing ?? drawCard(card.address, host.terminal);
      if (existing === undefined) {
        cardViews.set(card.address, at);
        cardLayer.append(at.element);
      }
      at.place(card);
    }
    for (const address of gone) {
      cardViews.get(address)?.dispose();
      cardViews.delete(address);
    }
  };

  const sized = new ResizeObserver(() => {
    pane = { x: view.clientWidth, y: view.clientHeight };
    if (placed) settle();
    else rehome();
  });
  sized.observe(view);
  const rehome = () => {
    if (Option.isNone(shown) || pane.x === 0) return;
    camera = home();
    move();
    settle();
  };
  move();

  return {
    /** Draws the floor as it is now; what did not change keeps its element, its terminal and its keyboard. */
    floor: (floor: Floor) => {
      shown = Option.some(floor);
      cards = placeCards(floor);
      line.replaceChildren(
        wires(floor, cards),
        ...floor.blocks.map((block) =>
          blockView(floor, block, () => pickBlock(Option.some(block.id))),
        ),
      );
      stalls.replaceChildren(...stallViews(floor));
      drawCards();
      drawList();
      if (placed) settle();
      else rehome();
    },
    projects: (names: ReadonlyArray<string>, project: string) => {
      const options = names.includes(project) ? names : [project, ...names];
      picker.replaceChildren(
        ...options.map((name) => {
          const option = make("option", "", name);
          option.selected = name === project;
          return option;
        }),
      );
    },
    note: (text: string) => {
      note.textContent = text;
    },
    dispose: () => {
      over.abort();
      sized.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(rest);
      for (const card of cardViews.values()) card.dispose();
      root.remove();
    },
  };
};

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, name = "", text = "") => {
  const element = document.createElement(tag);
  if (name !== "") element.className = name;
  if (text !== "") element.textContent = text;
  return element;
};

const button = (text: string, title: string, act: () => void) => {
  const element = make("button", "", text);
  element.type = "button";
  element.title = title;
  element.ariaLabel = title;
  element.addEventListener("click", act);
  return element;
};

const isButton = (target: EventTarget | null) =>
  target instanceof Element && target.closest("button") !== null;

const place = (element: HTMLElement, { x, y, w, h }: Floor["region"]) =>
  Object.assign(element.style, {
    left: `${x}px`,
    top: `${y}px`,
    width: `${w}px`,
    height: `${h}px`,
  });

const blockView = (floor: Floor, { id, kind, rect }: Floor["blocks"][number], open: () => void) => {
  const tasks = tasksAt(floor, id);
  const element = make("div", `floor-block state-${tasks[0]?.state ?? "empty"}`);
  element.dataset.block = id;
  place(element, rect);
  element.style.setProperty("--rise", `${riseOf(tasks.length)}px`);
  const roof = button("", `${id}: ${countText(tasks) || "no tasks"}`, open);
  roof.className = "floor-roof";
  roof.append(make("span", "floor-kind", kind));
  if (tasks.length > 0) roof.append(make("span", "floor-count", `${tasks.length}`));
  element.append(make("i", "floor-wall south"), make("i", "floor-wall east"), roof);
  if (tasks.length > 0) {
    const named = make("div", "floor-tasks");
    named.append(...tasks.slice(0, NAMED).map(taskView));
    if (tasks.length > NAMED) named.append(make("span", "floor-more", `+${tasks.length - NAMED}`));
    element.append(named);
  }
  return element;
};

const taskView = ({ key, label, state }: FloorTask) => {
  const element = make("span", `floor-task state-${state}`, label);
  element.title = `${key} ${state}: ${label}`;
  return element;
};

/** The way between blocks, and from each block to its cards. */
const wires = ({ wires: lines }: Floor, cards: ReadonlyArray<PlacedCard>) => {
  const svg = document.createElementNS(SVG, "svg");
  svg.classList.add("floor-wires");
  const path = (points: ReadonlyArray<readonly [number, number]>, name: string) => {
    const element = document.createElementNS(SVG, "polyline");
    element.setAttribute("points", points.map(([x, y]) => `${x},${y}`).join(" "));
    element.setAttribute("class", name);
    return element;
  };
  svg.append(
    ...lines.map(({ points, back }) => path(points, back ? "back" : "")),
    ...cards.map(({ from, rect }) =>
      path(
        [
          [from.x, from.y],
          [from.x, rect.y - 24],
          [rect.x + rect.w / 2, rect.y - 24],
          [rect.x + rect.w / 2, rect.y],
        ],
        "to-card",
      ),
    ),
  );
  return svg;
};

const stallViews = (floor: Floor) => [
  ...floor.slots.map(({ task, stall }, index) =>
    stallView(`slot ${index + 1}`, stall._tag, task ?? stallText(stall, clock)),
  ),
  ...stagesOf(floor).map(([stage, stall]) => stallView(stage, stall._tag, stallText(stall, clock))),
];

const stallView = (name: string, tag: string, text: string) => {
  const element = make("span", `floor-stall stall-${tag}`);
  element.title = `${name}: ${text}`;
  element.append(make("b", "", name), ` ${text}`);
  return element;
};

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** One agent's card. Its terminal is the program's own, drawn at the terminal's size and scaled to the card. */
const drawCard = (address: string, terminal: TerminalCard) => {
  const element = make("article", "floor-card");
  const title = make("header");
  const screen = make("div", "floor-screen");
  screen.style.height = `${CARD.h - CARD.title}px`;
  element.append(title, screen);
  let live = Option.none<ReturnType<TerminalCard>>();
  const fit = new ResizeObserver(() =>
    Option.map(live, ({ element: { offsetWidth, offsetHeight, style } }) => {
      if (offsetWidth === 0 || offsetHeight === 0) return;
      style.transform = `scale(${Math.min(screen.clientWidth / offsetWidth, screen.clientHeight / offsetHeight)})`;
    }),
  );
  const run = (wanted: boolean) => {
    if (wanted === Option.isSome(live)) return;
    fit.disconnect();
    Option.map(live, ({ dispose }) => dispose());
    live = wanted ? Option.some(terminal(address)) : Option.none();
    screen.replaceChildren(...Option.toArray(Option.map(live, (card) => card.element)));
    Option.map(live, (card) => fit.observe(card.element));
    element.classList.toggle("live", wanted);
  };
  return {
    element,
    run,
    isLive: () => Option.isSome(live),
    isFocused: () => element.contains(document.activeElement),
    focus: () => element.querySelector("textarea")?.focus({ preventScroll: true }),
    holds: (target: EventTarget | null) => target instanceof Node && element.contains(target),
    place: ({ rect, task }: PlacedCard) => {
      place(element, rect);
      title.textContent = `${task.label}`;
      title.title = `${task.key} ${task.state} in ${address}`;
      element.dataset.state = task.state;
    },
    dispose: () => {
      run(false);
      element.remove();
    },
  };
};
