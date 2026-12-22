/** selection: holds what the operator selected (`src/selection.ts`), for every page. */
import { Effect, Option, SubscriptionRef } from "effect";
import { definePlugin, provide } from "trellis";
import { Selection, type Selectable } from "../../src/selection.ts";

export default definePlugin({
  id: "selection",
  provide: [Selection],
  activate: () =>
    SubscriptionRef.make(Option.none<Selectable>()).pipe(
      Effect.flatMap((selection) => provide(Selection, selection)),
    ),
});
