#!/usr/bin/env bun
/**
 * Writes Factory values for the decode check (`scripts/check-decode`):
 *
 * - `positive.jsonl`: `count` values from Effect's Arbitrary for the Factory
 *   stream's success Schema, each encoded as the server sends it.
 * - `negative.jsonl`: positive values with one mutation each that the
 *   contract refuses, as `{ kind, path, value }`. Effect itself is the ground
 *   truth: a mutant is kept only when the wire Schema fails to decode it.
 * - `projection.jsonl`: per positive value, what the canvas reads of it.
 *
 * With `--well-formed`, every string is made well-formed Unicode with no NUL
 * (`toWellFormed`, then U+0000 as U+FFFD) after sampling. That is not the
 * check: it is a diagnostic that tells a limit of Godot's JSON parser apart
 * from a fault of the decoder. Each changed value must still decode in Effect.
 *
 * Usage: tools/arbitrary.ts <out-dir> [count=1000] [seed=1] [--well-formed]
 */
import { Arbitrary, Effect, Exit, Option, Schema as S } from "effect";
import { RpcSchema } from "effect/rpc";
import { Factory } from "foreman/ui-contract";
import { wireSchema } from "./contract.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--well-formed");
const wellFormed = process.argv.includes("--well-formed");
const [dir, countArg = "1000", seedArg = "1"] = args;
if (dir === undefined) {
  console.error("usage: tools/arbitrary.ts <out-dir> [count] [seed]");
  process.exit(2);
}
const count = Number(countArg);
const seed = Number(seedArg);

const stream = RpcSchema.getStreamSchemas(Factory.successSchema);
if (Option.isNone(stream)) throw new Error("Factory is not a stream");
const wire = wireSchema(Factory);
const encode = S.encodeSync(wire);
const refuses = (value: unknown) => Exit.isFailure(S.decodeUnknownExit(wire)(value));

const values = await Effect.runPromise(
  Arbitrary.sampleEffect(Arbitrary.schema(stream.value.success), { count, seed }),
);
/** `value` with every string well-formed and free of NUL. */
const wellFormedOf = (value: unknown): unknown =>
  typeof value === "string"
    ? value.toWellFormed().replaceAll("\u0000", "\uFFFD")
    : Array.isArray(value)
      ? value.map(wellFormedOf)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [wellFormedOf(k), wellFormedOf(v)]))
        : value;

const encoded = values.map((value) => {
  const sent = encode(value) as Record<string, unknown>;
  if (!wellFormed) return sent;
  const changed = wellFormedOf(sent) as Record<string, unknown>;
  if (refuses(changed)) throw new Error("a well-formed copy no longer decodes in Effect");
  return changed;
});

/** What the canvas reads of a Factory value. */
export const projectionOf = (factory: any) =>
  factory.boxes.map((box: any) => ({
    project: box.project,
    tokens: box.tokens.map((token: any) => ({
      key: token.key,
      node: token.node,
      state: token.state,
      terminal: token.terminal,
    })),
  }));

// A small deterministic generator for picking mutation sites.
let state = seed >>> 0 || 1;
const random = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 2 ** 32;
};
const pick = <A>(items: ReadonlyArray<A>): A => items[Math.floor(random() * items.length)]!;

type Path = Array<string | number>;
/** Every object in `value` with its path, the root included. */
const objectsIn = (value: unknown, path: Path = []): Array<{ path: Path; object: Record<string, unknown> }> => {
  if (value === null || typeof value !== "object") return [];
  const here = Array.isArray(value) ? [] : [{ path, object: value as Record<string, unknown> }];
  const entries = Array.isArray(value) ? value.map((v, i) => [i, v] as const) : Object.entries(value);
  return [...here, ...entries.flatMap(([k, v]) => objectsIn(v, [...path, k]))];
};
const at = (root: unknown, path: Path): any => path.reduce((v: any, k) => v[k], root);

const MUTATIONS = {
  "drop key": (object: Record<string, unknown>, key: string) => void delete object[key],
  "wrong type": (object: Record<string, unknown>, key: string) => {
    const v = object[key];
    object[key] = typeof v === "string" ? 7 : typeof v === "number" ? "7" : typeof v === "boolean" ? "true" : Array.isArray(v) ? {} : v === null ? [] : "x";
  },
  "outside the literals": (object: Record<string, unknown>, key: string) => {
    object[key] = "no-such-literal";
  },
  "non-integer": (object: Record<string, unknown>, key: string) => {
    object[key] = (object[key] as number) + 0.5;
  },
  "null not allowed": (object: Record<string, unknown>, key: string) => {
    object[key] = null;
  },
} as const;
type Kind = keyof typeof MUTATIONS;
// Fields known to be literal unions or integers, so those mutations have targets.
const LITERAL_KEYS = new Set(["lane", "state", "scope", "lanes"]);
const INT_KEYS = new Set(["slots", "running", "column", "row", "count", "port"]);

const negatives: Array<{ kind: Kind; path: string; value: unknown }> = [];
const tokenSites = { tried: 0 };
for (let attempt = 0; negatives.length < 300 && attempt < 20000; attempt++) {
  const base = structuredClone(encoded[attempt % encoded.length]!);
  const kind = pick(Object.keys(MUTATIONS) as Kind[]);
  const preferTokens = attempt % 3 === 0;
  let sites = objectsIn(base).filter(({ object }) => Object.keys(object).length > 0);
  // A literal or integer mutation needs a site that holds such a field.
  const eligible = kind === "outside the literals" ? LITERAL_KEYS : kind === "non-integer" ? INT_KEYS : null;
  if (eligible !== null) {
    sites = sites.filter(({ object }) => Object.keys(object).some((k) => eligible.has(k)));
  }
  if (preferTokens) {
    const inTokens = sites.filter(({ path }) => path[0] === "boxes" && path.includes("tokens"));
    if (inTokens.length > 0) sites = inTokens;
    tokenSites.tried++;
  }
  if (sites.length === 0) continue;
  const site = pick(sites);
  let keys = Object.keys(site.object);
  if (kind === "outside the literals") keys = keys.filter((k) => LITERAL_KEYS.has(k) && typeof site.object[k] === "string");
  if (kind === "non-integer") keys = keys.filter((k) => INT_KEYS.has(k) && typeof site.object[k] === "number");
  if (kind === "null not allowed") keys = keys.filter((k) => site.object[k] !== null);
  if (keys.length === 0) continue;
  const key = pick(keys);
  const target = at(base, site.path);
  MUTATIONS[kind](target, key);
  if (!refuses(base)) continue;
  negatives.push({ kind, path: ["$", ...site.path, key].join("."), value: base });
}

const lines = (items: ReadonlyArray<unknown>) => items.map((item) => JSON.stringify(item)).join("\n") + "\n";
await Bun.write(`${dir}/positive.jsonl`, lines(encoded));
await Bun.write(`${dir}/negative.jsonl`, lines(negatives));
await Bun.write(`${dir}/projection.jsonl`, lines(encoded.map(projectionOf)));

const kinds = Object.fromEntries(
  (Object.keys(MUTATIONS) as Kind[]).map((k) => [k, negatives.filter((n) => n.kind === k).length]),
);
const inTokens = negatives.filter((n) => n.path.includes(".tokens.")).length;
const tokensTotal = encoded.reduce((n, f: any) => n + f.boxes.reduce((m: number, b: any) => m + b.tokens.length, 0), 0);
console.log(
  `generated ${encoded.length} positive values (seed ${seed}, ${tokensTotal} tokens in all), ` +
    `${negatives.length} negatives (${inTokens} inside a token) by kind ${JSON.stringify(kinds)}`,
);
