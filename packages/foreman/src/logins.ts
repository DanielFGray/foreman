import { fileURLToPath } from "node:url";
import { BunServices } from "@effect/platform-bun";
import { Context, Duration, Effect, Layer, Option, Ref, Result, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  antigravityLoginFrom,
  claudeLoginFrom,
  codexLoginFrom,
  cursorLoginFrom,
  keepAnswered,
  NO_LOGINS,
  opencodeConnectionsFrom,
  programOf,
  type LoginReading,
  type Route,
  type SoleLogin,
  type Spends,
  unread,
} from "./account.ts";

/**
 * How long one status command may take. The tick waits for the logins before
 * it reads the seats, so a command that never answers would stop the fleet,
 * as a quota probe would (`boundedBy` in `src/quota.ts`).
 */
const LOGIN_TIMEOUT = Duration.seconds(30);

/**
 * Where every status command runs: foreman's own package, which always exists.
 * opencode's background service starts the MCP servers and file watchers of
 * each folder a client calls from and keeps them, so a check run in the
 * caller's folder would leave a set behind in every worktree.
 */
export const LOGIN_FOLDER = fileURLToPath(new URL("..", import.meta.url));

/**
 * The logins the harnesses hold, read from each program's own status command.
 *
 * Never from a credential file: the status command is the program's own answer
 * about which login it will use, and it prints no secret foreman decodes. The
 * reading is held until `expire`, so one tick reads each program once however
 * many seats and observations ask, and a one-shot command reads once. A
 * program that fails for now answers with the login it last gave
 * (`keepAnswered`).
 */
export class Logins extends Context.Service<Logins>()("Logins", {
  make: Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const held = yield* Ref.make<LoginReading>(NO_LOGINS);
    // Every program's last answered login, kept through `expire`: a tick whose
    // status command fails for now reads the account it read before.
    const answered = yield* Ref.make<LoginReading>(NO_LOGINS);

    /** Every line the program wrote and its exit code: codex answers on stderr, agy by exit code. */
    const output = (program: string, args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const process = yield* spawner.spawn(
          ChildProcess.make(program, args, {
            cwd: LOGIN_FOLDER,
            stdout: "pipe",
            stderr: "pipe",
          }),
        );
        const [exitCode, stdout, stderr] = yield* Effect.all(
          [
            process.exitCode,
            Stream.decodeText(process.stdout).pipe(Stream.mkString),
            Stream.decodeText(process.stderr).pipe(Stream.mkString),
          ],
          { concurrency: 3 },
        );
        return { exitCode: Number(exitCode), stdout, stderr };
      }).pipe(Effect.scoped);

    /**
     * Runs a status command and reads its answer with `read`. A program that
     * will not start, or does not answer in time, may answer next tick. Neither
     * failure echoes the program's output.
     */
    const ask = <A>(
      holder: string,
      program: string,
      args: ReadonlyArray<string>,
      read: (answer: {
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
      }) => A,
      failed: (spends: Spends) => A,
    ) =>
      output(program, args).pipe(
        Effect.map(read),
        Effect.timeoutOrElse({
          duration: LOGIN_TIMEOUT,
          orElse: () =>
            Effect.succeed(
              failed(
                unread(
                  holder,
                  `${program} gave no answer in ${Duration.format(LOGIN_TIMEOUT)}`,
                  false,
                ),
              ),
            ),
        }),
        // A program that cannot be spawned may be mid-update: a CLI's own
        // updater swaps its binary under a running fleet. The next tick may
        // start it again, so the failure is transient. Its error carries
        // nothing to show.
        Effect.orElseSucceed(() =>
          failed(unread(holder, `${program} could not be started`, false)),
        ),
      );

    const readSole = (program: SoleLogin): Effect.Effect<Spends> =>
      program === "claude"
        ? ask(
            "claude login",
            "claude",
            ["auth", "status", "--json"],
            (answer) => claudeLoginFrom(answer.stdout),
            (spends) => spends,
          )
        : program === "codex"
          ? ask(
              "codex login",
              "codex",
              ["login", "status"],
              (answer) => codexLoginFrom(`${answer.stdout}\n${answer.stderr}`),
              (spends) => spends,
            )
          : program === "antigravity"
            ? ask(
                "antigravity login",
                "agy",
                ["login", "--status"],
                (answer) => antigravityLoginFrom(answer.exitCode),
                (spends) => spends,
              )
            : ask(
                "cursor login",
                "cursor-agent",
                ["status", "--format", "json"],
                (answer) => cursorLoginFrom(answer.stdout),
                (spends) => spends,
              );

    const readOpencode = ask(
      "opencode login",
      "opencode",
      ["auth", "list", "--format", "json"],
      (answer) => opencodeConnectionsFrom(answer.stdout),
      (spends) => Result.fail(spends),
    );

    /**
     * The logins `routes` need. A program the held reading already answers is
     * not asked again; the rest are asked at once and added to it.
     */
    const of = (routes: ReadonlyArray<Route>) =>
      Effect.gen(function* () {
        const reading = yield* Ref.get(held);
        const wanted = new Set(routes.flatMap((route) => Option.toArray(programOf(route))));
        const sole = [...wanted].filter(
          (program): program is SoleLogin => program !== "opencode" && !reading.sole.has(program),
        );
        const opencode = wanted.has("opencode") && Option.isNone(reading.opencode);
        if (sole.length === 0 && !opencode) return reading;
        const [answers, connections] = yield* Effect.all(
          [
            Effect.forEach(
              sole,
              (program) =>
                readSole(program).pipe(Effect.map((spends) => [program, spends] as const)),
              { concurrency: "unbounded" },
            ),
            opencode ? Effect.asSome(readOpencode) : Effect.succeedNone,
          ],
          { concurrency: 2 },
        );
        const known = yield* Ref.get(answered);
        const next = yield* Ref.updateAndGet(held, (current) =>
          keepAnswered(known, {
            sole: new Map([...current.sole, ...answers]),
            opencode: Option.orElse(current.opencode, () => connections),
          }),
        );
        yield* Ref.set(answered, {
          sole: new Map([...known.sole, ...next.sole]),
          opencode: Option.orElse(next.opencode, () => known.opencode),
        });
        return next;
      });

    /** Forgets the held reading, so the next `of` asks each program again. */
    const expire = Ref.set(held, NO_LOGINS);

    return { of, expire } as const;
  }),
}) {
  /** Logins read from the programs on this machine. */
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BunServices.layer));

  /** Logins that always answer `reading`, for a test that names its accounts. */
  static readonly layerFixed = (reading: LoginReading) =>
    Layer.succeed(this, { of: () => Effect.succeed(reading), expire: Effect.void });
}

/** A reading in which each program answers with the given login. */
export const loginsOf = (input: {
  readonly sole?: ReadonlyArray<readonly [SoleLogin, Spends]>;
  readonly opencode?: ReadonlyArray<readonly [string, string]>;
}): LoginReading => ({
  sole: new Map(input.sole ?? []),
  opencode: Option.fromNullishOr(input.opencode).pipe(
    Option.map((connections) => Result.succeed(new Map(connections))),
  ),
});
