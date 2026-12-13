#!/usr/bin/env bun
/**
 * Writes the JSON Schema of each UI-contract stream the canvas reads to
 * `contract/<Tag>.schema.json`, from the contract's own Schemas, so the
 * canvas decodes against foreman's definition and holds no copy of it.
 *
 * The schema describes the JSON the server sends: each value is encoded with
 * `Schema.toCodecJson`, the codec Effect RPC's JSON serialization uses, and
 * then written by `foreman/ui-serialization`, which changes only characters
 * inside strings (a lone surrogate or NUL becomes U+FFFD), never a shape.
 *
 * Usage: tools/contract.ts           write the files
 *        tools/contract.ts --check   exit 1 when a file differs from the contract
 */
import { Option, Schema as S } from "effect";
import { RpcSchema } from "effect/rpc";
import { CanvasPlace, Factory, FloorLayoutStream, Pipeline, TaskGraph } from "foreman/ui-contract";
import { Actions, Camera, Event, Floor, Focus, Room, Selection, Views } from "foreman-plugins/contract";

/** The streams the canvas reads, by the schema file each decodes against. */
export const STREAMS = { Factory, FloorLayout: FloorLayoutStream, Pipeline, TaskGraph, PluginFrame: Views } as const;

/** The calls the canvas makes, by schema file: the schema is of the call's payload. */
export const CALLS = { CanvasPlace, PluginEvent: Event, PluginFocus: Focus, PluginSelection: Selection, PluginFloor: Floor, PluginCamera: Camera, PluginRoom: Room, PluginActions: Actions } as const;

/** The JSON a stream's values are sent as, for one Rpc of the contract. */
export const wireSchema = (rpc: (typeof STREAMS)[keyof typeof STREAMS]) => {
  const stream = RpcSchema.getStreamSchemas(rpc.successSchema);
  if (Option.isNone(stream)) throw new Error(`${rpc._tag} is not a stream`);
  return S.toCodecJson(stream.value.success);
};

const documentOf = (codec: S.Top) => JSON.stringify(S.toJsonSchemaDocument(S.toEncoded(codec)), null, 1) + "\n";

/** Every schema file to write: its name and text. */
const files = (): [string, string][] => [
  ...Object.entries(STREAMS).map(([name, rpc]): [string, string] => [name, documentOf(wireSchema(rpc))]),
  ...Object.entries(CALLS).map(([name, rpc]): [string, string] => [name, documentOf(S.toCodecJson(rpc.payloadSchema))]),
];

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const dir = new URL("../contract/", import.meta.url);
  let stale = 0;
  for (const [tag, text] of files()) {
    const path = new URL(`${tag}.schema.json`, dir);
    if (!check) {
      await Bun.write(path, text);
    } else if ((await Bun.file(path).exists() ? await Bun.file(path).text() : "") !== text) {
      console.error(`contract/${tag}.schema.json is stale: run tools/contract.ts`);
      stale++;
    }
  }
  process.exit(stale === 0 ? 0 : 1);
}
