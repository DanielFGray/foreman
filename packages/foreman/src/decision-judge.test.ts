import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { DecisionJudge } from "./decision-judge.ts";

const DECISIONS = [
  { task: "ts-1", question: "Which database?", description: "", answer: "Use sqlite." },
];
const QUESTION = { title: "What holds the data?", description: "" };

/** Runs one judge call over a `claude` that replies as given, and records what it was run with. */
const judged = (reply: { readonly code: number; readonly out: string; readonly err?: string }) => {
  const runs: Array<{ command: string; args: ReadonlyArray<unknown>; stdin: string }> = [];
  const encode = (text: string) => Stream.make(new TextEncoder().encode(text));
  const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(reply.code));
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("piped");
      const { stdin } = command.options as { stdin: Stream.Stream<Uint8Array> };
      runs.push({
        command: command.command,
        args: command.args,
        stdin: yield* Stream.mkString(Stream.decodeText(stdin)).pipe(Effect.orDie),
      });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: undefined as never,
        stdout: encode(reply.out),
        stderr: encode(reply.err ?? ""),
        all: encode(reply.out),
        getInputFd: () => undefined as never,
        getOutputFd: () => encode(""),
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const call = DecisionJudge.use(({ judge }) => judge(QUESTION, DECISIONS)).pipe(
    Effect.provide(
      DecisionJudge.layer.pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      ),
    ),
  );
  return { call, runs };
};

describe("DecisionJudge.layer", () => {
  it.effect("sends the question on stdin and decodes the structured output", () =>
    Effect.gen(function* () {
      const verdict = { match: "ts-1" };
      const { call, runs } = judged({
        code: 0,
        out: JSON.stringify({ type: "result", structured_output: verdict }),
      });

      expect(yield* call).toEqual(verdict);
      expect(runs).toHaveLength(1);
      const [run] = runs;
      expect(run!.command).toBe("claude");
      expect(JSON.parse(run!.stdin)).toEqual({ question: QUESTION, decisions: DECISIONS });
      expect(run!.args).toEqual([
        "-p",
        "--model",
        "haiku",
        "--safe-mode",
        "--tools",
        "",
        "--no-session-persistence",
        "--system-prompt",
        expect.stringContaining("same choice"),
        "--output-format",
        "json",
        "--json-schema",
        expect.any(String),
      ]);
      expect(JSON.parse(run!.args.at(-1) as string)).toEqual({
        type: "object",
        properties: { match: { anyOf: [{ type: "string" }, { type: "null" }] } },
        required: ["match"],
        additionalProperties: false,
      });
    }),
  );

  it.effect("fails with what claude printed on both streams when it exits non-zero", () =>
    Effect.gen(function* () {
      const { call } = judged({ code: 1, out: "Not logged in", err: "warning: no account" });
      const error = yield* Effect.flip(call);
      expect(error._tag).toBe("JudgeError");
      expect(error.message).toBe("claude exited 1: warning: no account Not logged in");
    }),
  );

  it.effect("fails with a JudgeError on a reply that is not the JSON asked for", () =>
    Effect.gen(function* () {
      for (const out of ["not json", '{"result":"no structured output"}']) {
        const error = yield* Effect.flip(judged({ code: 0, out }).call);
        expect(error._tag).toBe("JudgeError");
      }
    }),
  );
});
