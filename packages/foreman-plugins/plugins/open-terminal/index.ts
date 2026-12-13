/**
 * open-terminal: start a shell, or an agent in one of foreman's harnesses, in
 * a project.
 *
 * Select a project on the floor (click its header): the command card offers
 * "open <program>" for each program. The palette offers the same, as "open
 * <program> in <project>". The program starts as a plain hc terminal in the
 * project's herdr-app tab, so herdr-app shows it too, and the canvas flies to
 * its card once the card exists (the `Attach` Command). It is not a foreman
 * dispatch: no task, no policy, no `fm.*` label.
 *
 * The projects come from foreman's factory reading, so the plugin is active
 * only while the host is connected to `foreman serve`. The programs are read
 * once, when the plugin activates, from `foreman ladder --json`.
 */
import { Effect, Option, Schema, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import type { CanvasCommand } from "../../src/contract.ts";
import { definePlugin, type PluginContext } from "../../src/plugin-host.ts";
import { Offers, type Offer } from "../command-card/offers.ts";
import { openTerminal, readHarnesses, type Program } from "./terminals.ts";

export const Project = Schema.Struct({ project: Schema.String, directory: Schema.String });
export type Project = typeof Project.Type;

/** The projects foreman has a box for, in the floor's order. */
export const projectsOf = (view: FactoryView): ReadonlyArray<Project> =>
  view.boxes.map(({ project, directory }) => ({ project, directory }));

/**
 * One offer per project and program: "open <program>" while the project is
 * selected. It opens the terminal and asks the canvas to `Attach` its card.
 */
export const openOffers = (
  projects: ReadonlyArray<Project>,
  programs: ReadonlyArray<Program>,
  open: typeof openTerminal,
): ReadonlyArray<Offer> =>
  projects.flatMap((project) =>
    programs.map((program): Offer => ({
      key: `open-terminal:${project.project}:${program.name}`,
      label: `open ${program.name}`,
      target: { _tag: "Project", name: project.project },
      confirm: false,
      needsNotes: false,
      disabled: false,
      run: () =>
        opening(project, program, open).pipe(
          Effect.map((address) => ({
            note: `opened ${program.name} in ${project.project}`,
            then: { _tag: "Attach", address } as const,
          })),
        ),
    })),
  );

export default definePlugin({
  id: "open-terminal",
  inject: { factory: Factory, offers: Offers },
  activate: (context, { factory, offers }) =>
    Effect.gen(function* () {
      const programs = yield* Effect.promise(() => readHarnesses());
      yield* offers.offer(
        factory.pipe(Stream.map((view) => openOffers(projectsOf(view), programs, openTerminal))),
      );
      yield* offerCommands(context, factory, programs, openTerminal).pipe(Effect.forkScoped);
    }),
});

/** Opens `program` in `project`: the new terminal's address, or why it did not start. */
const opening = (project: Project, program: Program, open: typeof openTerminal) =>
  Effect.tryPromise(() =>
    open({ project: project.project, directory: project.directory, program }),
  ).pipe(
    Effect.mapError(
      (error) =>
        `could not open ${program.name}: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`,
    ),
  );

/**
 * One command per program and project ("open shell in demo"), for the command
 * palette. They follow the factory reading: a project that joins or leaves
 * adds or drops its commands. A command opens the terminal and answers the
 * `Attach` Command, so the canvas flies to its card.
 */
export const offerCommands = (
  context: Pick<PluginContext, "command">,
  factory: Stream.Stream<FactoryView>,
  programs: ReadonlyArray<Program>,
  open: typeof openTerminal,
) =>
  factory.pipe(
    Stream.map(projectsOf),
    Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    // A new reading drops the commands of the last one: the switch closes their scope.
    Stream.switchMap((projects) =>
      Stream.fromEffect(
        Effect.forEach(
          projects.flatMap((project) => programs.map((program) => ({ project, program }))),
          ({ project, program }) =>
            context.command({
              id: `open:${project.project}:${program.name}`,
              title: `open ${program.name} in ${project.project}`,
              run: opening(project, program, open).pipe(
                Effect.map((address) => Option.some<CanvasCommand>({ _tag: "Attach", address })),
                // A terminal that did not start is logged, not a crash here.
                Effect.tapError((reason) => Effect.logWarning(reason)),
                Effect.orElseSucceed(() => Option.none<CanvasCommand>()),
              ),
            }),
          { discard: true },
        ).pipe(Effect.andThen(Effect.never)),
      ).pipe(Stream.scoped),
    ),
    Stream.runDrain,
    Effect.tapCause((cause) => Effect.logWarning("open-terminal commands stopped", cause)),
    Effect.ignoreCause,
  );
