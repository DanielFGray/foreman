/**
 * The foreman element vocabulary for `effect/ui`: the closed set of tags a
 * plugin's view may use (`packages/foreman/docs/design/plugins.md`). The
 * canvas draws every tag in it. Declared the way `@effect/ui-opentui` declares
 * OpenTUI's: builders, a `Vocabulary` value, and a `component` constructor.
 *
 * The tracer's tags are `stack` and `row` (layout containers that hold only
 * elements), `text` and `button` (which hold text). Props are JSON data.
 */
import * as Context from "effect/Context";
import * as Component from "effect/ui/Component";
import * as View from "effect/ui/View";

/** The events a button answers. `click` carries no payload. */
export interface ButtonEvents {
  readonly click: {};
}

export const layoutTags = ["stack", "row"] as const;
export const textParents = ["text", "button"] as const;
export type TagName = (typeof layoutTags)[number] | (typeof textParents)[number];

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

export type Tags<Msg> = {
  readonly [K in (typeof layoutTags)[number]]: View.Shorthand<
    LayoutElement<Msg, never, {}, unknown, K>
  >;
} & {
  readonly text: View.Shorthand<TextElement<Msg, never, {}, unknown, "text">>;
  readonly button: View.Shorthand<TextElement<Msg, never, ButtonEvents, unknown, "button">>;
};

export interface Elements extends View.Elements {
  readonly Tags: Tags<this["Msg"]>;
  readonly Host: Canvas;
}

/** The element builders of this vocabulary, as installed on `h`. */
export const tags: Readonly<Record<string, TextElement<any> | LayoutElement<any>>> = {
  ...Object.fromEntries(layoutTags.map((tag) => [tag, View.shorthand(new LayoutElement(tag))])),
  ...Object.fromEntries(textParents.map((tag) => [tag, View.shorthand(new TextElement(tag))])),
};

export const name = "foreman";

export const vocabulary: View.Vocabulary<Elements> = { name, tags, textParents };

/** `Component.define` with this vocabulary in `h`. */
export const component: Component.Define<Elements> = Component.withElements(vocabulary);
