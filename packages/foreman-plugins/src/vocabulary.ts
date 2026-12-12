/**
 * The foreman element vocabulary for `effect/ui`: the closed set of tags a
 * plugin's view may use (`packages/foreman/docs/design/plugins.md`). The
 * canvas draws every tag in it. Declared the way `@effect/ui-opentui` declares
 * OpenTUI's: builders, a `Vocabulary` value, and a `component` constructor.
 *
 * `stack`, `row`, `flow` and `panel` are containers that hold only elements;
 * `text`, `button` and `chip` hold text; `input`, `textarea`, `select`, `list`,
 * `terminal`, `shapes`, `key`, `badge`, `meter`, `dot` and `line` hold
 * nothing. `shapes` draws rectangles, lines and text, and answers presses;
 * `badge` puts a figure on a terminal's card; `key` draws nothing and binds a
 * key chord. `meter`, `chip`, `dot` and `line` are the HUD's own widgets: a
 * plugin names their parts and colour roles, and the canvas draws them in the
 * HUD's look, so no plugin draws one with `shapes`. Props are JSON data: `props` gives each one its Schema, and `events` gives each
 * event's payload its Schema. The WireHost encodes and decodes with them.
 */
import { Schema as S } from "effect";
import * as Context from "effect/Context";
import * as Component from "effect/ui/Component";
import * as View from "effect/ui/View";

export const layoutTags = ["stack", "row", "flow", "panel"] as const;
export const textParents = ["text", "button", "chip"] as const;
export const leafTags = [
  "input",
  "textarea",
  "select",
  "list",
  "terminal",
  "shapes",
  "key",
  "badge",
  "meter",
  "dot",
  "line",
] as const;
export type TagName =
  | (typeof layoutTags)[number]
  | (typeof textParents)[number]
  | (typeof leafTags)[number];

/**
 * A key chord: modifiers in the order `ctrl`, `alt`, `shift`, `meta`, joined to
 * a key by `+` (`ctrl+k`, `escape`, `ctrl+shift+p`). A key is a letter, a
 * digit, `f1` to `f12`, or `escape`, `enter`, `tab`, `space`, `slash`, `up`,
 * `down`, `left` or `right`. The canvas matches the modifiers exactly.
 */
export const Chord = S.String.check(
  S.isPattern(
    /^(?:ctrl\+)?(?:alt\+)?(?:shift\+)?(?:meta\+)?(?:[a-z0-9]|f(?:[1-9]|1[0-2])|escape|enter|tab|space|slash|up|down|left|right)$/,
  ),
);

/**
 * One shape of a `shapes` element, in the element's own units (its `width` and
 * `height`; the canvas scales them to the element's size on screen). `fill` and
 * `stroke` are colour roles of the canvas's theme (`text`, `label`, `panel`,
 * `token_running`, ...); a role the theme lacks draws nothing. With neither, a
 * rectangle is not drawn.
 */
export const Shape = S.Union([
  S.TaggedStruct("Rect", {
    x: S.Finite,
    y: S.Finite,
    w: S.Finite,
    h: S.Finite,
    tip: S.optionalKey(S.String),
    fill: S.optionalKey(S.String),
    stroke: S.optionalKey(S.String),
  }),
  /**
   * A line through `points` (`[x, y]` pairs, in the element's units), drawn in
   * the `stroke` role, `width` screen pixels wide (1 by default). A series
   * with fewer than two points draws nothing.
   */
  S.TaggedStruct("Polyline", {
    points: S.Array(S.Tuple([S.Finite, S.Finite])),
    stroke: S.String,
    width: S.optionalKey(S.Finite),
  }),
  /**
   * One line of text. `x` and `y` are the top of the text's box, at its left
   * end, its middle or its right end (`align`, left by default). `size` is in
   * the element's units (12 by default); it is drawn in the `fill` role.
   */
  S.TaggedStruct("Text", {
    x: S.Finite,
    y: S.Finite,
    text: S.String,
    fill: S.String,
    size: S.optionalKey(S.Finite),
    align: S.optionalKey(S.Literals(["left", "center", "right"])),
  }),
]);
export type Shape = typeof Shape.Type;

/** What each tag's props are: one Schema per prop, in the JSON form the wire carries. */
export const props = {
  stack: { gap: S.Finite },
  row: { gap: S.Finite },
  /**
   * Left to right, wrapping to a new line where the width runs out. A view
   * that holds one takes the width its slot gives it, so the canvas, which
   * knows the window, decides where the lines break.
   */
  flow: { gap: S.Finite },
  /** A titled, framed container. */
  panel: { floating: S.Boolean, title: S.String, gap: S.Finite },
  /** Text, in the colour role `role` when the plugin names one. */
  text: { role: S.String },
  button: { disabled: S.Boolean, keys: S.String },
  input: {
    value: S.String,
    placeholder: S.String,
    disabled: S.Boolean,
    autofocus: S.Boolean,
  },
  /** Several lines of text: the same props as `input`. */
  textarea: {
    width: S.Finite,
    height: S.Finite,
    value: S.String,
    placeholder: S.String,
    disabled: S.Boolean,
    autofocus: S.Boolean,
  },
  /** A drop-down: `options` are the labels; `selected` is an index, or null for none. */
  select: { options: S.Array(S.String), selected: S.NullOr(S.Int), disabled: S.Boolean },
  /** `items` are the rows' labels; `selected` is a row's index, or null for none. */
  list: { items: S.Array(S.String), selected: S.NullOr(S.Int) },
  /** An hc terminal's card, by the terminal's address. */
  terminal: { address: S.String },
  /** A drawing of `shapes`, `width` by `height` units. */
  shapes: { width: S.Finite, height: S.Finite, shapes: S.Array(Shape) },
  /** A key binding: it draws nothing, and exists while the element does. */
  key: { chord: Chord },
  /**
   * A figure on a terminal's card: `text` in the colour role `role`, and `tip`
   * (lines of text) shown while the pointer is over the card. It draws
   * nothing in the view, and the card shows it while the element exists.
   */
  badge: { address: S.String, text: S.String, role: S.String, tip: S.String },
  /**
   * A short word in a frame: `role` colours its border and its text (a step
   * mode's `status_done`, `status_blocked`, ...). `tip` shows on hover.
   */
  chip: { role: S.String, tip: S.String },
  /**
   * How full something is: `label` above a track filled to `value` (0 to 1),
   * with `figure` beside it. `value` null is a reading that cannot be had: the
   * track stays empty, and `figure` says why. The fill wears `role` when the
   * plugin names one (a status role); without one the canvas picks it from the
   * fraction: calm, working, then blocked as it fills. `wide` is the larger
   * track, for the one meter a bar leads with. `tip` shows on hover.
   */
  meter: {
    label: S.String,
    value: S.NullOr(S.Finite),
    figure: S.String,
    role: S.String,
    wide: S.Boolean,
    tip: S.String,
  },
  /** A status as a coloured dot: `role` is its colour. `tip` shows on hover. */
  dot: { role: S.String, tip: S.String },
  /**
   * One row of a list, left to right: a dot in the `mark` role,
   * `lead` (a time or a count, muted, in the figures' face), `word` in the
   * `role` colour (a verb, a project), `text` (the row's subject, cut with an
   * ellipsis where the row runs out, or wrapped with `wrap`), `detail` (muted: an id), and `figure`
   * at the row's right end (an age). An empty part is left out. It answers
   * `click` when the plugin listens.
   */
  line: {
    mark: S.String,
    lead: S.String,
    word: S.String,
    role: S.String,
    text: S.String,
    wrap: S.Boolean,
    detail: S.String,
    figure: S.String,
    tip: S.String,
  },
} as const satisfies Record<TagName, Record<string, S.Top>>;

/** The payload of each event a tag answers, one Schema per event. */
export const events = {
  button: { click: S.Struct({}) },
  /** `change` fires on each edit; `submit` on Enter. Both carry the whole text. */
  input: { change: S.Struct({ value: S.String }), submit: S.Struct({ value: S.String }) },
  /** `change` fires on each edit and carries the whole text; Enter adds a line. */
  textarea: { change: S.Struct({ value: S.String }) },
  /** `select` carries the index of the option the operator chose. */
  select: { select: S.Struct({ index: S.Int }) },
  /** `select` carries the index of the row the operator chose. */
  list: { select: S.Struct({ index: S.Int }) },
  /**
   * `press` carries where the operator pressed the mouse, in the element's own
   * units (the space of its shapes), from its top-left corner.
   */
  shapes: { press: S.Struct({ x: S.Finite, y: S.Finite }) },
  /** `press` fires when the chord is pressed while no terminal card has the keyboard. */
  key: { press: S.Struct({}) },
  line: { click: S.Struct({}) },
} as const satisfies Partial<Record<TagName, Record<string, S.Top>>>;

export interface ButtonEvents {
  readonly click: typeof events.button.click.Type;
}
export interface InputEvents {
  readonly change: typeof events.input.change.Type;
  readonly submit: typeof events.input.submit.Type;
}
export interface TextAreaEvents {
  readonly change: typeof events.textarea.change.Type;
}
export interface SelectEvents {
  readonly select: typeof events.select.select.Type;
}
export interface ListEvents {
  readonly select: typeof events.list.select.Type;
}
export interface LineEvents {
  readonly click: typeof events.line.click.Type;
}

/**
 * Marks a host that shows this vocabulary: `Renderer.mount` requires it in
 * its context for a root of this vocabulary. The WireHost's Layer provides it.
 */
export class Canvas extends Context.Service<Canvas, {}>()("foreman/Canvas") {}

type NoTextContent<Msg, R> =
  | View.Element<Msg, R>
  | View.Child<Msg, R>
  | View.Outlet
  | View.ElementBuilder<Msg, R, any, any>;

/** A child argument of a layout container: elements only, never text. */
export type NoTextInput<Msg, R = never> =
  | NoTextContent<Msg, R>
  | false
  | null
  | undefined
  | ReadonlyArray<NoTextContent<Msg, R> | false | null | undefined>;

/** `stack` (top to bottom), `row` (left to right) and `flow` (left to right, wrapping): containers of elements. */
export class LayoutElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends View.ElementBuilder<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: LayoutElement<Msg, R | this["~Add"], E, Node, Tag>;

  /** Space between children, in canvas units. */
  gap(gap: number): this {
    return this.prop("gap", gap);
  }

  children<This, const C extends ReadonlyArray<NoTextInput<Msg, unknown>>>(
    this: This,
    ...inputs: C
  ): View.WithRequirements<This, View.Requirements<C[number]>>;
  children(...inputs: ReadonlyArray<View.Input<Msg, unknown>>): unknown {
    return View.withNoTextContent(this, inputs, vocabulary);
  }
}

/** `panel`: a framed container of elements, with a heading. */
export class PanelElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LayoutElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: PanelElement<Msg, R | this["~Add"], E, Node, Tag>;

  /** A root panel can float over the floor and return to its HUD slot. */
  floating(value: boolean): this {
    return this.prop("floating", value);
  }

  /** The heading shown above the children. */
  title(title: string): this {
    return this.prop("title", title);
  }
}

/** `input`, `list` and `terminal`: elements with no children. */
export class LeafElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends View.ElementBuilder<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: LeafElement<Msg, R | this["~Add"], E, Node, Tag>;

  children<This>(this: This): View.WithRequirements<This, never>;
  children(): unknown {
    return View.withContent(this, []);
  }
}

/** `input`: one line of editable text. */
export class InputElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: InputElement<Msg, R | this["~Add"], E, Node, Tag>;

  value(value: string): this {
    return this.prop("value", value);
  }
  placeholder(placeholder: string): this {
    return this.prop("placeholder", placeholder);
  }
  disabled(disabled: boolean): this {
    return this.prop("disabled", disabled);
  }
  /** Take the keyboard when the element appears on the canvas. */
  autofocus(autofocus: boolean): this {
    return this.prop("autofocus", autofocus);
  }
}

/** `textarea`: several lines of editable text, with `input`'s props. */
export class TextAreaElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends InputElement<Msg, R, E, Node, Tag> {
  size(width: number, height: number): this {
    return this.prop("width", width).prop("height", height);
  }
  declare readonly "~With"?: TextAreaElement<Msg, R | this["~Add"], E, Node, Tag>;
}

/** `select`: a drop-down of labelled options, one of them chosen. */
export class SelectElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: SelectElement<Msg, R | this["~Add"], E, Node, Tag>;

  options(options: ReadonlyArray<string>): this {
    return this.prop("options", options);
  }
  selected(index: number | null): this {
    return this.prop("selected", index);
  }
  disabled(disabled: boolean): this {
    return this.prop("disabled", disabled);
  }

  /** The keys that run it, as the keymap shows them ("p", "ctrl+a x"); "" for a command no key runs. */
  keys(keys: string): this {
    return this.prop("keys", keys);
  }
}

/** `list`: rows of labels, one of them selected. */
export class ListElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: ListElement<Msg, R | this["~Add"], E, Node, Tag>;

  items(items: ReadonlyArray<string>): this {
    return this.prop("items", items);
  }
  selected(index: number | null): this {
    return this.prop("selected", index);
  }
}

/** `terminal`: an hc terminal's card. */
export class TerminalElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: TerminalElement<Msg, R | this["~Add"], E, Node, Tag>;

  address(address: string): this {
    return this.prop("address", address);
  }
}

/** `shapes`: a drawing of shapes that reports where it is pressed. */
export class ShapesElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: ShapesElement<Msg, R | this["~Add"], E, Node, Tag>;

  /** The drawing's size, in its own units; the element is that big on screen. */
  size(width: number, height: number): this {
    return this.prop("width", width).prop("height", height);
  }
  shapes(shapes: ReadonlyArray<Shape>): this {
    return this.prop("shapes", shapes);
  }
}

/** `key`: binds a key chord; it draws nothing. */
export class KeyElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: KeyElement<Msg, R | this["~Add"], E, Node, Tag>;

  chord(chord: string): this {
    return this.prop("chord", chord);
  }
}

/** `badge`: a figure on a terminal's card; it draws nothing in the view. */
export class BadgeElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: BadgeElement<Msg, R | this["~Add"], E, Node, Tag>;

  /** The terminal whose card shows it, by hc address. */
  address(address: string): this {
    return this.prop("address", address);
  }
  /** The figure itself, a few characters. */
  text(text: string): this {
    return this.prop("text", text);
  }
  /** The colour role of the figure. */
  role(role: string): this {
    return this.prop("role", role);
  }
  /** What a hover shows: lines of text. */
  tip(tip: string): this {
    return this.prop("tip", tip);
  }
}

/** `meter`: how full something is, as a filled track with a label and a figure. */
export class MeterElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: MeterElement<Msg, R | this["~Add"], E, Node, Tag>;

  /** What is measured, above the track. */
  label(label: string): this {
    return this.prop("label", label);
  }
  /** How full, from 0 to 1; null when it cannot be read. */
  value(value: number | null): this {
    return this.prop("value", value);
  }
  /** The reading in words or numbers, beside the track. */
  figure(figure: string): this {
    return this.prop("figure", figure);
  }
  /** The fill's status role; without one the canvas picks it from the fraction. */
  role(role: string): this {
    return this.prop("role", role);
  }
  /** The larger track. */
  wide(wide: boolean): this {
    return this.prop("wide", wide);
  }
  /** What a hover shows: lines of text. */
  tip(tip: string): this {
    return this.prop("tip", tip);
  }
}

/** `dot`: a status as a coloured dot. */
export class DotElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: DotElement<Msg, R | this["~Add"], E, Node, Tag>;

  role(role: string): this {
    return this.prop("role", role);
  }
  tip(tip: string): this {
    return this.prop("tip", tip);
  }
}

/** `line`: one row of a list; its parts are props. */
export class LineElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends LeafElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: LineElement<Msg, R | this["~Add"], E, Node, Tag>;

  /** The status role of the dot that leads the row. */
  mark(mark: string): this {
    return this.prop("mark", mark);
  }
  /** A time or a count before the row's words. */
  lead(lead: string): this {
    return this.prop("lead", lead);
  }
  /** A word in the `role` colour: a verb, a project. */
  word(word: string, role = ""): this {
    return this.prop("word", word).prop("role", role);
  }
  /** The row's subject, cut with an ellipsis where the row runs out. */
  text(text: string): this {
    return this.prop("text", text);
  }
  /** Let the subject take as many lines as it needs. */
  wrap(wrap: boolean): this {
    return this.prop("wrap", wrap);
  }
  /** A muted detail after the subject: an id. */
  detail(detail: string): this {
    return this.prop("detail", detail);
  }
  /** A figure at the row's right end: an age. */
  figure(figure: string): this {
    return this.prop("figure", figure);
  }
  tip(tip: string): this {
    return this.prop("tip", tip);
  }
}

/** `text`, `button` and `chip`: containers of text. */
export class TextElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends View.ElementBuilder<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: TextElement<Msg, R | this["~Add"], E, Node, Tag>;

  /**
   * The colour role of the text, in the canvas's theme (`text`, `label`,
   * `muted`, `token_running`, ...). Without one the text wears the theme's
   * ordinary text colour.
   */
  role(role: string): this {
    return this.prop("role", role);
  }

  children<This, const C extends ReadonlyArray<View.Input<Msg, unknown>>>(
    this: This,
    ...inputs: C
  ): View.WithRequirements<This, View.Requirements<C[number]>>;
  children(...inputs: ReadonlyArray<View.Input<Msg, unknown>>): unknown {
    return View.withContent(this, inputs);
  }
}

/** `chip`: a short word framed in its colour role. */
export class ChipElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends TextElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: ChipElement<Msg, R | this["~Add"], E, Node, Tag>;

  tip(tip: string): this {
    return this.prop("tip", tip);
  }
}

/**
 * `button`: a clickable label, which `disabled` greys out and stops clicks on.
 * Given `keys` it is a command cell instead: framed, of the one width every
 * cell has (so a `flow` of them stands as a grid), its keys before its text.
 */
export class ButtonElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends TextElement<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: ButtonElement<Msg, R | this["~Add"], E, Node, Tag>;

  disabled(disabled: boolean): this {
    return this.prop("disabled", disabled);
  }

  /** The keys that run it, as the keymap shows them ("p", "ctrl+a x"); "" for a command no key runs. */
  keys(keys: string): this {
    return this.prop("keys", keys);
  }
}

export type Tags<Msg> = {
  readonly stack: View.Shorthand<LayoutElement<Msg, never, {}, unknown, "stack">>;
  readonly row: View.Shorthand<LayoutElement<Msg, never, {}, unknown, "row">>;
  readonly flow: View.Shorthand<LayoutElement<Msg, never, {}, unknown, "flow">>;
  readonly panel: View.Shorthand<PanelElement<Msg, never, {}, unknown, "panel">>;
  readonly text: View.Shorthand<TextElement<Msg, never, {}, unknown, "text">>;
  readonly button: View.Shorthand<ButtonElement<Msg, never, ButtonEvents, unknown, "button">>;
  readonly input: View.Shorthand<InputElement<Msg, never, InputEvents, unknown, "input">>;
  readonly textarea: View.Shorthand<
    TextAreaElement<Msg, never, TextAreaEvents, unknown, "textarea">
  >;
  readonly select: View.Shorthand<SelectElement<Msg, never, SelectEvents, unknown, "select">>;
  readonly list: View.Shorthand<ListElement<Msg, never, ListEvents, unknown, "list">>;
  readonly terminal: View.Shorthand<TerminalElement<Msg, never, {}, unknown, "terminal">>;
  readonly shapes: View.Shorthand<ShapesElement<Msg, never, ShapesEvents, unknown, "shapes">>;
  readonly key: View.Shorthand<KeyElement<Msg, never, KeyEvents, unknown, "key">>;
  readonly badge: View.Shorthand<BadgeElement<Msg, never, {}, unknown, "badge">>;
  readonly chip: View.Shorthand<ChipElement<Msg, never, {}, unknown, "chip">>;
  readonly meter: View.Shorthand<MeterElement<Msg, never, {}, unknown, "meter">>;
  readonly dot: View.Shorthand<DotElement<Msg, never, {}, unknown, "dot">>;
  readonly line: View.Shorthand<LineElement<Msg, never, LineEvents, unknown, "line">>;
};

export interface ShapesEvents {
  readonly press: typeof events.shapes.press.Type;
}
export interface KeyEvents {
  readonly press: typeof events.key.press.Type;
}

export interface Elements extends View.Elements {
  readonly Tags: Tags<this["Msg"]>;
  readonly Host: Canvas;
}

/** The element builders of this vocabulary, as installed on `h`. */
export const tags: Readonly<Record<string, View.ElementBuilder<any, any, any, any>>> = {
  stack: View.shorthand(new LayoutElement("stack")),
  row: View.shorthand(new LayoutElement("row")),
  flow: View.shorthand(new LayoutElement("flow")),
  panel: View.shorthand(new PanelElement("panel")),
  text: View.shorthand(new TextElement("text")),
  button: View.shorthand(new ButtonElement("button")),
  input: View.shorthand(new InputElement("input")),
  textarea: View.shorthand(new TextAreaElement("textarea")),
  select: View.shorthand(new SelectElement("select")),
  list: View.shorthand(new ListElement("list")),
  terminal: View.shorthand(new TerminalElement("terminal")),
  shapes: View.shorthand(new ShapesElement("shapes")),
  key: View.shorthand(new KeyElement("key")),
  badge: View.shorthand(new BadgeElement("badge")),
  chip: View.shorthand(new ChipElement("chip")),
  meter: View.shorthand(new MeterElement("meter")),
  dot: View.shorthand(new DotElement("dot")),
  line: View.shorthand(new LineElement("line")),
};

export const name = "foreman";

export const vocabulary: View.Vocabulary<Elements> = { name, tags, textParents };

/** `Component.define` with this vocabulary in `h`. */
export const component: Component.Define<Elements> = Component.withElements(vocabulary);
