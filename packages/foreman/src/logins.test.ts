import { describe, expect, it } from "@effect/vitest";
import { Effect, PlatformError, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { routeOf, spendsName, spendsOf } from "./account.ts";
import { Logins } from "./logins.ts";

/**
 * A machine whose `codex` answers "Logged in using ChatGPT" until the test
 * removes it, as a CLI's own updater does while it swaps its binary.
 */
const codexMachine = () => {
  let installed = true;
  const encode = (text: string) => Stream.make(new TextEncoder().encode(text));
  const spawner = ChildProcessSpawner.make(() => {
    if (!installed) {
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: "codex",
        }),
      );
    }
    const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: encode("Logged in using ChatGPT\n"),
        stderr: encode(""),
        all: encode("Logged in using ChatGPT\n"),
        getInputFd: () => Sink.drain,
        getOutputFd: () => encode(""),
        unref: Effect.succeed(Effect.void),
      }),
    );
  });
  return { spawner, remove: () => (installed = false) };
};

const codexRoute = routeOf({ harness: "codex", model: "gpt-placeholder" });

describe("Logins", () => {
  // The account's name keys its break: a tick that renamed it to its holder
  // would read an account on break as room.
  it.live("a program that cannot be started for a tick keeps the account it last answered", () =>
    Effect.gen(function* () {
      const machine = codexMachine();
      const names = yield* Effect.gen(function* () {
        const logins = yield* Logins.make;
        const before = spendsName(spendsOf(codexRoute, yield* logins.of([codexRoute])));
        yield* logins.expire;
        machine.remove();
        const after = spendsName(spendsOf(codexRoute, yield* logins.of([codexRoute])));
        return [before, after];
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, machine.spawner));
      expect(names).toEqual(["openai subscription", "openai subscription"]);
    }),
  );

  it.live("a program that never answered is unread, and the next tick may read it", () =>
    Effect.gen(function* () {
      const machine = codexMachine();
      machine.remove();
      const spends = yield* Effect.gen(function* () {
        const logins = yield* Logins.make;
        return spendsOf(codexRoute, yield* logins.of([codexRoute]));
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, machine.spawner));
      expect(spends).toMatchObject({ _tag: "Unread", holder: "codex login", permanent: false });
    }),
  );
});
