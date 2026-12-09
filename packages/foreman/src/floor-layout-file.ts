/**
 * The floor layout file: read and rewrite where the operator placed each card.
 * Schemas and pure rules live in `floor-layout.ts`.
 */
import { Effect, FileSystem, Option, Schema as S } from "effect";
import {
  EMPTY_LAYOUT,
  editCanvas,
  FloorLayout,
  placeCards,
  type CanvasEdit,
  type PlacedCard,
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
    return yield* S.decodeEffect(S.fromJsonString(FloorLayout))(text.value).pipe(
      Effect.map((value): Read<FloorLayout> => ({ value, error: undefined, text: text.value })),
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

/** Saves the places of `placed` cards in one write; answers the layout that results. */
export const floorPlace = (input: { readonly places: ReadonlyArray<PlacedCard> }) =>
  Effect.gen(function* () {
    const paths = yield* Paths;
    return yield* rewrite(paths.floorLayout, FloorLayout, readLayoutFile, (layout) =>
      placeCards(layout, input.places),
    );
  });

/** Sets or forgets the canvas's places in one write; answers the layout that results. */
export const canvasPlace = (edit: CanvasEdit) =>
  Effect.gen(function* () {
    const paths = yield* Paths;
    return yield* rewrite(paths.floorLayout, FloorLayout, readLayoutFile, (layout) =>
      editCanvas(layout, edit),
    );
  });
