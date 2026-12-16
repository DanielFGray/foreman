import { describe, expect, layer } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Option, Path } from "effect";
import { SERVE_NOT_RUNNING, serveNotice } from "./serve-notice.ts";
import { holdLock, lockPath } from "./serve-lock.ts";

layer(BunServices.layer)("serveNotice", (it) => {
  it.effect("is none while a serve holds the lock beside the state file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "serve-notice-" });
      const state = path.join(dir, "state.json");
      const notice = yield* Effect.scoped(
        holdLock(lockPath(state)).pipe(Effect.andThen(serveNotice(state))),
      );
      expect(notice).toEqual(Option.none());
    }),
  );

  it.effect("says serve is not running when no serve holds the lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "serve-notice-" });
      const state = path.join(dir, "state.json");
      expect(yield* serveNotice(state)).toEqual(Option.some(SERVE_NOT_RUNNING));
    }),
  );
});
