/**
 * `foreman runs record <terminal>`: writes the run of an agent a person started
 * by hand, so it counts in the record the ladder is chosen from.
 *
 * The dispatcher writes its own runs. A hand-launched delegate has no row
 * unless someone writes one, and the terminal the agent runs in already says
 * which task it works, what harness and model it launched with, when it
 * started, and (in its worktree) which commits it wrote. The flags say what the
 * run produced.
 */
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Clock, Console, Effect, Option, Schema as S, Stream } from "effect";
import { basename } from "node:path";
import {
  AGENT_WORK,
  AUTHOR_WORK,
  type CommitRangeInput,
  DEFECT_KINDS,
  DEFECTS,
  OUTCOMES,
  type DefectKind,
  type HandRunInput,
  type Item,
} from "tasks";
import { Refused } from "./errors.ts";
import { AgentStatus } from "./hc.ts";
import { Records } from "./records.ts";
import { Registry, type SeatName } from "./registry.ts";
import { harnessProgram } from "./harness.ts";
import { parseRange, rangeNamed, rangeOfWorktree, type WorktreeRange } from "./runs-commits.ts";
import { Tracker } from "./tracker.ts";

/**
 * The fields of `hc get <terminal> --json` a hand run and an agent's history
 * read: where the terminal runs, what launched in it, and the program's name.
 */
export const HandTerminal = S.Struct({
  address: S.String,
  created_ms: S.Finite,
  cwd: S.optional(S.String),
  /** What `hc run` launched, kept after the program exits. */
  argv: S.optional(S.Array(S.String)),
  labels: S.Record(S.String, S.String),
  foreground: S.optional(
    S.NullOr(S.Struct({ argv: S.Array(S.String), cwd: S.optional(S.String) })),
  ),
  status: S.optional(S.NullOr(AgentStatus)),
});
export type HandTerminal = typeof HandTerminal.Type;

/** The flags as the command line gave them, before any is checked. */
export interface RawFlags {
  readonly work: string;
  readonly outcome: string;
  readonly size: number;
  readonly rounds: number;
  readonly accurate: boolean;
  readonly inaccurate: boolean;
  readonly model: Option.Option<string>;
  readonly notes: Option.Option<string>;
  readonly defects: ReadonlyArray<string>;
}

/** The flags once each has been checked: the values the run row is written from. */
export interface CheckedFlags {
  readonly work: (typeof AGENT_WORK)[number];
  readonly outcome: (typeof OUTCOMES)[number];
  readonly size: number;
  readonly rounds: number;
  readonly accurate: boolean;
  readonly model: Option.Option<string>;
  readonly notes: Option.Option<string>;
  readonly defects: ReadonlyArray<{ readonly kind: DefectKind; readonly detail: string }>;
}

/** The value a flag took, if it is one of `allowed`; otherwise a refusal that lists the allowed values. */
export const oneOf = <const V extends string>(
  flag: string,
  value: string,
  allowed: ReadonlyArray<V>,
): Effect.Effect<V, Refused> => {
  const found = allowed.find((candidate) => candidate === value);
  return found === undefined
    ? Effect.fail(
        new Refused({ detail: `--${flag} must be one of: ${allowed.join(", ")} (got "${value}")` }),
      )
    : Effect.succeed(found);
};

/** One `kind:detail` defect, with the kind checked against the defects table's list. */
const defectOf = (text: string) => {
  const colon = text.indexOf(":");
  const kind = colon < 0 ? text : text.slice(0, colon);
  const detail = colon < 0 ? "" : text.slice(colon + 1);
  return Effect.gen(function* () {
    const checked = yield* oneOf("defect", kind, DEFECT_KINDS);
    if (detail.trim() === "") {
      return yield* new Refused({
        detail: `--defect ${text} needs a detail after the kind: kind:detail`,
      });
    }
    return { kind: checked, detail };
  });
};

/**
 * Every flag checked before the terminal is read or anything is written, so a
 * wrong value costs nothing but its refusal.
 */
export const checkFlags = (flags: RawFlags): Effect.Effect<CheckedFlags, Refused> =>
  Effect.gen(function* () {
    if (flags.accurate === flags.inaccurate) {
      return yield* new Refused({ detail: "give exactly one of --accurate or --inaccurate" });
    }
    if (flags.size < 1) {
      return yield* new Refused({ detail: `--size must be at least 1 (got ${flags.size})` });
    }
    if (flags.rounds < 0) {
      return yield* new Refused({ detail: `--rounds cannot be negative (got ${flags.rounds})` });
    }
    const work = yield* oneOf("work", flags.work, AGENT_WORK);
    const outcome = yield* oneOf("outcome", flags.outcome, OUTCOMES);
    const defects = yield* Effect.all(flags.defects.map(defectOf));
    return {
      work,
      outcome,
      size: flags.size,
      rounds: flags.rounds,
      accurate: flags.accurate,
      model: flags.model,
      notes: flags.notes,
      defects,
    };
  });

/**
 * The model a terminal's agent launched with: the value after `--model` (or
 * codex's and opencode's short `-m`) in the argv of the program running now,
 * else in the argv the terminal was launched with (an agent started directly
 * keeps no foreground program, and an agent that has exited keeps only this),
 * else the `--model` flag. Refused when none names a model.
 */
export const modelOf = (terminal: HandTerminal, flag: Option.Option<string>) => {
  const named = [terminal.foreground?.argv, terminal.argv].reduce(
    (found, argv) =>
      Option.orElse(found, () => {
        const at = argv?.findIndex((arg) => arg === "--model" || arg === "-m") ?? -1;
        return at < 0 ? Option.none<string>() : Option.fromNullishOr(argv?.[at + 1]);
      }),
    Option.none<string>(),
  );
  return Effect.fromOption(Option.orElse(named, () => flag)).pipe(
    Effect.mapError(
      () =>
        new Refused({
          detail: `no --model in the launch argv of ${terminal.address}; pass --model <provider/model>`,
        }),
    ),
  );
};

/**
 * The seat a hand run ran in. A model name listed in one harness is that seat.
 * A name listed in several (the same id in two harnesses) is told apart by the
 * terminal's program, which `harnessProgram` names for each harness. A model
 * with no row is refused rather than filed under a guessed pool.
 */
export const seatOfHand = (
  terminal: HandTerminal,
  model: string,
  seats: ReadonlyArray<SeatName>,
): Effect.Effect<SeatName, Refused> => {
  if (seats.length === 1) return Effect.succeed(seats[0]!);
  if (seats.length === 0) {
    return Effect.fail(
      new Refused({
        detail: `model ${model} has no row in the models table; add it before recording its run: foreman models add ${model} --harness <kind> --provider <id> --pool <name>`,
      }),
    );
  }
  const program = basename(terminal.foreground?.argv[0] ?? terminal.argv?.[0] ?? "");
  const matched = seats.filter((seat) => harnessProgram(seat.harness) === program);
  return matched.length === 1
    ? Effect.succeed(matched[0]!)
    : Effect.fail(
        new Refused({
          detail: `model ${model} is listed in ${seats.map((seat) => seat.harness).join(", ")}; the terminal's program ${program || "(none)"} does not say which one ran it`,
        }),
      );
};

/**
 * The commits to store with a hand run, from what its worktree gave. A run
 * that closed `committed` as an author wrote commits, so a worktree that gives
 * none (it is gone, shares no history, or its fork point is already the tip
 * because the branch landed) is refused: storing the run would lose the commits
 * for good. `--range` names them. Any other run records without commits and
 * says why.
 */
export const rangeToStore = (
  flags: Pick<CheckedFlags, "work" | "outcome">,
  written: WorktreeRange,
): Effect.Effect<
  { readonly range: CommitRangeInput | undefined; readonly note: string },
  Refused
> => {
  if (written._tag === "Range" && written.range.commits.length > 0) {
    return Effect.succeed({
      range: written.range,
      note: `recorded ${written.range.commits.length} commits since ${written.range.forkPoint?.slice(0, 8)}`,
    });
  }
  const reason =
    written._tag === "None"
      ? written.reason
      : `the worktree holds no commits beyond ${written.range.forkPoint?.slice(0, 8)} (its fork point is its tip, or none were written since the run started)`;
  return AUTHOR_WORK.some((work) => work === flags.work) && flags.outcome === "committed"
    ? Effect.fail(
        new Refused({
          detail: `no run written: ${reason}. Name the run's commits with --range <base>..<tip>`,
        }),
      )
    : Effect.succeed({ range: undefined, note: `recorded no commits: ${reason}` });
};

/** The run a hand-launched agent made, in the row shape `Runs.recordHandRun` writes. */
export const handRunFor = (input: {
  readonly terminal: HandTerminal;
  readonly task: Pick<Item, "id" | "project" | "title">;
  readonly flags: CheckedFlags;
  readonly model: string;
  readonly registered: { readonly pool: string; readonly harness: string };
  readonly closedAt: Date;
  /** The commits the agent wrote, when its worktree could be read. */
  readonly range?: CommitRangeInput | undefined;
}): HandRunInput => ({
  project: input.task.project,
  task: input.task.id,
  slice: input.task.title,
  kind: input.registered.harness,
  pool: input.registered.pool,
  model: input.model,
  work: input.flags.work,
  outcome: input.flags.outcome,
  startedAt: new Date(input.terminal.created_ms),
  closedAt: input.closedAt,
  rounds: input.flags.rounds,
  size: input.flags.size,
  reportAccurate: input.flags.accurate,
  notes: Option.getOrUndefined(input.flags.notes),
  defects: input.flags.defects,
  range: input.range,
});

/** Runs `hc get <address> --json` and decodes the terminal it prints. */
export const readTerminal = (address: string) =>
  Effect.gen(function* () {
    const { exitCode, stdout, stderr } = yield* Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const process = yield* spawner.spawn(ChildProcess.make("hc", ["get", address, "--json"]));
        const [code, out, err] = yield* Effect.all(
          [
            process.exitCode,
            Stream.decodeText(process.stdout).pipe(Stream.mkString),
            Stream.decodeText(process.stderr).pipe(Stream.mkString),
          ],
          { concurrency: 3 },
        );
        return { exitCode: Number(code), stdout: out, stderr: err };
      }),
    ).pipe(
      Effect.mapError(
        (cause) => new Refused({ detail: `could not run hc get ${address}: ${String(cause)}` }),
      ),
    );
    if (exitCode !== 0) {
      return yield* new Refused({
        detail: `hc get ${address} exited ${exitCode}: ${stderr.trim()}`,
      });
    }
    return yield* S.decodeEffect(S.fromJsonString(HandTerminal))(stdout).pipe(
      Effect.mapError(() => new Refused({ detail: `hc get ${address} did not print a terminal` })),
    );
  });

/** The task the terminal's `fm.task` label names, which the tracker must hold. */
const taskOf = (terminal: HandTerminal) =>
  Effect.gen(function* () {
    const id = terminal.labels["fm.task"];
    if (id === undefined) {
      return yield* new Refused({
        detail: `terminal ${terminal.address} has no fm.task label; set it with hc label ${terminal.address} fm.task=<id>`,
      });
    }
    const tracker = yield* Tracker;
    return yield* Effect.fromOption(yield* tracker.lookup(id)).pipe(
      Effect.mapError(() => new Refused({ detail: `no task ${id} in the store` })),
    );
  });

const terminal = Argument.String("terminal").pipe(
  Argument.withDescription("The hc terminal the agent ran in, such as t7 or a name"),
);

const work = Flag.String("work").pipe(
  Flag.withDescription(`The work the run did: ${AGENT_WORK.join(", ")}`),
);

const outcome = Flag.String("outcome").pipe(
  Flag.withDescription(`How the run closed: ${OUTCOMES.join(", ")}`),
);

const size = Flag.Int("size").pipe(
  Flag.withDescription("The slice's size: 1 one file or rule, 2 one package, 3 crosses packages"),
);

const rounds = Flag.Int("rounds").pipe(Flag.withDescription("Correction rounds the task took"));

const accurate = Flag.Boolean("accurate").pipe(
  Flag.withDefault(false),
  Flag.withDescription("The author's report matched the diff or the cited code"),
);

const inaccurate = Flag.Boolean("inaccurate").pipe(
  Flag.withDefault(false),
  Flag.withDescription("The author's report did not match the diff or the cited code"),
);

const model = Flag.String("model").pipe(
  Flag.withDescription("The model, when the launch argv names none: provider/model"),
  Flag.optional,
);

const notes = Flag.String("notes").pipe(
  Flag.withDescription("What the run's evidence shows, in words"),
  Flag.optional,
);

const defect = Flag.String("defect").pipe(
  Flag.withDescription(
    `A defect a review found, as kind:detail; repeat for each. Kinds: ${DEFECTS.map((d) => `${d.kind} (${d.meaning})`).join("; ")}`,
  ),
  Flag.atLeast(0),
);

const range = Flag.String("range").pipe(
  Flag.withDescription(
    "The run's commits as <base>..<tip> in its project's checkout, for a worktree that is gone or landed: base is excluded, tip included",
  ),
  Flag.optional,
);

/** `foreman runs record`: every flag is checked before the terminal is read or a row is written. */
export const recordCommand = Command.make(
  "record",
  { terminal, work, outcome, size, rounds, accurate, inaccurate, model, notes, defect, range },
  (args) =>
    Effect.gen(function* () {
      const flags = yield* checkFlags({
        work: args.work,
        outcome: args.outcome,
        size: args.size,
        rounds: args.rounds,
        accurate: args.accurate,
        inaccurate: args.inaccurate,
        model: args.model,
        notes: args.notes,
        defects: args.defect,
      });
      if (Option.isSome(args.range)) yield* parseRange(args.range.value);
      const hand = yield* readTerminal(args.terminal);
      const task = yield* taskOf(hand);
      const model = yield* modelOf(hand, flags.model);
      const registry = yield* Registry;
      const registered = yield* seatOfHand(hand, model, yield* registry.seatsNamed(model));
      const started = new Date(hand.created_ms);
      const stored = yield* Option.match(args.range, {
        onNone: () =>
          rangeOfWorktree(hand.cwd, task.project, started).pipe(
            Effect.flatMap((written) => rangeToStore(flags, written)),
          ),
        onSome: (spec) =>
          rangeNamed(task.project, spec, started).pipe(
            Effect.map((named) => ({
              range: named,
              note: `recorded ${named.commits.length} commits since ${named.forkPoint?.slice(0, 8)}`,
            })),
          ),
      });
      const run = handRunFor({
        terminal: hand,
        task,
        flags,
        model,
        registered,
        closedAt: new Date(yield* Clock.currentTimeMillis),
        range: stored.range,
      });
      const records = yield* Records;
      const id = yield* records.recordHandRun(run);
      yield* Console.log(
        `recorded run ${id} of ${task.id} (${task.project}): ${run.work}, ${run.outcome}`,
      );
      yield* Console.log(stored.note);
    }),
).pipe(
  Command.withDescription(
    "Record the run of an agent started by hand, from its hc terminal: task from fm.task, harness and model from its launch argv",
  ),
);
