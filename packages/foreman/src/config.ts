import { Context, Effect, Layer, Schema } from "effect";
import { Paths } from "./paths.ts";
import { DEFAULT_PACE, type Pace } from "./quota.ts";

/** Everything foreman needs to know before it can dispatch anything. */
export class Settings extends Context.Service<Settings, SettingsShape>()("Settings") {}

/**
 * Loads and resolves foreman's configuration.
 *
 * Command line beats config file, and both are folded in here rather than
 * anywhere later: one value of each setting exists for everything downstream.
 *
 * The projects are not configured here: they are the registry in the policy
 * file, read every tick (`src/projects.ts`).
 */
const loadSettings: Effect.Effect<typeof Settings.Service, ConfigError, Paths> = Effect.gen(
  function* () {
    const paths = yield* Paths;
    const file = paths.configFile;

    // Parsed as JSONC by Bun's own parser, so the config can explain itself
    // with comments and trailing commas; stripping comments by hand breaks on
    // the first "//" inside a string. Read and parsed, not imported: an import
    // is cached for the process, and a test runner's module loader need not
    // read .jsonc at all.
    //
    // A missing file is the configuration of someone who has not written one:
    // every field has a default, so it decodes as an empty file. A file that is
    // present and does not parse still fails.
    const present = yield* Effect.promise(() => Bun.file(file).exists());
    const raw = yield* (
      present
        ? Effect.tryPromise({
            try: () =>
              Bun.file(file)
                .text()
                .then((text): unknown => Bun.JSONC.parse(text)),
            catch: (cause) => new ConfigError({ detail: `reading ${file}: ${cause}` }),
          })
        : Effect.succeed({} as unknown)
    ).pipe(
      Effect.flatMap((contents) =>
        Schema.decodeUnknownEffect(ConfigFile)(contents).pipe(
          Effect.mapError((cause) => new ConfigError({ detail: `parsing ${file}: ${cause}` })),
        ),
      ),
    );

    return Settings.of({
      pollInterval: raw.pollSeconds,
      debounce: raw.debounceMillis,
      minGap: raw.minGapMillis,
      // The signal path is appended to this, so a trailing slash would send
      // every span to a doubled path the collector does not serve.
      otlpEndpoint: raw.otlpEndpoint.replace(/\/+$/, ""),
      staleAfter: raw.staleAfterHours,
      stallGrace: raw.stallGraceMinutes,
      wallHold: raw.wallHoldHours,
      idleGrace: raw.idleGraceMinutes,
      landedWindow: raw.landedWindowDays,
      attemptsPerLevel: raw.attemptsPerLevel,
      paceOf: (account) => ({ ...raw.pacing.default, ...raw.pacing.accounts[account] }),
    });
  },
);

/**
 * Settings over the `Paths` the caller provides, so a host reads the config
 * file through the same paths it gives every other service.
 */
export const settingsLayer: Layer.Layer<Settings, ConfigError, Paths> = Layer.effect(
  Settings,
  loadSettings,
);

interface SettingsShape {
  /** Seconds between ticks when no signal arrives: the safety net under the change signals. */
  readonly pollInterval: number;

  /** Milliseconds a burst of change signals settles before a tick starts. */
  readonly debounce: number;

  /** Milliseconds between the starts of two ticks, at least. */
  readonly minGap: number;
  readonly staleAfter: number;

  /** OTLP/HTTP collector base URL, without the signal path. */
  readonly otlpEndpoint: string;

  /** Minutes an agent may sit idle without naming an exit before foreman takes over. */
  readonly stallGrace: number;
  /** Minutes the fleet may sit idle before the operator is told. */
  readonly idleGrace: number;
  readonly landedWindow: number;
  /**
   * Hours an account with no readable quota stays on break after a usage wall
   * its agent hit on it (`wallHoldsOf`).
   */
  readonly wallHold: number;

  /**
   * How many attempts one level of the ladder gets before a task climbs.
   *
   * An agent that stops without finishing — a crash, a timeout, a usage wall —
   * has said nothing about its model, so the task retries the level rather
   * than paying for a stronger one. The peers of a level share the count, so a
   * level of several rungs is not tried more often than a level of one. Only
   * repeated failure exhausts the level.
   * A reviewer that sends work back is a judgement about the work and climbs
   * immediately, so it spends none of this budget.
   */
  readonly attemptsPerLevel: number;

  /** The pace of the account named `account` (`spendsName`): its own settings over the defaults. */
  readonly paceOf: (account: string) => Pace;
}

/** A number above zero. */
const Positive = Schema.Number.check(Schema.isGreaterThan(0));

/** A percent of a window, 0 to 100. */
const Percent = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(100),
);

/** Pace settings as the file spells them: each number optional, the default filling the rest. */
const PaceFile = Schema.Struct({
  freeSharePercent: Percent.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PACE.freeSharePercent)),
  ),
  marginPercent: Percent.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PACE.marginPercent)),
  ),
});

const ConfigFile = Schema.Struct({
  /** The safety poll: a tick this often even when no change signal arrived. */
  pollSeconds: Positive.pipe(Schema.withDecodingDefault(Effect.succeed(60))),

  /** How long a burst of change signals settles before one tick, in milliseconds. */
  debounceMillis: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefault(Effect.succeed(200)),
  ),

  /** The least time between the starts of two ticks, in milliseconds. */
  minGapMillis: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefault(Effect.succeed(1000)),
  ),

  /**
   * Where spans and metrics go — an OTLP/HTTP collector, without the signal
   * path.
   *
   * A local collector by default, and it should stay one: the collector is what
   * holds the history when a gateway is down, and what forwards it when one
   * comes back. Naming a remote host here instead moves both of those jobs into
   * foreman, which remembers nothing and would drop the telemetry instead.
   */
  otlpEndpoint: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed("http://localhost:4318")),
  ),

  /**
   * How many times a task may stop without an exit at one level before it climbs.
   *
   * An agent that stops without finishing says nothing about its model — a
   * crash, a timeout and a usage wall all end the same way — so the task stays
   * at the level and is tried again, on whichever peer's turn it is. The
   * attempt that reaches this limit is the one that climbs; a reviewer rejecting the work climbs at once and spends
   * none of it. Both are written to the task as labels, so the count survives
   * a dispatch days later.
   */
  attemptsPerLevel: Positive.pipe(Schema.withDecodingDefault(Effect.succeed(2))),

  /**
   * How long a claimed task may go without activity before the queue takes it
   * back. Long enough that a human working slowly on their own claim is not
   * interrupted.
   */
  staleAfterHours: Positive.pipe(Schema.withDecodingDefault(Effect.succeed(24))),

  /**
   * How long an agent may sit idle without naming an exit before foreman takes
   * the task from it. An idle pane is an interrupted turn, a harness that
   * stopped mid-task, or an agent that forgot its exit; the window lets the
   * operator steer it by hand first. Typing in the pane starts a new turn, so
   * the window counts from the last turn either of them ended. Past it,
   * foreman closes the pane and a new agent continues from the worktree.
   */
  stallGraceMinutes: Positive.pipe(Schema.withDecodingDefault(Effect.succeed(5))),

  /**
   * How long the fleet may sit with no agent holding a slot and nothing
   * startable before the attention view gains a row. Work that finishes and
   * starts again within the window is not idleness.
   */
  idleGraceMinutes: Positive.pipe(Schema.withDecodingDefault(Effect.succeed(10))),

  /**
   * How many hours an account with no readable quota stays on break after a
   * usage wall. No usage endpoint says when such an account has room again, so
   * this is a default the operator can change.
   */
  wallHoldHours: Positive.pipe(Schema.withDecodingDefault(Effect.succeed(24))),

  /**
   * How far back the dashboard's landed column reaches. tasks list has no
   * limit, so the dispatcher bounds the column by this window instead.
   */
  landedWindowDays: Positive.pipe(Schema.withDecodingDefault(Effect.succeed(7))),

  /**
   * When an account counts as ahead of its clock (docs/design/accounts.md).
   *
   * A window is over pace when `usedPercent > max(elapsedPercent +
   * marginPercent, freeSharePercent)`. `default` applies to every account;
   * `accounts` overrides either number for one account, keyed by its name as
   * `foreman quota` prints it (`anthropic subscription`).
   */
  pacing: Schema.Struct({
    default: PaceFile.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    accounts: Schema.Record(Schema.String, PaceFile).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}
