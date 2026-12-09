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
import { Layer, Schema as S } from "effect";
import * as Renderer from "effect/ui/Renderer";
import type { Op } from "./contract.ts";
import { Canvas } from "./vocabulary.ts";

/** One node of the host's copy of the view's tree. */
export interface WireNode {
  readonly id: number;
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
   * Run the handler a client event names. True when a handler took it; an
   * event for a node that is gone or does not listen is dropped, and false.
   */
  readonly event: (node: number, name: string, payload: unknown) => boolean;
  /** Send the queued ops now. The renderer calls this at each commit. */
  readonly flush: () => void;
  /** The `Canvas` marker a root of the foreman vocabulary requires. */
  readonly layer: Layer.Layer<Canvas | Renderer.Renderer>;
}

const isJson = S.is(S.Json);

/**
 * A WireHost that gives each non-empty commit to `send`, in order. A prop
 * value that is not JSON is a defect at the renderer's call site.
 */
export const makeWireHost = (send: (ops: ReadonlyArray<Op>) => void): WireHost => {
  let nextId = 1;
  let queue: Array<Op> = [];
  const nodes = new Map<number, WireNode>();

  const make = (id: number): WireNode => {
    const node: WireNode = {
      id,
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

  const prop = (node: WireNode, name: string, value: unknown) => {
    const json = value === undefined ? null : value;
    if (!isJson(json)) {
      throw new Error(`prop '${name}' is not JSON: ${String(value)}`);
    }
    queue.push({ _tag: "Prop", id: node.id, name, value: json });
  };

  const root = make(0);

  const host: Renderer.Host<WireNode> = {
    createElement(tag) {
      const node = make(nextId++);
      queue.push({ _tag: "Create", id: node.id, tag });
      return node;
    },
    createText(text) {
      const node = make(nextId++);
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
    return node.dispatch(name, handler as never, payload);
  };

  return {
    host,
    root,
    event,
    flush,
    layer: Layer.merge(Renderer.layer(host), Layer.succeed(Canvas)({})),
  };
};
