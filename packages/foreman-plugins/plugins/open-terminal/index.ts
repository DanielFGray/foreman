/**
 * open-terminal: start a shell, or an agent in one of foreman's harnesses, in
 * a project.
 *
 * The command card offers "open <program>" for each program while a project is
 * selected, and the palette offers the same as "open <program> in <project>".
 * The program starts as a plain hc terminal in the project's herdr-app tab, so
 * herdr-app shows it too, and the page that asked opens it. It is not a foreman
 * dispatch: no task, no policy, no `fm.*` label.
 *
 * The projects come from foreman's factory reading, so the plugin is active
 * only while foreman's connection is up. The programs are read once from
 * `foreman ladder --json`.
 */
import { Effect, Option, Schema, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { definePlugin } from "trellis";
import { Palette, type PaletteEntry } from "trellis/palette";
import { Factory } from "../../src/foreman-client.ts";
import { Offers, type Offer } from "../../src/offers.ts";
import { openTerminal, readHarnesses, type Program } from "./terminals.ts";

export const Project = Schema.Struct({ project: Schema.String, directory: Schema.String });
export type Project = typeof Project.Type;

/** The projects foreman has a box for, in the floor's order. */
export const projectsOf = (view: FactoryView): ReadonlyArray<Project> =>
  view.boxes.map(({ project, directory }) => ({ project, directory }));

/** One offer per program for `project`: "open <program>". It opens the terminal, also on the page that asked. */
export const openOffers = (
  project: Project,
  programs: ReadonlyArray<Program>,
  open: typeof openTerminal,
): ReadonlyArray<Offer> =>
  programs.map((program) => ({
    key: `open-terminal:${program.name}`,
    label: `open ${program.name}`,
    confirm: false,
    needsNotes: false,
    disabled: false,
    run: () =>
      opening(project, program, open).pipe(
        Effect.map((address) => ({
          note: `opened ${program.name} in ${project.project}`,
          terminal: Option.some(address),
        })),
      ),
  }));

/** One palette entry per project and program. A terminal that does not start is logged, and none opens. */
export const openEntries = (
  projects: ReadonlyArray<Project>,
  programs: ReadonlyArray<Program>,
  open: typeof openTerminal,
): ReadonlyArray<PaletteEntry> =>
  projects.flatMap((project) =>
    programs.map((program): PaletteEntry => ({
      name: `open:${project.project}:${program.name}`,
      title: `open ${program.name} in ${project.project}`,
      detail: "terminal",
      run: opening(project, program, open).pipe(
        Effect.tapError((reason) => Effect.logWarning(reason)),
        Effect.option,
      ),
    })),
  );

export default definePlugin({
  id: "open-terminal",
  inject: { factory: Factory, offers: Offers, palette: Palette },
  activate: ({ factory, offers, palette }) =>
    Effect.gen(function* () {
      // foreman can take seconds to answer, so the offers wait for it and the activation does not.
      const programs = yield* Effect.cached(Effect.promise(() => readHarnesses()));
      const offered = <A>(
        make: (projects: ReadonlyArray<Project>, programs: ReadonlyArray<Program>) => A,
      ) =>
        Stream.fromEffect(programs).pipe(
          Stream.flatMap((all) => factory.pipe(Stream.map((view) => make(projectsOf(view), all)))),
          // A reading that stops flowing is the plugin deactivating.
          Stream.catchCause(() => Stream.empty),
        );
      yield* offers.add((selected) =>
        offered((projects, all) =>
          projects
            .filter(({ project }) => selected._tag === "Project" && project === selected.name)
            .flatMap((project) => openOffers(project, all, openTerminal)),
        ),
      );
      yield* palette.add(offered((projects, all) => openEntries(projects, all, openTerminal)));
    }),
});

/** Opens `program` in `project`: the new terminal's address, or why it did not start. */
const opening = (project: Project, program: Program, open: typeof openTerminal) =>
  Effect.tryPromise(() => open({ directory: project.directory, program })).pipe(
    Effect.mapError(
      (error) =>
        `could not open ${program.name}: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`,
    ),
  );
