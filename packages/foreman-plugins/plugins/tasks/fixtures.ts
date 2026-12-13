import { Effect, Schedule, Stream } from "effect";
import type { TaskBoard } from "foreman/task-board";
import type { Graph } from "../../src/foreman-client.ts";

/**
 * The task graph a fleet would publish for `board`'s projects, read again
 * every 40 ms, so a test sees its own writes as rows. Edges and the dispatch
 * queue are not drawn: only what the rows and filters read.
 */
export const graphOf = (
  board: Pick<TaskBoard["Service"], "projects" | "tasks">,
): Stream.Stream<typeof Graph.Type, string> =>
  Stream.fromEffect(
    board.projects.pipe(
      Effect.flatMap((projects) => Effect.forEach(projects, (project) => board.tasks(project))),
      Effect.map((lists) =>
        lists.flat().map((task) => ({
          id: task.id,
          project: task.project,
          type: task.type,
          title: task.title,
          status: task.status,
          priority: task.priority,
          labels: task.labels,
          epic: task.epic._tag === "Some" ? task.epic.value : null,
          children: {
            proposed: 0,
            draft: 0,
            open: 0,
            in_progress: 0,
            blocked: 0,
            done: 0,
            canceled: 0,
          },
          blockedBy: [],
          blocks: [],
          dispatch: null,
        })),
      ),
      Effect.mapError((error) => error.message),
    ),
  ).pipe(Stream.repeat(Schedule.spaced("40 millis")));
