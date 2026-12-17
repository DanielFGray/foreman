import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Option, Scope, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import type { CanvasCommand } from "../../src/contract.ts";
import type { CommandSpec } from "../../src/plugin-host.ts";
import { offerCommands } from "./index.ts";
import { programsOf } from "./terminals.ts";
import { until } from "foreman/test-wait";

const reading = (...projects: Array<string>) =>
  ({
    boxes: projects.map((project) => ({ project, directory: `/work/${project}` })),
  }) as unknown as FactoryView;

describe("open-terminal's commands", () => {
  it.live(
    "one command per program and project follows the reading, and running one opens and attaches",
    () =>
      Effect.gen(function* () {
        const offered = new Map<string, CommandSpec>();
        const opened: Array<unknown> = [];
        const readings = Stream.make(reading("alpha"), reading("alpha", "beta"), reading("beta"));
        const context = {
          command: (spec: CommandSpec) =>
            Effect.acquireRelease(
              Effect.sync(() => void offered.set(spec.id, spec)),
              () => Effect.sync(() => void offered.delete(spec.id)),
            ),
        };
        const open = async (request: { project: string; directory: string }) => {
          opened.push(request.project);
          return `t-${request.project}`;
        };
        const scope = Scope.makeUnsafe();
        yield* Effect.forkIn(
          offerCommands(context, Stream.concat(readings, Stream.never), programsOf([]), open),
          scope,
        );
        yield* until(
          () => [...offered.keys()].join() === "open:beta:shell",
          "the last reading's command",
        );
        // The last reading is the one that stands: alpha's commands were dropped.
        expect([...offered.keys()]).toEqual(["open:beta:shell"]);
        const command = offered.get("open:beta:shell");
        expect(command?.title).toBe("open shell in beta");
        const result = yield* command?.run ?? Effect.succeedNone;
        expect(result).toEqual(Option.some<CanvasCommand>({ _tag: "Attach", address: "t-beta" }));
        expect(opened).toEqual(["beta"]);
        yield* Scope.close(scope, Exit.void);
        expect([...offered.keys()]).toEqual([]);
      }),
  );

  it.live("a terminal that does not start answers no Command", () =>
    Effect.gen(function* () {
      const offered: Array<CommandSpec> = [];
      const scope = Scope.makeUnsafe();
      yield* Effect.forkIn(
        offerCommands(
          {
            command: (spec) => Effect.sync(() => void offered.push(spec)),
          },
          Stream.concat(Stream.make(reading("alpha")), Stream.never),
          programsOf([]),
          () => Promise.reject(new Error("hc is gone")),
        ),
        scope,
      );
      yield* until(() => offered.length === 1, "the command");
      expect(yield* offered[0]?.run ?? Effect.succeedNone).toEqual(Option.none());
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
