/** Foreman's readings as one floor, and the same floor in words. Pure. */
import { Array, Match, Option } from "effect";
import type { FactoryBox, FactoryView, Stall } from "foreman/factory-view";
import { projectFloor, stallText } from "foreman/floor-view";
import type { DrawingView } from "foreman/pipeline-view";
import type { Floor, FloorState, FloorTask } from "./contract.ts";

/** The project a pane shows: the one it names, else the first registered. */
export const chosenBox = (view: FactoryView, project: Option.Option<string>) =>
  Option.match(project, {
    onNone: () => Array.head(view.boxes),
    onSome: (name) => Array.findFirst(view.boxes, (box) => box.project === name),
  });

export const projectsOf = (view: FactoryView): ReadonlyArray<string> =>
  Array.map(view.boxes, ({ project }) => project);

export const floorOf = (view: FactoryView, box: FactoryBox, drawing: DrawingView): Floor => {
  const { project, region, blocks, tokens } = projectFloor(box, drawing);
  return {
    project,
    region,
    blocks,
    wires: Array.map(drawing.wires, ({ points, back }) => ({ points, back })),
    tasks: Array.zipWith(tokens, box.tokens, (token, { node, terminal }) => ({
      ...token,
      block: token.at === null ? null : node,
      terminal,
    })),
    stalls: box.stalls,
    slots: view.slotStalls,
    problems: Array.appendAll(box.stopped, box.unreachable === null ? [] : [box.unreachable]),
  };
};

/** What a reader looks for first: work under way, then work that is stuck, then the rest. */
const STATE_ORDER = ["running", "parked", "gone", "ended", "waiting", "idle", "blocked", "landed"];

/** The tasks at a block, the ones that matter most first. */
export const tasksAt = (floor: Floor, block: string): ReadonlyArray<FloorTask> =>
  floor.tasks
    .filter((task) => task.block === block)
    .toSorted((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state));

/** How many tasks stand at a block, by state, as `2 running, 40 waiting`. */
export const countText = (tasks: ReadonlyArray<FloorTask>) =>
  STATE_ORDER.map((state) => [state, tasks.filter((task) => task.state === state).length] as const)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${count} ${state}`)
    .join(", ");

/** The stages in the order work passes them. */
export const stagesOf = ({ stalls }: Floor) =>
  [
    ["queue", stalls.queue],
    ["author", stalls.author],
    ["review", stalls.review],
    ["proof", stalls.proof],
    ["landing", stalls.landing],
  ] as const satisfies ReadonlyArray<readonly [string, Stall]>;

/** Tasks of one block that the text names one by one. */
const NAMED = 10;

/** The floor as text, for a reader with no page. `clock` writes an instant as a time. */
export const floorText = (state: FloorState, clock: (iso: string) => string): string =>
  Match.valueTags(state, {
    Lost: ({ reason }) => `foreman serve does not answer: ${reason}`,
    NoProject: ({ wanted, projects }) =>
      Array.join(
        [
          wanted === null ? "no project on the floor" : `no project ${wanted} on the floor`,
          `projects: ${projects.length === 0 ? "none" : projects.join(", ")}`,
        ],
        "\n",
      ),
    Shown: ({ floor }) =>
      Array.join(
        [
          `project ${floor.project}: ${countText(floor.tasks) || "no tasks"}`,
          ...floor.problems.map((problem) => `problem: ${problem}`),
          ...floor.slots.map(
            ({ task, stall }, index) => `slot ${index + 1}: ${task ?? stallText(stall, clock)}`,
          ),
          ...stagesOf(floor).map(([stage, stall]) => `stage ${stage}: ${stallText(stall, clock)}`),
          ...floor.blocks.flatMap(({ id, kind }) => {
            const tasks = tasksAt(floor, id);
            return tasks.length === 0
              ? []
              : [
                  `block ${id} (${kind}): ${countText(tasks)}`,
                  ...tasks.slice(0, NAMED).map(taskText),
                  ...(tasks.length > NAMED ? [`  and ${tasks.length - NAMED} more`] : []),
                ];
          }),
        ],
        "\n",
      ),
  });

const taskText = ({ key, state, label, terminal }: FloorTask) =>
  `  ${key} ${state}${terminal === null ? "" : ` in terminal ${terminal}`}: ${label}`;
