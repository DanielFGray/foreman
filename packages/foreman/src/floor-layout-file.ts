/**
 * The floor layout file: read and rewrite the floor's card order and the
 * canvas's places. Schemas and pure rules live in `floor-layout.ts`.
 */
import { Effect, FileSystem, Option, Schema as S } from "effect";
import {
  EMPTY_LAYOUT,
  editCanvas,
  FloorLayout,
  FloorLayoutFile,
  layoutOf,
  type CanvasEdit,
} from "./floor-layout.ts";
import { Paths } from "./paths.ts";
import { rewrite, type Read } from "./shared-file.ts";

/**
 * The layout as the file states it. A missing file is the empty layout. A file
 * that does not decode is the empty layout too, with the reason: the floor
 * still draws, and a write refuses to replace a file the operator can still fix.
 */
export const readLayoutFile = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(path).pipe(Effect.option);
    if (Option.isNone(text))
      return { value: EMPTY_LAYOUT, error: undefined, text: undefined } as Read<FloorLayout>;
    return yield* S.decodeEffect(S.fromJsonString(FloorLayoutFile))(text.value).pipe(
      Effect.map((file): Read<FloorLayout> => ({
        value: layoutOf(file),
        error: undefined,
        text: text.value,
      })),
      Effect.catch((error) =>
        Effect.succeed<Read<FloorLayout>>({
          value: EMPTY_LAYOUT,
          error: `${path} does not decode: ${error.message}`,
          text: text.value,
        }),
      ),
    );
  });

/** The layout now, for the floor. */
export const readFloorLayout = Effect.gen(function* () {
  const paths = yield* Paths;
  return (yield* readLayoutFile(paths.floorLayout)).value;
});

/** Saves the floor's card order in one write; answers the layout that results. */
export const floorOrder = (input: { readonly order: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const paths = yield* Paths;
    return yield* rewrite(paths.floorLayout, FloorLayout, readLayoutFile, (layout) => ({
      ...layout,
      order: input.order,
    }));
  });

/** Sets or forgets the canvas's places in one write; answers the layout that results. */
export const canvasPlace = (edit: CanvasEdit) =>
  Effect.gen(function* () {
    const paths = yield* Paths;
    return yield* rewrite(paths.floorLayout, FloorLayout, readLayoutFile, (layout) =>
      editCanvas(layout, edit),
    );
  });
