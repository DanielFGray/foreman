/**
 * palette: foreman's projects and open tasks, in the palette of the program
 * that runs the plugins (`trellis/palette`). They come from foreman's factory
 * reading, so they are there only while foreman's connection is up.
 */
import { Stream } from "effect";
import { definePlugin } from "trellis";
import { Palette } from "trellis/palette";
import { Factory } from "../../src/foreman-client.ts";
import { Selection } from "../../src/selection.ts";
import { entriesOf } from "./entries.ts";

export default definePlugin({
  id: "foreman-palette",
  inject: { factory: Factory, selection: Selection, palette: Palette },
  activate: ({ factory, selection, palette }) =>
    palette.add(
      factory.pipe(
        Stream.map((view) => entriesOf(view, selection)),
        // A reading that stops flowing is the plugin deactivating.
        Stream.catchCause(() => Stream.empty),
      ),
    ),
});
