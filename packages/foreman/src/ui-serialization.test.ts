import { describe, expect, test } from "@effect/vitest";
import { sendable, uiSerialization } from "./ui-serialization.ts";

const LONE_LEAD = "\ud83d";
const LONE_TRAIL = "\ude00";

describe("the UI server's serialization", () => {
  test("sends a lone surrogate in a value or a key as U+FFFD", () => {
    const message = {
      _tag: "Chunk",
      requestId: "1",
      values: [{ label: `cut ${LONE_LEAD}`, cards: { [`p${LONE_TRAIL}`]: { x: 1, y: 2 } } }],
    };
    const text = uiSerialization.makeUnsafe().encode(message) as string;
    expect(text).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(JSON.parse(text)).toEqual({
      _tag: "Chunk",
      requestId: "1",
      values: [{ label: "cut �", cards: { "p�": { x: 1, y: 2 } } }],
    });
  });

  test("sends U+0000 as U+FFFD", () => {
    const text = uiSerialization
      .makeUnsafe()
      .encode({ values: [{ [`k\u0000`]: `a\u0000b` }] }) as string;
    expect(JSON.parse(text)).toEqual({ values: [{ "k\uFFFD": "a\uFFFDb" }] });
  });

  test("keeps a well-formed message as it is, paired surrogates included", () => {
    const message = { values: [{ label: "😀 ok", n: 1, none: null, list: ["a"] }] };
    expect(sendable(message)).toBe(message);
    expect(JSON.parse(uiSerialization.makeUnsafe().encode(message) as string)).toEqual(message);
  });

  test("decodes as Effect's JSON does", () => {
    const parser = uiSerialization.makeUnsafe();
    expect(parser.decode('{"_tag":"Ack","requestId":"1"}')).toEqual([
      { _tag: "Ack", requestId: "1" },
    ]);
  });
});
