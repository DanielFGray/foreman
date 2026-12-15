/**
 * The web renderer of the plugin tag vocabulary (`packages/foreman-plugins/src/vocabulary.ts`).
 * It applies a view's wire ops to the DOM and reports each event back to the
 * plugin host, so the Factory page draws a HUD plugin as the canvas does.
 *
 * Every tag of the vocabulary has a painter in `painters`; the test in
 * `web-renderer.test.ts` checks the two sets are equal. A tag's look is the
 * page's: a plugin names parts and colour roles, and the stylesheet paints
 * them (the `role-<name>` classes), so no plugin sends a size or a colour.
 */
import type { Op } from "foreman-plugins/contract";
import { layoutTags, leafTags, textParents, type TagName } from "foreman-plugins/vocabulary";

/** Reports an event on a node to the plugin host: the node id, the event name and its payload. */
export type Emit = (node: number, event: string, payload: Record<string, unknown>) => void;

/** The card the page draws for an hc terminal: a `terminal` element shows it until it is removed. */
export type TerminalCard = (address: string) => {
  readonly element: HTMLElement;
  readonly dispose: () => void;
};

type Drawn = HTMLElement | SVGElement | Text;

interface Node {
  readonly id: number;
  readonly tag: TagName | null;
  readonly element: Drawn;
  /** The node that holds this one, set by its `Insert`; null until it is inserted. */
  parent: number | null;
  /** Undoes the document listeners the node installed for its events. */
  undo: Array<() => void>;
  /** Frees what the node holds for its lifetime (a terminal's card), when the node is removed. */
  release: Array<() => void>;
}

/** A tag's element, and how its props and events reach the DOM. */
interface Painter {
  readonly make: () => Drawn;
  readonly prop?: (node: Node, name: string, value: unknown, host: WebRenderer) => void;
  readonly listen?: (node: Node, event: string, host: WebRenderer) => void;
}

const html = (element: Drawn) => element as HTMLElement;

/** Sets the node's colour role: a `role-<name>` class, replacing the last one. */
const setRole = (element: Element, role: unknown) => {
  const stale = Array.from(element.classList).filter((name) => name.startsWith("role-"));
  element.classList.remove(...stale);
  if (typeof role === "string" && role !== "") element.classList.add(`role-${role}`);
};

const setText = (element: Element, selector: string, text: unknown) => {
  const target = element.querySelector(selector);
  if (target !== null && typeof text === "string") target.textContent = text;
};

const setTip = (element: HTMLElement, tip: unknown) => {
  element.title = typeof tip === "string" ? tip : "";
};

const layout = (direction: "column" | "row", wrap = false): Painter => ({
  make: () => {
    const element = document.createElement("div");
    element.className = "plugin-layout";
    element.style.display = "flex";
    element.style.flexDirection = direction;
    element.style.flexWrap = wrap ? "wrap" : "nowrap";
    return element;
  },
  prop: (node, name, value) => {
    if (name === "gap" && typeof value === "number") html(node.element).style.gap = `${value}px`;
  },
});

const textual = (tag: "span" | "button" | "chip"): Painter => ({
  make: () => {
    const element = document.createElement(tag === "chip" ? "span" : tag);
    element.className = `plugin-${tag}`;
    return element;
  },
  prop: (node, name, value) => {
    const element = html(node.element);
    if (name === "role") setRole(element, value);
    if (name === "tip") setTip(element, value);
    if (name === "disabled" && element instanceof HTMLButtonElement)
      element.disabled = value === true;
    if (name === "keys" && typeof value === "string") element.dataset.keys = value;
  },
  listen: (node, event, host) => {
    if (event !== "click") return;
    listenOn(node, html(node.element), "click", () => host.emit(node.id, "click", {}));
  },
});

const field = (tag: "input" | "textarea"): Painter => ({
  make: () => document.createElement(tag),
  prop: (node, name, value) => {
    const element = node.element as HTMLInputElement | HTMLTextAreaElement;
    if (name === "value" && typeof value === "string" && element.value !== value)
      element.value = value;
    if (name === "placeholder" && typeof value === "string") element.placeholder = value;
    if (name === "disabled") element.disabled = value === true;
    if (name === "autofocus") element.autofocus = value === true;
    if (name === "width" && typeof value === "number") element.style.width = `${value}px`;
    if (name === "height" && typeof value === "number") element.style.height = `${value}px`;
  },
  listen: (node, event, host) => {
    const element = node.element as HTMLInputElement | HTMLTextAreaElement;
    if (event === "change") {
      listenOn(node, element, "input", () =>
        host.emit(node.id, "change", { value: element.value }),
      );
    }
    if (event === "submit") {
      listenOn(node, element, "keydown", (keyboard: KeyboardEvent) => {
        if (keyboard.key === "Enter" && keyboard.target === element) {
          host.emit(node.id, "submit", { value: element.value });
        }
      });
    }
  },
});

const select: Painter = {
  make: () => document.createElement("select"),
  prop: (node, name, value) => {
    const element = node.element as HTMLSelectElement;
    if (name === "options" && Array.isArray(value)) {
      element.replaceChildren(
        ...value.map((label, index) => new Option(String(label), String(index))),
      );
    }
    if (name === "selected") element.selectedIndex = typeof value === "number" ? value : -1;
    if (name === "disabled") element.disabled = value === true;
  },
  listen: (node, event, host) => {
    if (event !== "select") return;
    const element = node.element as HTMLSelectElement;
    listenOn(node, element, "change", () =>
      host.emit(node.id, "select", { index: element.selectedIndex }),
    );
  },
};

const list: Painter = {
  make: () => {
    const element = document.createElement("ul");
    element.className = "plugin-list";
    return element;
  },
  prop: (node, name, value) => {
    const element = html(node.element);
    if (name === "items" && Array.isArray(value)) {
      element.replaceChildren(
        ...value.map((label) => {
          const row = document.createElement("li");
          row.textContent = String(label);
          return row;
        }),
      );
    }
    if (name === "selected") {
      [...element.children].forEach((row, index) =>
        row.classList.toggle("selected", index === value),
      );
    }
  },
  listen: (node, event, host) => {
    if (event !== "select") return;
    const element = html(node.element);
    listenOn(node, element, "click", (mouse: MouseEvent) => {
      const row = (mouse.target as Element).closest("li");
      if (row !== null) host.emit(node.id, "select", { index: [...element.children].indexOf(row) });
    });
  },
};

const SVG_NS = "http://www.w3.org/2000/svg";

const shapes: Painter = {
  make: () => {
    const element = document.createElementNS(SVG_NS, "svg");
    element.setAttribute("class", "plugin-shapes");
    return element;
  },
  prop: (node, name, value) => {
    const svg = node.element as SVGSVGElement;
    if (name === "width" && typeof value === "number") svg.dataset.width = String(value);
    if (name === "height" && typeof value === "number") svg.dataset.height = String(value);
    if (name === "shapes" && Array.isArray(value)) {
      svg.setAttribute("viewBox", `0 0 ${svg.dataset.width ?? 0} ${svg.dataset.height ?? 0}`);
      svg.replaceChildren(...value.map(shapeElement));
    }
  },
  listen: (node, event, host) => {
    if (event !== "press") return;
    const svg = node.element as SVGSVGElement;
    listenOn(node, svg, "click", (mouse: MouseEvent) => {
      // The press is in the element's own units, the space its shapes are drawn in.
      const box = svg.getBoundingClientRect();
      host.emit(node.id, "press", {
        x: ((mouse.clientX - box.left) / box.width) * Number(svg.dataset.width ?? 0),
        y: ((mouse.clientY - box.top) / box.height) * Number(svg.dataset.height ?? 0),
      });
    });
  },
};

/** One `Shape` of the vocabulary as an SVG element. The fill and stroke are roles of the page's theme. */
const shapeElement = (shape: unknown): SVGElement => {
  const s = shape as Record<string, unknown>;
  if (s._tag === "Rect") {
    const rect = document.createElementNS(SVG_NS, "rect");
    for (const [name, value] of [
      ["x", s.x],
      ["y", s.y],
      ["width", s.w],
      ["height", s.h],
    ] as const) {
      rect.setAttribute(name, String(value));
    }
    if (typeof s.fill === "string") rect.classList.add(`fill-${s.fill}`);
    if (typeof s.stroke === "string") rect.classList.add(`stroke-${s.stroke}`);
    return rect;
  }
  if (s._tag === "Polyline") {
    const line = document.createElementNS(SVG_NS, "polyline");
    const points = s.points as ReadonlyArray<readonly [number, number]>;
    line.setAttribute("points", points.map(([x, y]) => `${x},${y}`).join(" "));
    line.setAttribute("stroke-width", String(typeof s.width === "number" ? s.width : 1));
    line.classList.add(`stroke-${String(s.stroke)}`);
    return line;
  }
  const text = document.createElementNS(SVG_NS, "text");
  text.setAttribute("x", String(s.x));
  text.setAttribute("y", String(s.y));
  text.setAttribute("font-size", String(typeof s.size === "number" ? s.size : 12));
  text.setAttribute(
    "text-anchor",
    s.align === "center" ? "middle" : s.align === "right" ? "end" : "start",
  );
  text.classList.add(`fill-${String(s.fill)}`);
  text.textContent = String(s.text);
  return text;
};

/** The chord a keyboard event makes, in the vocabulary's form: modifiers in the order ctrl, alt, shift, meta, then the key. */
export const chordOf = (keyboard: KeyboardEvent): string => {
  const modifiers = [
    keyboard.ctrlKey ? "ctrl" : null,
    keyboard.altKey ? "alt" : null,
    keyboard.shiftKey ? "shift" : null,
    keyboard.metaKey ? "meta" : null,
  ].filter((name) => name !== null);
  const key = { " ": "space", "/": "slash" }[keyboard.key] ?? keyboard.key.toLowerCase();
  return [...modifiers, key].join("+");
};

/** A `key` draws nothing; its chord reports `press` while no terminal card holds the keyboard. */
const key: Painter = {
  make: () => hidden("span"),
  prop: (node, name, value) => {
    if (name === "chord" && typeof value === "string") html(node.element).dataset.chord = value;
  },
  listen: (node, event, host) => {
    if (event !== "press") return;
    const onKey = (keyboard: KeyboardEvent) => {
      if (keyboard.target instanceof Element && keyboard.target.closest("[data-terminal]") !== null)
        return;
      if (chordOf(keyboard) !== html(node.element).dataset.chord) return;
      keyboard.preventDefault();
      host.emit(node.id, "press", {});
    };
    listenOn(node, document, "keydown", onKey);
  },
};

/**
 * Adds a DOM listener that the node's next `Listen` (or its removal) undoes, so
 * a re-sent event list does not stack handlers.
 */
const listenOn = <E extends Event>(
  node: Node,
  target: EventTarget,
  type: string,
  handler: (event: E) => void,
) => {
  const listener = handler as EventListener;
  target.addEventListener(type, listener);
  node.undo.push(() => target.removeEventListener(type, listener));
};

const hidden = (tag: string): HTMLElement => {
  const element = document.createElement(tag);
  element.hidden = true;
  return element;
};

/** A `terminal` is the page's card for the hc address it names. */
const terminal: Painter = {
  make: () => {
    const element = document.createElement("div");
    element.className = "plugin-terminal";
    return element;
  },
  prop: (node, name, value, host) => {
    if (name !== "address" || typeof value !== "string") return;
    const element = html(node.element);
    element.dataset.terminal = value;
    for (const release of node.release.splice(0)) release();
    const card = host.card(value);
    node.release.push(card.dispose);
    element.replaceChildren(card.element);
  },
};

/** A `badge` draws nothing in the view: it is the figure its terminal's card shows while it exists. */
const badge: Painter = {
  make: () => hidden("span"),
  prop: (node, name, value) => {
    const element = html(node.element);
    if (name === "text" && typeof value === "string") element.textContent = value;
    if (name === "role") setRole(element, value);
    if (name === "address" && typeof value === "string") element.dataset.terminal = value;
    if (name === "tip") setTip(element, value);
  },
};

const meter: Painter = {
  make: () => {
    const element = document.createElement("div");
    element.className = "plugin-meter";
    element.innerHTML =
      '<span class="meter-label"></span><span class="meter-track"><span class="meter-fill"></span></span><span class="meter-figure"></span>';
    return element;
  },
  prop: (node, name, value) => {
    const element = html(node.element);
    const fill = element.querySelector<HTMLElement>(".meter-fill");
    if (name === "label") setText(element, ".meter-label", value);
    if (name === "figure") setText(element, ".meter-figure", value);
    if (name === "value" && fill !== null) {
      const share = typeof value === "number" ? Math.max(0, Math.min(1, value)) : 0;
      fill.style.width = `${share * 100}%`;
    }
    if (name === "role" && fill !== null) setRole(fill, value);
    if (name === "wide") element.classList.toggle("wide", value === true);
    if (name === "tip") setTip(element, value);
  },
};

const dot: Painter = {
  make: () => {
    const element = document.createElement("span");
    element.className = "plugin-dot";
    return element;
  },
  prop: (node, name, value) => {
    if (name === "role") setRole(html(node.element), value);
    if (name === "tip") setTip(html(node.element), value);
  },
};

const LINE_PARTS = {
  mark: ".line-mark",
  lead: ".line-lead",
  word: ".line-word",
  text: ".line-text",
  detail: ".line-detail",
  figure: ".line-figure",
} as const;

const line: Painter = {
  make: () => {
    const element = document.createElement("div");
    element.className = "plugin-line";
    element.innerHTML = Object.values(LINE_PARTS)
      .map((selector) => `<span class="${selector.slice(1)}"></span>`)
      .join("");
    return element;
  },
  prop: (node, name, value) => {
    const element = html(node.element);
    if (name in LINE_PARTS) setText(element, LINE_PARTS[name as keyof typeof LINE_PARTS], value);
    if (name === "role")
      setRole(element.querySelector<HTMLElement>(".line-word") ?? element, value);
    if (name === "wrap") element.classList.toggle("wrap", value === true);
    if (name === "tip") setTip(element, value);
  },
  listen: (node, event, host) => {
    if (event !== "click") return;
    listenOn(node, html(node.element), "click", () => host.emit(node.id, "click", {}));
  },
};

/**
 * One painter per vocabulary tag. The keys are the vocabulary's tags, so a
 * tag the vocabulary gains is a type error here until it has a painter.
 */
export const painters = {
  stack: layout("column"),
  row: layout("row"),
  flow: layout("row", true),
  panel: {
    make: () => {
      const element = document.createElement("fieldset");
      element.className = "plugin-panel";
      return element;
    },
    prop: (node, name, value) => {
      if (name !== "title" || typeof value !== "string") return;
      const element = html(node.element);
      let legend = element.querySelector(":scope > legend");
      if (legend === null) {
        legend = document.createElement("legend");
        element.prepend(legend);
      }
      legend.textContent = value;
    },
  } satisfies Painter,
  text: textual("span"),
  button: textual("button"),
  chip: textual("chip"),
  input: field("input"),
  textarea: field("textarea"),
  select,
  list,
  terminal,
  shapes,
  key,
  badge,
  meter,
  dot,
  line,
} satisfies Record<TagName, Painter>;

/** The tags this renderer paints: the vocabulary's own, in its order. */
export const paintedTags: ReadonlyArray<TagName> = [...layoutTags, ...textParents, ...leafTags];

export interface WebRenderer {
  /** Applies one Patch's ops, in order, to the tree under the root. */
  readonly apply: (ops: ReadonlyArray<Op>) => void;
  /** Reports an event to the plugin host. */
  readonly emit: Emit;
  /** The page's card for a terminal address. */
  readonly card: TerminalCard;
  /** Removes the document listeners the tree installed. */
  readonly dispose: () => void;
}

/**
 * A renderer for one view. `root` is the view's node 0. `emit` receives each
 * event a listener reports; `card` draws a `terminal` element.
 */
export const makeWebRenderer = (
  root: HTMLElement,
  options: { readonly emit: Emit; readonly card: TerminalCard },
): WebRenderer => {
  const nodes = new Map<number, Node>([
    [0, { id: 0, tag: null, element: root, parent: null, undo: [], release: [] }],
  ]);

  const renderer: WebRenderer = {
    apply: (ops) => {
      for (const op of ops) applyOp(op);
    },
    emit: options.emit,
    card: options.card,
    dispose: () => {
      for (const node of nodes.values()) {
        for (const undo of node.undo) undo();
        for (const release of node.release) release();
      }
      nodes.clear();
    },
  };

  /** The node and every node beneath it, parents before children. */
  const subtreeOf = (id: number): number[] => {
    const ids = [id];
    for (let index = 0; index < ids.length; index++) {
      for (const node of nodes.values()) if (node.parent === ids[index]) ids.push(node.id);
    }
    return ids;
  };

  const applyOp = (op: Op) => {
    switch (op._tag) {
      case "Create": {
        const painter = painterOf(op.tag);
        const tag = op.tag as TagName;
        nodes.set(op.id, {
          id: op.id,
          tag,
          element: painter.make(),
          parent: null,
          undo: [],
          release: [],
        });
        return;
      }
      case "Text":
        nodes.set(op.id, {
          id: op.id,
          tag: null,
          element: document.createTextNode(op.text),
          parent: null,
          undo: [],
          release: [],
        });
        return;
      case "SetText": {
        const node = nodes.get(op.id);
        if (node?.element instanceof Text) node.element.data = op.text;
        return;
      }
      case "Prop": {
        const node = nodes.get(op.id);
        if (node?.tag == null) return;
        painterOf(node.tag).prop?.(node, op.name, op.value, renderer);
        return;
      }
      case "Insert": {
        const parent = nodes.get(op.parent);
        const child = nodes.get(op.id);
        if (parent === undefined || child === undefined || !(parent.element instanceof Element))
          return;
        const before = op.before === null ? null : (nodes.get(op.before)?.element ?? null);
        parent.element.insertBefore(child.element, before);
        child.parent = op.parent;
        return;
      }
      case "Remove": {
        // The host names only the removed node; its descendants go with it.
        const removed = nodes.get(op.id);
        if (removed === undefined) return;
        removed.element.parentNode?.removeChild(removed.element);
        for (const id of subtreeOf(op.id)) {
          const node = nodes.get(id);
          if (node === undefined) continue;
          for (const undo of node.undo) undo();
          for (const release of node.release) release();
          nodes.delete(id);
        }
        return;
      }
      case "Listen": {
        const node = nodes.get(op.id);
        if (node?.tag == null) return;
        for (const undo of node.undo) undo();
        node.undo = [];
        for (const event of op.events) painterOf(node.tag).listen?.(node, event, renderer);
        return;
      }
    }
  };

  return renderer;
};

const painterOf = (tag: string): Painter => {
  if (!Object.hasOwn(painters, tag)) throw new Error(`foreman-ui: no painter for the tag ${tag}`);
  return painters[tag as TagName];
};
