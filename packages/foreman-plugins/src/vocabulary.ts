/**
 * The foreman element vocabulary for `effect/ui`: the closed set of tags a
 * plugin's view may use (`packages/foreman/docs/design/plugins.md`). The
 * canvas draws every tag in it. Declared the way `@effect/ui-opentui` declares
 * OpenTUI's: builders, a `Vocabulary` value, and a `component` constructor.
 *
 * `stack`, `row` and `panel` are containers that hold only elements; `text`
 * and `button` hold text; `input`, `textarea`, `select`, `list` and `terminal` hold nothing. Props
 * are JSON data: `props` gives each one its Schema, and `events` gives each
 * event's payload its Schema. The WireHost encodes and decodes with them.
 */
import { Schema as S } from "effect";
import * as Context from "effect/Context";
import * as Component from "effect/ui/Component";
import * as View from "effect/ui/View";

export const layoutTags = ["stack", "row", "panel"] as const;
export const textParents = ["text", "button"] as const;
export const leafTags = ["input", "textarea", "select", "list", "terminal"] as const;
export type TagName =
  | (typeof layoutTags)[number]
  | (typeof textParents)[number]
  | (typeof leafTags)[number];

/** What each tag's props are: one Schema per prop, in the JSON form the wire carries. */
export const props = {
  stack: { gap: S.Finite },
  row: { gap: S.Finite },
  /** A titled, framed container. */
  panel: { title: S.String, gap: S.Finite },
  text: {},
  button: { disabled: S.Boolean },
  input: { value: S.String, placeholder: S.String, disabled: S.Boolean },
  /** Several lines of text: the same props as `input`. */
  textarea: { value: S.String, placeholder: S.String, disabled: S.Boolean },
  /** A drop-down: `options` are the labels; `selected` is an index, or null for none. */
  select: { options: S.Array(S.String), selected: S.NullOr(S.Int), disabled: S.Boolean },
  /** `items` are the rows' labels; `selected` is a row's index, or null for none. */
  list: { items: S.Array(S.String), selected: S.NullOr(S.Int) },
  /** An hc terminal's card, by the terminal's address. */
  terminal: { address: S.String },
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

/** `stack` (top to bottom) and `row` (left to right): containers of elements. */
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
}

/** `textarea`: several lines of editable text, with `input`'s props. */
export class TextAreaElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends InputElement<Msg, R, E, Node, Tag> {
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

/** `text` and `button`: containers of text. */
export class TextElement<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out Node = unknown,
  out Tag extends string = string,
> extends View.ElementBuilder<Msg, R, E, Node, Tag> {
  declare readonly "~With"?: TextElement<Msg, R | this["~Add"], E, Node, Tag>;

  children<This, const C extends ReadonlyArray<View.Input<Msg, unknown>>>(
    this: This,
    ...inputs: C
  ): View.WithRequirements<This, View.Requirements<C[number]>>;
  children(...inputs: ReadonlyArray<View.Input<Msg, unknown>>): unknown {
    return View.withContent(this, inputs);
  }
}

/** `button`: a clickable label, which `disabled` greys out and stops clicks on. */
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
}

export type Tags<Msg> = {
  readonly stack: View.Shorthand<LayoutElement<Msg, never, {}, unknown, "stack">>;
  readonly row: View.Shorthand<LayoutElement<Msg, never, {}, unknown, "row">>;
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
};

export interface Elements extends View.Elements {
  readonly Tags: Tags<this["Msg"]>;
  readonly Host: Canvas;
}

/** The element builders of this vocabulary, as installed on `h`. */
export const tags: Readonly<Record<string, View.ElementBuilder<any, any, any, any>>> = {
  stack: View.shorthand(new LayoutElement("stack")),
  row: View.shorthand(new LayoutElement("row")),
  panel: View.shorthand(new PanelElement("panel")),
  text: View.shorthand(new TextElement("text")),
  button: View.shorthand(new ButtonElement("button")),
  input: View.shorthand(new InputElement("input")),
  textarea: View.shorthand(new TextAreaElement("textarea")),
  select: View.shorthand(new SelectElement("select")),
  list: View.shorthand(new ListElement("list")),
  terminal: View.shorthand(new TerminalElement("terminal")),
};

export const name = "foreman";

export const vocabulary: View.Vocabulary<Elements> = { name, tags, textParents };

/** `Component.define` with this vocabulary in `h`. */
export const component: Component.Define<Elements> = Component.withElements(vocabulary);
