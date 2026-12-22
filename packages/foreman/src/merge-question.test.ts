import { Database } from "bun:sqlite";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { connectionAt, Tasks } from "tasks";
import { TrackerError } from "./errors.ts";
import { mergeQuestion } from "./merge-question.ts";
import { DEFAULT_POLICY, setProjectTracker } from "./policy.ts";
import { ScratchStore } from "./scratch-store.ts";
import { type Adapter, routeByProject, TasksTracker } from "./tracker.ts";

const setup = Effect.gen(function* () {
  const local = yield* TasksTracker;
  const tracker = routeByProject(
    { tasks: local, github: local, linear: local },
    Effect.succeed(DEFAULT_POLICY),
  );
  const add = (project: string, title: string, labels: ReadonlyArray<string> = []) =>
    tracker.add({ project, title, description: "", labels });
  /** A question in `project` that one task of `waiter` waits for. */
  const asked = (project: string, title: string, waiter = project) =>
    Effect.gen(function* () {
      const question = yield* add(project, title, ["question"]);
      const task = yield* add(waiter, `${title} waiter`);
      yield* tracker.blocks(question, task);
      return { question, task };
    });
  const stateOf = (id: string) =>
    Effect.gen(function* () {
      const item = Option.getOrThrow(yield* tracker.lookup(id));
      return {
        status: item.status,
        blocked: yield* tracker.blocked(id),
        logs: (yield* tracker.logs(id)).map((entry) => entry.message),
      };
    });
  return { tracker, add, asked, stateOf };
});

const down = () => Effect.fail(new TrackerError({ command: "write", detail: "no answer" }));

// The merge opens its transaction on the connection the tracker writes on.
const connected = (file: string) => Tasks.layerSql.pipe(Layer.provideMerge(connectionAt(file)));

layer(ScratchStore.with(connected), { excludeTestServices: true })("mergeQuestion", (it) => {
  it.effect("moves the edges of every project, points both ways and cancels", () =>
    Effect.gen(function* () {
      const { tracker, asked, stateOf } = yield* setup;
      const kept = yield* asked("alpha", "release v1?");
      const dup = yield* asked("beta", "push the release?", "gamma");

      expect(yield* mergeQuestion(tracker, dup.question, kept.question)).toEqual([dup.task]);

      expect(yield* tracker.dependents(dup.question)).toEqual([]);
      expect([...(yield* tracker.dependents(kept.question))].sort()).toEqual(
        [kept.task, dup.task].sort(),
      );
      expect(yield* stateOf(dup.question)).toMatchObject({
        status: "canceled",
        logs: [`Merged into ${kept.question}: release v1?`],
      });
      expect((yield* stateOf(kept.question)).logs).toEqual([
        `Merged ${dup.question} into this question: push the release?`,
      ]);
      expect(yield* stateOf(dup.task)).toMatchObject({
        blocked: true,
        logs: [expect.stringContaining(`Read the answer on ${kept.question}`)],
      });
      yield* tracker.complete(kept.question);
      expect((yield* stateOf(dup.task)).blocked).toBe(false);
    }),
  );

  for (const write of ["blocks", "log", "unblock", "cancel"] as const) {
    it.effect(`writes nothing when ${write} fails, and a retry finishes`, () =>
      Effect.gen(function* () {
        const { tracker, asked, stateOf } = yield* setup;
        const kept = yield* asked("alpha", `${write} kept?`);
        const dup = yield* asked("alpha", `${write} dup?`);

        const broken = { ...tracker, [write]: down };
        yield* Effect.flip(mergeQuestion(broken, dup.question, kept.question));
        expect(yield* stateOf(dup.task)).toMatchObject({ blocked: true, logs: [] });
        expect(yield* tracker.dependents(dup.question)).toEqual([dup.task]);
        expect(yield* tracker.dependents(kept.question)).toEqual([kept.task]);

        yield* mergeQuestion(tracker, dup.question, kept.question);
        expect((yield* stateOf(dup.question)).status).toBe("canceled");
        expect((yield* stateOf(dup.task)).logs).toHaveLength(1);
        expect((yield* stateOf(kept.question)).logs).toHaveLength(1);
        expect(yield* tracker.dependents(dup.question)).toEqual([]);
      }),
    );
  }

  it.effect("refuses a tracker that cannot list every waiting task, and writes nothing", () =>
    Effect.gen(function* () {
      const { asked, stateOf } = yield* setup;
      const kept = yield* asked("alpha", "partial kept?");
      const dup = yield* asked("alpha", "partial dup?");
      const { dependents: _, ...partial } = yield* TasksTracker;
      const tracker = routeByProject(
        { tasks: partial, github: partial, linear: partial },
        Effect.succeed(DEFAULT_POLICY),
      );

      const refused = yield* Effect.flip(mergeQuestion(tracker, dup.question, kept.question));
      expect(refused.message).toContain("does not support dependents");
      expect(yield* stateOf(dup.question)).toMatchObject({ status: "open", logs: [] });
      expect(yield* stateOf(dup.task)).toMatchObject({ blocked: true, logs: [] });
      expect((yield* stateOf(kept.question)).logs).toEqual([]);
    }),
  );

  it.effect("lets no other connection attach a task between the read and the cancel", () =>
    Effect.gen(function* () {
      const { tracker, add, asked, stateOf } = yield* setup;
      const kept = yield* asked("alpha", "raced kept?");
      const dup = yield* asked("alpha", "raced dup?");
      const late = yield* add("alpha", "late waiter");
      const other = new Database((yield* ScratchStore).file);
      const attach = () =>
        other.run("INSERT INTO deps (item_id, depends_on) VALUES (?, ?)", [late, dup.question]);
      let refused = "";
      const raced = {
        ...tracker,
        cancel: (id: string) =>
          Effect.suspend(() => {
            try {
              attach();
            } catch (error) {
              refused = String(error);
            }
            return tracker.cancel(id);
          }),
      };

      yield* mergeQuestion(raced, dup.question, kept.question);
      other.close();

      expect(refused).toContain("locked");
      const after = yield* Effect.flip(tracker.blocks(dup.question, late));
      expect(after.message).toContain("is a canceled question");
      expect((yield* stateOf(late)).logs).toEqual([]);
    }),
  );

  it.effect("refuses a kept question of a tracker it cannot merge into, and writes nothing", () =>
    Effect.gen(function* () {
      const { asked, stateOf } = yield* setup;
      const dup = yield* asked("alpha", "local dup?");
      const local = yield* TasksTracker;
      const { dependents: _, unblock: __, ...remote } = local;
      const written: Array<string> = [];
      const github: Adapter = {
        ...remote,
        log: (id) => Effect.sync(() => void written.push(id)),
      };
      const tracker = routeByProject(
        { tasks: local, github, linear: github },
        Effect.succeed(setProjectTracker(DEFAULT_POLICY, "beta", "github")),
      );

      const refused = yield* Effect.flip(mergeQuestion(tracker, dup.question, "beta#7"));
      expect(refused.message).toContain("does not support dependents");
      expect(written).toEqual([]);
      expect(yield* stateOf(dup.question)).toMatchObject({ status: "open", logs: [] });
    }),
  );

  it.effect("refuses what is not two unresolved questions, and writes nothing", () =>
    Effect.gen(function* () {
      const { tracker, add, asked, stateOf } = yield* setup;
      const open = yield* asked("alpha", "open?");
      const other = yield* asked("alpha", "other?");
      const answered = yield* add("alpha", "answered?", ["question"]);
      yield* tracker.complete(answered);
      const plain = yield* add("alpha", "not a question");

      const refused = (duplicate: string, into: string) =>
        Effect.flip(mergeQuestion(tracker, duplicate, into)).pipe(
          Effect.map((error) => error.message),
        );
      expect(yield* refused(open.question, open.question)).toContain("into itself");
      expect(yield* refused("ts-nope00", open.question)).toContain("no task ts-nope00");
      expect(yield* refused(plain, open.question)).toContain("is not a question");
      expect(yield* refused(open.question, plain)).toContain("is not a question");
      expect(yield* refused(open.question, answered)).toContain("is done");
      expect(yield* refused(answered, open.question)).toContain("is done");
      expect(yield* stateOf(open.question)).toMatchObject({ status: "open", logs: [] });
      expect(yield* tracker.dependents(open.question)).toEqual([open.task]);
      expect(yield* tracker.dependents(other.question)).toEqual([other.task]);
    }),
  );
});
