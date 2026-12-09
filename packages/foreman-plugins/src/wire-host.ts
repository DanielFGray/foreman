/**
 * The WireHost: an `effect/ui` `Host` that draws nothing. It keeps its own
 * copy of the node tree, because Host calls are synchronous and ask for
 * `parentOf` and `nextOf`, and it turns each call into a contract `Op`. The
 * ops of one renderer commit leave as one patch. The renderer computes the
 * diff; the client only applies it (`packages/foreman/docs/design/plugins.md`).
 *
 * Handlers are opaque values that stay here. The client sends
 * `(node, event, payload)` and `event` finds the handler and dispatches it.
 */
import { Layer, Option, Schema as S } from "effect";
import * as Renderer from "effect/ui/Renderer";
import type { Op } from "./contract.ts";
import { Canvas, events, props } from "./vocabulary.ts";

/** One node of the host's copy of the view's tree. */
export interface WireNode {
  readonly id: number;
  /** The element's tag; "container" for node 0, "#text" for a text node. */
  readonly tag: string;
  parent: WireNode | undefined;
  readonly children: Array<WireNode>;
  /** The event names last sent to the client for this node, sorted. */
  listening: ReadonlyArray<string>;
  handlers: Readonly<Record<string, unknown>>;
  dispatch: Renderer.Dispatch | undefined;
}

export interface WireHost {
  readonly host: Renderer.Host<WireNode>;
  /** The view's container, node 0: the client makes it when the view opens. */
  readonly root: WireNode;
  /**
   * Run the handler a client event names. The payload is decoded with the
   * Schema the vocabulary gives that tag's event. True when a handler took
   * it; an event for a node that is gone, does not listen, or whose payload
   * does not decode is dropped, and false.
   */
  readonly event: (node: number, name: string, payload: unknown) => boolean;
  /** Send the queued ops now. The renderer calls this at each commit. */
  readonly flush: () => void;
  /** The `Canvas` marker a root of the foreman vocabulary requires. */
  readonly layer: Layer.Layer<Canvas | Renderer.Renderer>;
}

/** The Schema of a tag's prop or event, when the vocabulary declares one. */
const declared = (
  table: Readonly<Record<string, Readonly<Record<string, S.Codec<any, any>>>>>,
  tag: string,
  name: string,
): Option.Option<S.Codec<any, any>> =>
  Option.fromNullishOr(Object.hasOwn(table, tag) ? table[tag] : undefined).pipe(
    Option.flatMapNullishOr((entries) =>
      Object.hasOwn(entries, name) ? entries[name] : undefined,
    ),
  );

/**
 * A WireHost that gives each non-empty commit to `send`, in order. A prop
 * value that is not JSON is a defect at the renderer's call site.
 */
export const makeWireHost = (send: (ops: ReadonlyArray<Op>) => void): WireHost => {
  let nextId = 1;
  let queue: Array<Op> = [];
  const nodes = new Map<number, WireNode>();

  const make = (id: number, tag: string): WireNode => {
    const node: WireNode = {
      id,
      tag,
      parent: undefined,
      children: [],
      listening: [],
      handlers: {},
      dispatch: undefined,
    };
    nodes.set(id, node);
    return node;
  };

  const detach = (node: WireNode) => {
    if (node.parent === undefined) return;
    node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = undefined;
  };

  const forget = (node: WireNode) => {
    nodes.delete(node.id);
    for (const child of node.children) forget(child);
  };

  /**
   * A known tag's prop is encoded with the vocabulary's Schema for it, and a
   * prop the vocabulary does not declare, or a value its Schema refuses, is a
   * defect at the renderer's call site. A tag the canvas does not know sends
   * its props as JSON. `null` removes a prop.
   */
  const prop = (node: WireNode, name: string, value: unknown) => {
    const json = value === undefined ? null : value;
    const schema = declared(props, node.tag, name);
    if (json !== null && Object.hasOwn(props, node.tag) && Option.isNone(schema)) {
      throw new Error(`<${node.tag}> has no prop '${name}'`);
    }
    const encoded =
      json === null
        ? null
        : Option.match(schema, {
            onNone: () => S.decodeUnknownSync(S.Json)(json),
            onSome: (one) => S.encodeUnknownSync(S.toCodecJson(one))(json),
          });
    queue.push({ _tag: "Prop", id: node.id, name, value: encoded });
  };

  const root = make(0, "container");

  const host: Renderer.Host<WireNode> = {
    createElement(tag) {
      const node = make(nextId++, tag);
      queue.push({ _tag: "Create", id: node.id, tag });
      return node;
    },
    createText(text) {
      const node = make(nextId++, "#text");
      queue.push({ _tag: "Text", id: node.id, text });
      return node;
    },
    setText(node, text) {
      queue.push({ _tag: "SetText", id: node.id, text });
    },
    setAttr(node, name, value) {
      prop(node, name, value);
    },
    setProp: prop,
    insertBefore(parent, node, ref) {
      detach(node);
      const at = ref === undefined ? -1 : parent.children.indexOf(ref);
      parent.children.splice(at < 0 ? parent.children.length : at, 0, node);
      node.parent = parent;
      queue.push({
        _tag: "Insert",
        parent: parent.id,
        id: node.id,
        before: ref?.id ?? null,
      });
    },
    remove(node) {
      detach(node);
      forget(node);
      queue.push({ _tag: "Remove", id: node.id });
    },
    parentOf: (node) => node.parent,
    nextOf: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1],
    setEvents(node, handlers, dispatch) {
      node.handlers = handlers;
      node.dispatch = dispatch;
      const events = Object.keys(handlers).sort();
      if (
        events.length === node.listening.length &&
        events.every((e, i) => e === node.listening[i])
      )
        return;
      node.listening = events;
      queue.push({ _tag: "Listen", id: node.id, events });
    },
    elements: "any",
    controlled: new Set(),
    runsMounts: false,
    commit: () => flush(),
  };

  const flush = () => {
    if (queue.length === 0) return;
    const ops = queue;
    queue = [];
    send(ops);
  };

  const event = (id: number, name: string, payload: unknown): boolean => {
    const node = nodes.get(id);
    const handler = node?.handlers[name];
    if (node === undefined || node.dispatch === undefined || handler === undefined) return false;
    const dispatch = node.dispatch;
    // An event whose tag declares no payload Schema is not part of the vocabulary.
    return Option.match(declared(events, node.tag, name), {
      onNone: () => false,
      onSome: (schema) =>
        Option.match(S.decodeUnknownOption(S.toCodecJson(schema))(payload), {
          onNone: () => false,
          onSome: (decoded) => dispatch(name, handler as never, decoded),
        }),
    });
  };

  return {
    host,
    root,
    event,
    flush,
    layer: Layer.merge(Renderer.layer(host), Layer.succeed(Canvas)({})),
  };
};
