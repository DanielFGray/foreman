import { BunServices } from "@effect/platform-bun";
import { Context, Duration, Effect, FileSystem, Layer, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { labelFor } from "./fleet.ts";
import { authorClaim, submissionOf } from "./lap.ts";
import {
  type AgentNode,
  claimOf,
  type Exit,
  instructionsOf,
  isInstructionsName,
  type Pipeline,
  placeholdersIn,
  QUEUE,
  returnsToAuthor,
  type Workspace,
} from "./pipeline.ts";
import { Paths } from "./paths.ts";
import type { DiagnosticIntent, Item } from "./records.ts";
import { PromptError } from "./errors.ts";
import type { CatchUp } from "./repository.ts";

/**
 * The messages workers receive.
 *
 * A worker has no memory of foreman and no way to ask it anything, so a prompt
 * carries everything the agent needs: the task, the workspace, a Ripwire task
 * map when there is a real brief, the operator's instructions for the block,
 * and the exits. The task and drawing determine the workspace and exits; the
 * operator writes the instructions.
 *
 * Instructions are files `<name>.md`, read at dispatch time so an edit takes
 * effect on the next task without a restart. A file in the operator's
 * `prompts/` directory, in foreman's config directory, wins over the one foreman
 * ships in `prompts/`.
 */
export class Prompts extends Context.Service<Prompts>()("Prompts", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const paths = yield* Paths;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const packaged = path.join(import.meta.dirname, "..", "prompts");
    const own = () => path.join(paths.configDirectory, "prompts");

    /**
     * The text of instructions `name`, or `undefined` when no directory has
     * it. A name outside a-z, 0-9 and - fails, since it could name a file
     * outside the directory.
     */
    const read = (name: string) =>
      Effect.gen(function* () {
        if (!isInstructionsName(name)) return yield* misnamed(name);
        for (const directory of [own(), packaged]) {
          const file = path.join(directory, `${name}.md`);
          if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) {
            return yield* fs
              .readFileString(file)
              .pipe(
                Effect.mapError(
                  (cause) => new PromptError({ template: name, detail: String(cause) }),
                ),
              );
          }
        }
        return undefined;
      });

    const render = (name: string, values: Values) =>
      Effect.gen(function* () {
        const body = yield* read(name);
        if (body === undefined) {
          return yield* new PromptError({ template: name, detail: `no file is named ${name}.md` });
        }
        return yield* fill(name, body, values);
      });

    return {
      read,
      /**
       * The operator's text rendered with the values a schedule gives it: the
       * title's template, or the instructions file the schedule names. Both take
       * the pattern's own placeholders, such as `{{ project }}` and `{{ since }}`.
       * A placeholder with no value fails the render, so a pattern with a hole in
       * it is not a pattern.
       */
      fill: (text: string, values: Values) => fill("title", text, values),

      /**
       * The instructions file the schedule names, rendered with the values the
       * schedule gives it: the pattern's own placeholders, such as `{{ project }}`
       * and `{{ since }}`. A name with no file fails, as `read` does.
       */
      template: (name: string, values: Values) => render(name, values),

      /**
       * Writes `text` as instructions `name` in the operator's `prompts/`
       * directory, where it wins over the file foreman ships, and answers the
       * file's path. A dispatch reads the file, so the text goes to a temporary
       * file first and is renamed into place: no dispatch reads half of it.
       */
      write: (name: string, text: string) =>
        Effect.gen(function* () {
          if (!isInstructionsName(name)) return yield* misnamed(name);
          const directory = own();
          const file = path.join(directory, `${name}.md`);
          const temporary = path.join(directory, `.${name}.md.${process.pid}.tmp`);
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* fs.writeFileString(temporary, text);
          yield* fs.rename(temporary, file);
          return file;
        }).pipe(
          Effect.catchTag("PlatformError", (cause) =>
            Effect.fail(new PromptError({ template: name, detail: String(cause) })),
          ),
        ),

      /**
       * The instructions each name reads, for validation. A name with no file,
       * or one that cannot be read, is absent: that stops the projects whose
       * blocks use it, not the whole reading.
       */
      instructions: (names: ReadonlyArray<string>) =>
        Effect.forEach(new Set(names), (name) =>
          read(name).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.map((text) => [name, text] as const),
          ),
        ).pipe(
          Effect.map(
            (pairs) =>
              new Map(
                pairs.flatMap(([name, text]) =>
                  text === undefined ? [] : [[name, text] as const],
                ),
              ),
          ),
        ),

      /** The full prompt for an agent block's run on a task. */
      agent: (block: AgentNode, run: AgentRun) =>
        Effect.gen(function* () {
          const instructions = yield* render(instructionsOf(block), {
            ...block.vars,
            task: run.task.id,
            project: run.task.project,
            branch: labelFor(run.task.id),
            base: run.base,
            worktree: run.worktree,
          });
          // Pipeline previews have no real task brief, so they have no task map.
          const lens =
            run.task.description === undefined
              ? undefined
              : yield* Effect.scoped(
                  Effect.gen(function* () {
                    const process = yield* spawner.spawn(
                      ChildProcess.make("ripwire", [
                        (yield* fs.exists(run.worktree)) ? run.worktree : run.repository,
                        `--for=${run.task.title}\n${run.task.description}`,
                        "--token-budget=4000",
                      ]),
                    );
                    const [code, stdout] = yield* Effect.all(
                      [
                        process.exitCode,
                        Stream.decodeText(process.stdout).pipe(Stream.mkString),
                        Stream.decodeText(process.stderr).pipe(Stream.mkString),
                      ],
                      { concurrency: 3 },
                    ).pipe(Effect.map(([exitCode, out]) => [exitCode, out] as const));
                    if (Number(code) !== 0)
                      return "## Ripwire task map\n\nRipwire failed. Start with the task and its definition of done.";
                    return /<sigs\b[^>]*>\s*<d\b/.test(stdout)
                      ? `## Ripwire task map\n\nWhere to start reading for this task:\n\n${withoutTaskEcho(stdout).trim()}`
                      : "## Ripwire task map\n\nRipwire has no useful map for this task. Start with the task and its definition of done.";
                  }),
                ).pipe(
                  Effect.timeoutOrElse({
                    duration: Duration.seconds(5),
                    orElse: () =>
                      Effect.succeed(
                        "## Ripwire task map\n\nRipwire timed out. Start with the task and its definition of done.",
                      ),
                  }),
                  Effect.orElseSucceed(
                    () =>
                      "## Ripwire task map\n\nRipwire failed. Start with the task and its definition of done.",
                  ),
                );
          return [
            taskSection(block, run),
            workspaceSection(block, run),
            ...(lens === undefined ? [] : [lens]),
            instructions,
            exitsSection(block, run),
          ]
            .map((section) => section.trim())
            .join("\n\n");
        }),

      /**
       * Sends an agent into a checkout that is not foreman's, to preserve what
       * it finds. `repository` is that checkout: there is no worktree, because
       * the work being rescued exists only in the operator's own tree.
       */
      onboard: (item: Item, repository: string) =>
        render("onboard", {
          task: item.id,
          title: item.title,
          project: item.project,
          repository,
          branch: labelFor(item.id),
        }),

      diagnose: (item: Item, worktree: string, repository: string, intent: DiagnosticIntent) =>
        render("diagnose", {
          task: item.id,
          title: item.title,
          project: item.project,
          worktree,
          branch: labelFor(item.id),
          repository,
          intent,
          objective:
            intent === "review"
              ? "Review the work as it exists, including uncommitted edits. Determine what is sound, what is incomplete, and what prevents it from being ready for formal review."
              : "Diagnose why this attempt appears stuck. Identify the concrete blocker, failed assumption, missing information, or wrong direction that the next author must handle.",
        }),
    } as const;
  }),
}) {
  static readonly Default = Layer.effect(this, this.make).pipe(Layer.provide(BunServices.layer));
}

/**
 * What one agent run works on. `workspace` decides what the agent may do to
 * the checkout and how it reads trunk; with none, the task works in a
 * worktree, as in the worktree example blueprint. `base` is the commit the work
 * starts from, the only way to name the work on the operator's own branch.
 * `trunk` is the branch the work lands on, which the agent reads trunk from.
 * `verify` is the project's own verification command, which a reviewer is
 * told about.
 */
export interface AgentRun {
  readonly task: Pick<Item, "id" | "title" | "project" | "labels" | "runs"> &
    Partial<Pick<Item, "description">>;
  readonly worktree: string;
  readonly repository: string;
  readonly workspace: Workspace | undefined;
  readonly base: string;
  readonly trunk: string;
  readonly verify?: string | undefined;
  /** The pipeline the task runs, which says whether its author made a claim; absent when its project runs none. */
  readonly pipeline: Pipeline | undefined;
  /** What foreman did to bring an author's branch up to its target; absent where it did nothing. */
  readonly catchUp?: CatchUp | undefined;
  /** How far the trunk has moved since the task was filed; absent when git cannot say. */
  readonly briefAge?: BriefAge | undefined;
}

/** How long ago a task was filed, and how many commits its trunk has taken since. */
export interface BriefAge {
  readonly days: number;
  readonly commits: number;
}

/**
 * How many commits the trunk must have taken since a task was filed before its
 * author is told to check the brief. Below it the brief is fresh enough that
 * the warning would be noise on every dispatch.
 */
export const STALE_BRIEF_COMMITS = 25;

type Values = Readonly<Record<string, string>>;

const misnamed = (name: string) =>
  new PromptError({ template: name, detail: `${name} is no file name: use a-z, 0-9 and -` });

/**
 * Replaces each `{{ name }}` in `text` with its value. A name with no entry
 * in `values` fails the render: substituting nothing would hand an agent a
 * prompt with a hole in it, a degraded worker that still looks like it is
 * running.
 */
const fill = (name: string, text: string, values: Values): Effect.Effect<string, PromptError> =>
  Effect.gen(function* () {
    for (const placeholder of placeholdersIn(text)) {
      if (!(placeholder in values)) {
        return yield* new PromptError({
          template: name,
          detail: `{{ ${placeholder} }} is no placeholder: use ${Object.keys(values).join(", ")}`,
        });
      }
    }
    return text.replace(/\{\{\s*(.*?)\s*\}\}/g, (_, key: string) => values[key] ?? "").trim();
  });

/**
 * The task and the instructions that apply to this author or reviewer.
 */
const taskSection = (block: AgentNode, run: AgentRun): string => {
  const { task, workspace, pipeline, trunk } = run;
  const lines = [
    "## Task",
    "",
    `${task.id} — ${task.title}`,
    `Project: ${task.project}. Read the task with \`foreman show ${task.id}\`; the project's backlog is \`foreman list -p ${task.project}\`.`,
  ];
  const research = task.labels.includes("research");
  if (block.role === "author" && research) {
    lines.push(
      "",
      `This task is labelled \`research\`: the deliverable is a report, not code. Write it to \`foreman log ${task.id} -\` with the commands you ran and what they showed, so a reviewer can check every claim. Make no commits of your own.${workspace === "none" ? "" : " The branch stays empty."}`,
    );
  }
  const { briefAge } = run;
  if (
    block.role === "author" &&
    briefAge !== undefined &&
    briefAge.commits >= STALE_BRIEF_COMMITS
  ) {
    const blockClaim = claimOf(block);
    lines.push(
      "",
      `This task was filed ${briefAge.days} days ago, and ${trunk} has taken ${briefAge.commits} commits since. Before you start, check each file, line, name and behavior the task describes against ${trunk} as it is now. Where the brief no longer holds, log the correction with \`foreman log ${task.id} -\` and work to what the task means.${blockClaim === undefined ? "" : ` Where ${trunk} already does all of it, name \`${blockClaim.name}\`.`}`,
    );
  }
  if (block.role === "review" && submissionOf(task) !== undefined) {
    lines.push(
      "",
      "The author submitted this patch from outside the fleet, so it takes no correction round. Approve it when it is clean. Otherwise return it with every finding in the exit notes: the operator receives them and decides who fixes them.",
    );
  }
  const claim = pipeline === undefined ? undefined : authorClaim(task, pipeline);
  if (block.role === "review" && claim !== undefined) {
    lines.push(
      "",
      `The author ended its run \`${claim.name}\`: it claims trunk (\`${trunk}\`) already does what the task asks. Walk the definition of done and find the code and tests on ${trunk} for each part. Approve only when every part is there; otherwise log the missing parts and return it.`,
    );
  }
  if (block.role === "review" && research) {
    lines.push(
      "",
      "This task is labelled `research`: the deliverable is the report in its log. Verify the evidence it cites against the definition of done. A partly answered report is a rejection.",
    );
  }
  return lines.join("\n");
};

/**
 * Where the agent works, what it must not do there, how it reads its work,
 * and what foreman does after an approval. A reviewer in a worktree is kept
 * out of the operator's checkout entirely: its git there collides with a
 * landing mid-merge.
 */
const workspaceSection = (block: AgentNode, run: AgentRun): string => {
  const { task, worktree, repository, workspace, base, trunk } = run;
  const branch = labelFor(task.id);
  const author = block.role === "author";
  const branchLine =
    workspace === "none"
      ? `Branch: the operator's own branch; the work is every commit after ${base}`
      : `Branch: ${branch}`;
  const rule =
    workspace === "none"
      ? author
        ? `Work only in ${worktree}, on the branch it has out. This is the operator's own checkout and branch, and no other agent or landing runs here until this task ends. Commit here; foreman lands nothing, because your commits are already on the operator's branch. Never switch branches, and never stash, reset or clean: a returned review is fixed by new commits, not by undoing old ones.`
        : `Run every command in ${worktree}: the operator's own checkout and branch, where the author committed. Nothing else runs here until this task ends. Never switch branches, and never stash, reset or clean: the commits are already on the operator's branch, so a return asks for new commits, never an undo. Do not read another task's worktree.`
      : workspace === "branch"
        ? author
          ? `Work only in ${worktree}, on ${branch}. This is the operator's own checkout, put on your branch for this task; no other agent or landing runs here until it lands. Never switch branches, and never stash, reset or clean: foreman checks the operator's branch out again when it lands, from a clean tree. To see trunk, use \`git log ${trunk}\` and \`git diff ${trunk}...HEAD\`.`
          : `Run every command in ${worktree}: the operator's own checkout, which has the task's branch out. No landing runs here until this task lands. Never switch branches, and never stash, reset or clean. Do not read another task's worktree.`
        : author
          ? `Work only in ${worktree}, on ${branch}. Never enter ${repository} or switch branches, and do not read another task's worktree. To see trunk, use \`git log ${trunk}\` and \`git diff ${trunk}...HEAD\` from here.`
          : `Run every command in ${worktree}. Never run git in ${repository}: foreman merges there, and a git command of yours mid-merge fails the landing. Do not read another task's worktree.`;
  const work = `Your task's work: \`git log ${base}..HEAD\` and \`git diff ${base} HEAD\`.`;
  const landing =
    workspace === "none"
      ? "After an approval foreman completes the task; do not mark it done."
      : "After an approval foreman merges and completes the task; do not merge and do not mark it done.";
  const lines = [
    "## Workspace",
    "",
    `Working directory: ${worktree}`,
    branchLine,
    `Repository checkout: ${repository}`,
    "",
    `- ${rule}`,
    `- ${work}`,
    `- ${landing}`,
    ...(author ? catchUpLines(run.catchUp, branch) : [verification(run)]).map(
      (line) => `- ${line}`,
    ),
  ];
  return lines.join("\n");
};

/**
 * What the author needs to know about the catch-up foreman ran on its branch:
 * nothing when the branch was current, a note when foreman did the work, and
 * the step to take first when it needs judgement. Never a rebase, because a
 * reviewer reads every commit and a rebase writes commits nobody read.
 */
const catchUpLines = (catchUp: CatchUp | undefined, branch: string): ReadonlyArray<string> => {
  const first = (target: string) =>
    `Before the task's work, run \`git merge ${target}\`, resolve every conflict, and commit the merge. Never rebase: the reviewer reads every commit.`;
  switch (catchUp?._tag) {
    case undefined:
    case "Current":
      return [];
    case "Merged":
      return [
        `${branch} was ${catchUp.behind} commits behind ${catchUp.target}, so foreman merged ${catchUp.target} into it (${catchUp.commit.slice(0, 7)}) before you started. Code the task describes may have moved.`,
      ];
    case "Recut":
      return [
        `${branch} had no commits ${catchUp.target} lacks and was ${catchUp.behind} commits behind ${catchUp.target}, so foreman cut it again at the tip of ${catchUp.target}.`,
      ];
    case "Conflicts":
      return [
        `${branch} is ${catchUp.behind} commits behind ${catchUp.target}, and merging it conflicts in ${catchUp.paths.join(", ")}. ${first(catchUp.target)} Keep both sides' behaviour, run the tests the conflicted code touches, then name done. If the conflict needs a design decision you cannot make, \`foreman log\` the conflicting hunks on the task and stop without naming an exit: the task then parks for the operator.`,
      ];
    case "Uncommitted":
      return [
        `${branch} is ${catchUp.behind} commits behind ${catchUp.target}. Foreman did not merge it, because this worktree holds uncommitted work an earlier author left: read it and commit what is worth keeping. ${first(catchUp.target)}`,
      ];
    case "Refused":
      return [
        `${branch} is ${catchUp.behind} commits behind ${catchUp.target}, and foreman's merge of it failed: ${catchUp.detail}. ${first(catchUp.target)}`,
      ];
  }
};

/**
 * Foreman runs the project's verification either side of the merge, so a
 * reviewer repeating it buys no signal, while several agents on one machine
 * each running a full suite buys a real slowdown. Where nothing verifies
 * after the reviewer, the full run is the reviewer's.
 */
const verification = ({ task, repository, workspace, verify }: AgentRun): string =>
  workspace === "none"
    ? "This work is already on the operator's branch, and nothing verifies it after you: the full run is yours."
    : verify
      ? `Foreman runs \`${verify}\` in ${repository} before and after it merges, and undoes a merge that turns it red, so do not spend a full suite run repeating it: other agents share this machine.`
      : `Foreman lands this branch on git's exit code alone: ${task.project} keeps no \`scripts/verify\`. The full run is yours.`;

/**
 * One line per exit the block declares, then what follows when the agent
 * names none. This is the only text an agent block's prompt uses to name an
 * exit: the instructions foreman ships for agent blocks name none, so a drawing that renames or removes one cannot
 * leave them contradicting it. An author block that declares a claim exit
 * (`empty: claim`) is also told when to name it, under its name as drawn. An
 * author on a branch is told what a conflict with its target does to both.
 */
const exitsSection = (block: AgentNode, { task, workspace, pipeline }: AgentRun): string => {
  const claim = claimOf(block);
  // An author's branch that no longer merges is not handed on
  // (`docs/design/review-gate.md`); work on the operator's branch has none.
  const onBranch = block.role === "author" && workspace !== "none";
  const outside = block.role === "review" && submissionOf(task) !== undefined;
  return [
    "## Exits",
    "",
    "End your run by naming one exit:",
    "",
    ...block.exits.map(
      (exit) => `- \`foreman exit ${task.id} ${exit.name}\`: ${whereTo(exit, pipeline, outside)}`,
    ),
    "",
    `Name exactly one exit; a second replaces the first. If you name none, the task ${block.stopped === "park" ? "parks" : "retries"}.${onBranch ? ` While ${labelFor(task.id)} conflicts with its target, foreman refuses an exit that hands it on, and a task whose author names none parks.` : ""}`,
    `Give the exit your notes for the next agent as a third argument: \`foreman exit ${task.id} <exit> -\` reads them from stdin. \`foreman show\` prints them, so a reviewer's findings go here.`,
    ...(claim === undefined
      ? []
      : [
          "",
          `Name \`${claim.name}\` only when trunk already does everything the task asks: first prove it part by part in \`foreman log ${task.id} -\` (code, tests, commits). A reviewer reads the claim. Partly done is not done, and a claim you cannot point at line by line is rejected.`,
        ]),
    "",
    blockedSection(task),
  ].join("\n");
};

/**
 * The blocked endings every agent block may name, which no drawing declares
 * (`blockedOf` in `run-step.ts`): when to name each, and what to record first.
 */
const blockedSection = (task: { readonly id: string; readonly project: string }): string =>
  [
    "If the work cannot go on whatever model tries, name a blocked exit instead. It charges no failure and counts no attempt. The task parks with the reason and your notes, keeps its branch, and returns to the queue once the block clears. Your notes say what unblocks it.",
    "",
    `- \`foreman exit ${task.id} blocked-decision -\`: a decision only the operator can make, when you cannot ask it live with your harness's question tool. File it first: \`foreman add "<the question>" -p ${task.project} -l question\`, then \`foreman blocks <question id> ${task.id}\`. The park clears when the question closes. A recorded operator decision may close it first: \`foreman show <question id>\` then has the answer, so go on with it.`,
    `- \`foreman exit ${task.id} blocked-prerequisite -\`: another task must finish first. Run \`foreman blocks <that task> ${task.id}\` first. The park clears when that task closes.`,
    `- \`foreman exit ${task.id} blocked-stale-brief -\`: the brief contradicts the code, and no reading of it is the work. Log each contradiction first with \`foreman log ${task.id} -\`. The operator clears the park.`,
    `- \`foreman exit ${task.id} blocked-environment -\`: the machine or its tools block the work, and no change in the repository fixes it. Log what you tried first. The operator clears the park.`,
    "",
    "Foreman refuses `blocked-decision` and `blocked-prerequisite` while no open task blocks this one.",
  ].join("\n");

const whereTo = (exit: Exit, pipeline: Pipeline | undefined, outside: boolean): string => {
  if (outside && returnsToAuthor(pipeline, exit)) {
    return "the task parks for the operator with your findings.";
  }
  const charge =
    exit.fails === "author"
      ? ", and the author's model is charged with a failure"
      : exit.fails === "self"
        ? ", and your model is charged with a failure"
        : "";
  return exit.to === undefined
    ? `the task waits here until the operator wires this exit${charge}.`
    : exit.to === QUEUE
      ? `the task returns to the queue${charge}.`
      : `the task goes to ${exit.to}${charge}.`;
};

/**
 * The message that starts a correction round: the reviewer's findings for the
 * lap's author, which resumes its own session or, when the harness gave no
 * session to resume, starts fresh and must read what the first author left.
 */
export const roundPrompt = (input: {
  readonly task: string;
  readonly findings: string;
  /** The exit the author named at its handoff; it names it again when the fix is done. */
  readonly exit: string;
  readonly resumed: boolean;
}): string =>
  [
    "A reviewer read your work and sent you mechanical findings to fix:",
    "",
    input.findings.trim(),
    "",
    ...(input.resumed
      ? []
      : [
          `You start without the earlier session. Before you change anything, read \`git log\` and \`git diff\` in this worktree and \`foreman show ${input.task}\` for the task and its log.`,
          "",
        ]),
    `Fix exactly these findings and nothing else, commit, then name your exit again with \`foreman exit ${input.task} ${input.exit}\`. The reviewer waits for it.`,
  ].join("\n");

/**
 * Ripwire's map with its echo of the query taken out.
 *
 * `ripwire --for` repeats the whole query, here the task's title and
 * description, as the root element's `task` attribute, XML-escaped
 * (`&quot;`, `&#10;` for each newline). The prompt already holds the task in
 * its own section, so the echo is a second, escaped copy of the brief. Ripwire
 * has no flag to leave it out, and the echo still counts against
 * `--token-budget`. An attribute value cannot hold a raw `"`, so the match ends
 * at the value's own closing quote.
 */
const withoutTaskEcho = (map: string): string =>
  map.replace(/^(\s*<ctx\b[^>]*?)\s+task="[^"]*"/, "$1");
