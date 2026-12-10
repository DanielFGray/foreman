/**
 * open-terminal: start a shell, or an agent in one of foreman's harnesses, in
 * a project, from a panel in slot `hud.left`.
 *
 * Choose a project in the first list (the camera flies to it), then a program
 * in the second. The program starts as a plain hc terminal in the project's
 * herdr-app tab, so herdr-app shows it too, and the canvas flies to its card
 * once the card exists (the `Attach` Command). It is not a foreman dispatch:
 * no task, no policy, no `fm.*` label.
 *
 * The projects come from foreman's factory reading, so the plugin is active
 * only while the host is connected to `foreman serve`. The programs are read
 * once, when the plugin activates, from `foreman ladder --json`.
 */
import { Effect, Option, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import type { CanvasCommand } from "../../src/contract.ts";
import { definePlugin, type PluginContext } from "../../src/plugin-host.ts";
import { Attach, PanTo, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { openTerminal, readHarnesses, type Program } from "./terminals.ts";

export const Project = Schema.Struct({ project: Schema.String, directory: Schema.String });
export type Project = typeof Project.Type;

/** The projects foreman has a box for, in the floor's order. */
export const projectsOf = (view: FactoryView): ReadonlyArray<Project> =>
  view.boxes.map(({ project, directory }) => ({ project, directory }));

const Message = UiSchema.TaggedEnum({
  Updated: { projects: Schema.Array(Project) },
  PickedProject: { index: Schema.Int },
  PickedProgram: { index: Schema.Int },
  Opened: { address: Schema.String },
  Failed: { reason: Schema.String },
});

/**
 * The panel, fed by `factory`. `open` starts a program in a project and
 * answers the new terminal's address; it is injected so a test need not run hc.
 */
export const OpenTerminalPanel = (options: {
  readonly factory: Stream.Stream<FactoryView>;
  readonly programs: ReadonlyArray<Program>;
  readonly open: typeof openTerminal;
}) => {
  const Open = Command.make(
    "OpenTerminal",
    { args: { project: Schema.String, directory: Schema.String, program: Schema.Int } },
    ({ project, directory, program }) =>
      Effect.tryPromise(() =>
        options.open({
          project,
          directory,
          program: options.programs[program] ?? options.programs[0]!,
        }),
      ).pipe(
        Effect.match({
          onSuccess: (address) => Message.Opened({ address }),
          onFailure: (error) =>
            Message.Failed({
              reason: error.cause instanceof Error ? error.cause.message : String(error.cause),
            }),
        }),
      ),
  );

  return component({
    name: "OpenTerminal",
    props: Schema.Struct({}),
    model: Schema.Struct({
      projects: Schema.Array(Project),
      /** The chosen project's name, so a reading that reorders the projects keeps the choice. */
      project: Schema.NullOr(Schema.String),
      note: Schema.String,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ projects: [], project: null, note: "" }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ projects }) => $.evolve({ projects }),
        PickedProject: ({ index }) => {
          const picked = $.model.projects[index];
          return picked === undefined
            ? $.model
            : $.evolve({ project: picked.project, note: "" }).run(
                PanTo.make({ project: picked.project }),
              );
        },
        PickedProgram: ({ index }) => {
          const picked = $.model.projects.find((p) => p.project === $.model.project);
          return picked === undefined
            ? $.evolve({ note: "choose a project first" })
            : $.evolve({
                note: `opening ${options.programs[index]?.name ?? "?"} in ${picked.project}`,
              }).run(
                Open.make({ project: picked.project, directory: picked.directory, program: index }),
              );
        },
        Opened: ({ address }) =>
          $.evolve({ note: `opened ${address}` }).run(Attach.make({ address })),
        Failed: ({ reason }) => $.evolve({ note: `could not open: ${reason}` }),
      }),
    subscriptions: () => [
      Subscription.make(
        "factory",
        options.factory.pipe(
          Stream.map((view) => Message.Updated({ projects: projectsOf(view) })),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .panel(
          h.text("project"),
          h
            .list()
            .items(model.projects.map((p) => p.project))
            .selected(
              model.projects.findIndex((p) => p.project === model.project) < 0
                ? null
                : model.projects.findIndex((p) => p.project === model.project),
            )
            .on("select", (event) => Message.PickedProject({ index: event.index })),
          h.text("open"),
          h
            .list()
            .items(options.programs.map((p) => p.name))
            .selected(null)
            .on("select", (event) => Message.PickedProgram({ index: event.index })),
          h.text(model.note),
        )
        .title("open terminal")
        .gap(4),
  });
};

export default definePlugin({
  id: "open-terminal",
  inject: { factory: Factory },
  activate: (context, { factory }) =>
    Effect.gen(function* () {
      const programs = yield* Effect.promise(() => readHarnesses());
      yield* context.view(
        viewOf(
          "open-terminal",
          "hud.left",
          OpenTerminalPanel({ factory, programs, open: openTerminal }),
        ),
      );
      yield* offerCommands(context, factory, programs, openTerminal).pipe(Effect.forkScoped);
    }),
});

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
              run: Effect.tryPromise(() =>
                open({ project: project.project, directory: project.directory, program }),
              ).pipe(
                Effect.map((address) => Option.some<CanvasCommand>({ _tag: "Attach", address })),
                // A terminal that did not start is the operator's to see in the panel, not a crash here.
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
