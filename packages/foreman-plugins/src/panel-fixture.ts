/** A panel drawn without a page, for tests: what it shows, and the events a page would send it. */
import { Effect, Option } from "effect";
import { until } from "foreman/test-wait";
import { makeWireHost, panel, type Op } from "trellis/panels";

type WireNode = ReturnType<typeof makeWireHost>["root"];

/** One element as the page shows it. */
export interface Drawn {
  readonly tag: string;
  /** Its text and its children's, in order, joined by a space. */
  readonly text: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: () => ReadonlyArray<Drawn>;
  /** Sends the event as a page does; false when the element does not listen or refuses the payload. */
  readonly send: (event: string, payload: unknown) => boolean;
}

/** `component` as one page shows it, until the test's scope closes. */
export const drawn = (component: Parameters<typeof panel>[1]) =>
  Effect.gen(function* () {
    const text = new Map<number, string>();
    const props = new Map<number, Record<string, unknown>>();
    const opened: Array<string> = [];
    const apply = (op: Op) => {
      if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
      if (op._tag === "Prop") props.set(op.id, { ...props.get(op.id), [op.name]: op.value });
    };
    const wire = makeWireHost((ops) => ops.forEach(apply));
    yield* panel({ name: "test", slot: "float", title: "Test" }, component).mount(wire, {
      showTerminal: (address) => Effect.sync(() => void opened.push(address)),
    });

    const below = (node: WireNode): ReadonlyArray<WireNode> => [
      node,
      ...node.children.flatMap(below),
    ];
    const lines = (node: WireNode) =>
      below(node).flatMap((one) => {
        const line = one.tag === "#text" ? (text.get(one.id) ?? "") : "";
        return line === "" ? [] : [line];
      });
    const shown = (node: WireNode): Drawn => ({
      tag: node.tag,
      text: lines(node).join(" "),
      props: props.get(node.id) ?? {},
      children: () => node.children.filter(({ tag }) => tag !== "#text").map(shown),
      send: (event, payload) => wire.event(node.id, event, payload),
    });
    const elements = (tag?: string): ReadonlyArray<Drawn> =>
      below(wire.root)
        .filter((node) => node.tag !== "#text" && (tag === undefined || node.tag === tag))
        .map(shown);
    const button = (label: string) =>
      Option.fromUndefinedOr(elements("button").find((one) => one.text === label));

    return {
      /** Every line of text now shown, in order. */
      texts: () => lines(wire.root),
      /** All of it as one line. */
      line: () => lines(wire.root).join(" "),
      elements,
      button,
      hasButton: (label: string) => Option.isSome(button(label)),
      /** Clicks the button once it is shown. */
      click: (label: string) =>
        until(() => Option.isSome(button(label)), `a button "${label}"`).pipe(
          Effect.andThen(
            Effect.sync(() => Option.map(button(label), (one) => one.send("click", {}))),
          ),
        ),
      /** The addresses of the terminals the panel asked its page to open. */
      opened: (): ReadonlyArray<string> => opened,
    };
  });
