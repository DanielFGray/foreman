import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { Command } from "effect/cli";
import { connectionAt, Tasks } from "tasks";
import { ANSWERED_LINE, DECISION_LINE } from "./decision-answer.ts";
import { callerFleet } from "./fleet-fixture.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { Records } from "./records.ts";
import { ScratchStore } from "./scratch-store.ts";
import { answerCommand, logCommand } from "./store-commands.ts";
import { routeByProject, TasksTracker, Tracker } from "./tracker.ts";

const connected = (file: string) =>
  Tasks.layerSql.pipe(Layer.provideMerge(connectionAt(file)), Layer.merge(BunServices.layer));

const trackerHere = Effect.map(TasksTracker, (local) =>
  routeByProject({ tasks: local, github: local, linear: local }, Effect.succeed(DEFAULT_POLICY)),
);

layer(ScratchStore.with(connected), { excludeTestServices: true })(
  "the commands that guard decision lines",
  (it) => {
    it.effect("answer refuses a worker, and admits the operator and the checkup", () =>
      Effect.gen(function* () {
        const tracker = yield* trackerHere;
        for (const role of ["worker", "operator", "checkup"] as const) {
          const id = yield* tracker.add({
            project: "alpha",
            title: `asked by ${role}`,
            description: "",
            labels: ["question"],
          });
          const refused = yield* Command.runWith(answerCommand, { version: "test" })([
            id,
            "Use sqlite.",
          ]).pipe(
            Effect.as(undefined),
            Effect.catchTag("Refused", (refusal) => Effect.succeed(refusal.detail)),
            Effect.provide(callerFleet(role)),
            Effect.provideService(Tracker, tracker),
          );
          const status = Option.getOrThrow(yield* tracker.lookup(id)).status;

          expect([role, refused === undefined, status]).toEqual(
            role === "worker" ? [role, false, "open"] : [role, true, "done"],
          );
        }
      }),
    );

    it.effect("log refuses a line foreman reads as fact", () =>
      Effect.gen(function* () {
        const tracker = yield* trackerHere;
        const id = yield* tracker.add({
          project: "alpha",
          title: "a task",
          description: "",
          labels: [],
        });
        for (const line of [`${DECISION_LINE}yes`, `  ${ANSWERED_LINE}ts-1: yes`]) {
          const refused = yield* Command.runWith(logCommand, { version: "test" })([id, line]).pipe(
            Effect.as(undefined),
            Effect.catchTag("Refused", (refusal) => Effect.succeed(refusal.detail)),
            Effect.provideService(Tracker, tracker),
            // Refused before any record is read.
            Effect.provideService(Records, {} as Records["Service"]),
          );
          expect(refused).toContain("only `foreman answer`");
        }
        expect(yield* tracker.logs(id)).toEqual([]);
      }),
    );
  },
);
