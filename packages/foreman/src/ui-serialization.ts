/**
 * How the UI server writes the contract's messages: Effect RPC's JSON, as
 * I-JSON (RFC 7493), so every string it sends is well-formed Unicode, and
 * with no U+0000, so every client can hold every string it reads.
 *
 * A JS string may hold a lone UTF-16 surrogate (a title cut through an emoji
 * is enough), and `JSON.stringify` sends one as a `\udXXX` escape that strict
 * parsers refuse, which refuses the whole message. The U+0000 rule is kept
 * for a client whose strings end at NUL (C-style strings), which would read
 * a different string than the one sent. So each string and each object key is
 * made sendable first: a lone surrogate becomes U+FFFD, as
 * `String.prototype.toWellFormed` defines, and so does U+0000. Decoding is
 * Effect's own.
 */
import { Layer } from "effect";
import { RpcSerialization } from "effect/rpc";

/** The UI server's serialization: Effect's JSON with sendable strings. */
export const uiSerialization = RpcSerialization.RpcSerialization.of({
  ...RpcSerialization.json,
  makeUnsafe: () => {
    const json = RpcSerialization.json.makeUnsafe();
    return { decode: json.decode, encode: (message) => json.encode(sendable(message)) };
  },
});

export const layerUiSerialization = Layer.succeed(RpcSerialization.RpcSerialization)(
  uiSerialization,
);

/**
 * `value` with every string and object key sendable: well-formed, with no
 * U+0000. Parts that already are come back as they were, so a message with
 * nothing to change is not copied.
 */
export const sendable = (value: unknown): unknown => {
  if (typeof value === "string") return textOf(value);
  if (Array.isArray(value)) {
    const items = value.map(sendable);
    return items.every((item, i) => item === value[i]) ? value : items;
  }
  if (value === null || typeof value !== "object" || !isPlain(value)) return value;
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const fixedKey = textOf(key);
    const fixed = sendable(item);
    changed ||= fixedKey !== key || fixed !== item;
    return [fixedKey, fixed] as const;
  });
  return changed ? Object.fromEntries(entries) : value;
};

const textOf = (text: string): string => {
  const formed = text.isWellFormed() ? text : text.toWellFormed();
  return formed.includes("\u0000") ? formed.replaceAll("\u0000", "\uFFFD") : formed;
};

// The messages are plain JSON data after Effect's encoding; anything else
// (a class instance with its own toJSON) is left for JSON.stringify.
const isPlain = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
