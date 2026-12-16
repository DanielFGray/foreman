import { afterEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TaskError } from "../store.ts";
import { refusals } from "./errors.ts";

afterEach(() => {
  process.exitCode = 0;
});

it.live("a refused command prints one line and sets exit code 1", () =>
  Effect.gen(function* () {
    const printed: Array<string> = [];
    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const original = console.error;
        console.error = (...parts: Array<unknown>) => void printed.push(parts.join(" "));
        return original;
      }),
      () =>
        refusals.TaskError(
          new TaskError({ id: "ts-abc123", detail: "cannot start an item that is done" }),
        ),
      (original) =>
        Effect.sync(() => {
          console.error = original;
        }),
    );
    expect(printed).toEqual(["error: ts-abc123: cannot start an item that is done"]);
    expect(process.exitCode).toBe(1);
  }),
);
