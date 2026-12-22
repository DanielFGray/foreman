import { afterAll, describe, expect, it, test } from "@effect/vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, Option, Schema as S, Sink, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Paths } from "./paths.ts";
import { isRunSchedule, Policy, schedulesOf } from "./policy.ts";
import { type AgentNode, instructionProblems, instructionsOf, type Workspace } from "./pipeline.ts";
import { renameExit } from "./pipeline-belt.ts";
import { pipelineOf, EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { Prompts, STALE_BRIEF_COMMITS } from "./prompt.ts";
import type { Item } from "./records.ts";
import type { CatchUp } from "./repository.ts";
import { authorRun } from "./task-fixture.ts";
import { checkupValues } from "./checkup.ts";
import { PRUNE_BATCH, PRUNE_IDLE_DAYS } from "./prune-candidates.ts";

// Each test makes its own config folder under this one, so one afterAll removes them all.
const scratch = mkdtempSync(join(tmpdir(), "foreman-prompts-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Prompts are prose wrapped at about 85 columns; the tests check what a rule says,
// not where a line happens to break, so whitespace runs read as one space.
const layerWithRipwire = (stdout = "", code = 0, hang = false, ran: string[][] = []) => {
  const exitCode = hang ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(code));
  const output = Stream.make(new TextEncoder().encode(stdout));
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command) || command.command !== "ripwire") {
      throw new Error("unexpected command");
    }
    ran.push(command.args.map(String));
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(hang),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: output,
        stderr: Stream.empty,
        all: output,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    );
  });
  return Layer.effect(Prompts, Prompts.make).pipe(
    Layer.provide(Paths.layer),
    Layer.provide(
      Layer.mergeAll(
        BunFileSystem.layer,
        BunPath.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
};
const promptsLayer = layerWithRipwire();

const run = (
  f: (prompts: Prompts["Service"]) => Effect.Effect<string, unknown>,
  layer = promptsLayer,
) =>
  Prompts.use(f).pipe(
    Effect.provide(layer),
    Effect.map((prompt) => prompt.replace(/\s+/g, " ")),
  );

const blockOf = (role: AgentNode["role"], pipeline = EXAMPLE_PIPELINES.worktree): AgentNode => {
  const block = pipeline.nodes.find(
    (node): node is AgentNode => node.kind === "agent" && node.role === role,
  );
  if (block === undefined) throw new Error(`the pipeline has no ${role}`);
  return block;
};

const authorPrompt = (
  prompts: Prompts["Service"],
  task: Item,
  worktree: string,
  repository: string,
  workspace: Workspace,
  base = "abc1234",
) =>
  prompts.agent(blockOf("author"), {
    task,
    worktree,
    repository,
    workspace,
    base,
    trunk: "develop",
    pipeline: EXAMPLE_PIPELINES.worktree,
  });

const reviewPrompt = (
  prompts: Prompts["Service"],
  task: Item,
  worktree: string,
  repository: string,
  workspace: Workspace,
  base: string,
  verify: string | undefined,
) =>
  prompts.agent(blockOf("review"), {
    task,
    worktree,
    repository,
    workspace,
    base,
    trunk: "develop",
    verify,
    pipeline: EXAMPLE_PIPELINES.worktree,
  });
const item: Item = {
  id: "ts-123456",
  title: "Adopt uncommitted work in foreman",
  status: "in_progress",
  project: "foreman",
  type: "task",
  priority: 2,
  labels: ["onboard"],
  description: "",
  parent: Option.none(),
  lastActivityAt: new Date(),
  closedAt: Option.none(),
  createdAt: new Date(),
  updatedAt: new Date(0),
  definitionOfDone: Option.none(),
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
};

const ready = {
  id: "ts-123456",
  title: "Test task",
  priority: 3,
  project: "foreman",
  labels: [],
  description: "",
  parent: Option.none(),
  createdAt: new Date(),
  updatedAt: new Date(0),
  lastActivityAt: new Date(0),
  closedAt: Option.none(),
  definitionOfDone: Option.none(),
  type: "task",
  status: "open",
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
} as const;

describe("Prompts", () => {
  it.live("ships blast-radius checks in rendered author and reviewer prompts", () =>
    Effect.gen(function* () {
      const author = yield* run((prompts) =>
        authorPrompt(prompts, ready, scratch, scratch, "worktree"),
      );
      const review = yield* run((prompts) =>
        reviewPrompt(prompts, item, scratch, scratch, "worktree", "abc1234", undefined),
      );
      expect(author).toContain("ripwire . --situ=<files>");
      expect(author).toContain("ripwire . --test-gate=<files>");
      expect(review).toContain("ripwire . --situ=<files>");
      expect(review).toContain("git diff --name-only abc1234 HEAD");
      expect(author).toContain("comma-separated");
      expect(review).toContain("comma-separated");
    }),
  );

  const populatedMap =
    '<ctx><sigs><d n="labelFor">const labelFor</d></sigs><tail total="0"></tail></ctx>';

  it.live(
    "includes signatures even when the tail is empty and falls back to the repository for previews",
    () =>
      Effect.gen(function* () {
        const ran: string[][] = [];
        const layer = layerWithRipwire(populatedMap, 0, false, ran);
        const worktree = mkdtempSync(join(scratch, "worktree-"));
        const author = yield* run(
          (prompts) => authorPrompt(prompts, ready, worktree, scratch, "worktree"),
          layer,
        );
        const review = yield* run(
          (prompts) =>
            reviewPrompt(
              prompts,
              item,
              join(scratch, "absent"),
              scratch,
              "worktree",
              "abc1234",
              undefined,
            ),
          layer,
        );
        expect(author).toContain(populatedMap);
        expect(review).toContain(populatedMap);
        expect(ran).toEqual([
          [worktree, `--for=${ready.title}\n${ready.description}`, "--token-budget=4000"],
          [scratch, `--for=${item.title}\n${item.description}`, "--token-budget=4000"],
        ]);
      }),
  );

  it.live(
    "leaves out ripwire's escaped echo of the task, which the task section already holds",
    () =>
      Effect.gen(function* () {
        const echoed =
          '<ctx task="Fix &quot;it&quot;&#10;second line" root="."><sigs><d n="labelFor">const labelFor</d></sigs></ctx>';
        const author = yield* run(
          (prompts) =>
            authorPrompt(prompts, ready, mkdtempSync(join(scratch, "echo-")), scratch, "worktree"),
          layerWithRipwire(echoed),
        );
        expect(author).toContain(
          '<ctx root="."><sigs><d n="labelFor">const labelFor</d></sigs></ctx>',
        );
        expect(author).not.toContain("&#10;");
      }),
  );

  it.live("explains empty maps and failed commands without preventing a prompt", () =>
    Effect.gen(function* () {
      const prompt = (layer: typeof promptsLayer) =>
        run((prompts) => authorPrompt(prompts, ready, scratch, scratch, "worktree"), layer);
      expect(
        yield* prompt(layerWithRipwire('<ctx><sigs></sigs><tail total="0"></tail></ctx>')),
      ).toContain("Ripwire has no useful map for this task.");
      expect(yield* prompt(layerWithRipwire(populatedMap, 3))).toContain("Ripwire failed.");
    }),
  );

  it.live(
    "continues rendering when ripwire times out",
    () =>
      Effect.gen(function* () {
        const prompt = yield* run(
          (prompts) => authorPrompt(prompts, ready, scratch, scratch, "worktree"),
          layerWithRipwire("", 0, true),
        );
        expect(prompt).toContain("Ripwire timed out.");
        expect(prompt).toContain("## Exits");
      }),
    10_000,
  );

  it.live("takes the operator's checkout away from the author", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        authorPrompt(prompts, ready, "/tmp/worktree", "/tmp/repository", "worktree"),
      );

      // Trivial work skips the reviewer, never the landing gate. An author told
      // to merge for itself is the one route past the verification foreman runs.
      expect(prompt).toContain("foreman exit ts-123456 done");
      expect(prompt).toContain("## Ripwire task map");
      expect(prompt).not.toContain("git -C /tmp/repository merge");
      expect(prompt).not.toContain("tasks done ts-123456");
      expect(prompt).toContain("git diff develop...HEAD");
      expect(prompt).toContain("Never enter /tmp/repository");
      expect(prompt).toContain("do not read another task's worktree");
    }),
  );

  it.live(
    "an author and reviewer in the operator's checkout are told it is theirs, not forbidden",
    () =>
      Effect.gen(function* () {
        const author = yield* run((prompts) =>
          authorPrompt(prompts, ready, "/tmp/repository", "/tmp/repository", "branch"),
        );
        expect(author).toContain("This is the operator's own checkout");
        expect(author).toContain("git diff develop...HEAD");
        expect(author).not.toContain("Never enter /tmp/repository");

        const review = yield* run((prompts) =>
          reviewPrompt(
            prompts,
            item,
            "/tmp/repository",
            "/tmp/repository",
            "branch",
            "abc123",
            undefined,
          ),
        );
        expect(review).toContain("the operator's own checkout, which has the task's branch out");
        expect(review).not.toContain("Never run git in /tmp/repository");
      }),
  );

  it.live(
    "an author and reviewer on the operator's own branch read the work from its base and undo nothing",
    () =>
      Effect.gen(function* () {
        const author = yield* run((prompts) =>
          authorPrompt(prompts, ready, "/tmp/repository", "/tmp/repository", "none", "abc123"),
        );
        expect(author).toContain("git log abc123..HEAD");
        // Work on the operator's branch has no branch of its own to conflict.
        expect(author).not.toContain("conflicts with its target");
        expect(author).toContain("git diff abc123 HEAD");
        expect(author).toContain("not by undoing old ones");
        expect(author).not.toContain("Foreman merges");
        expect(author).not.toContain("foreman/ts-123456");

        const review = yield* run((prompts) =>
          reviewPrompt(
            prompts,
            item,
            "/tmp/repository",
            "/tmp/repository",
            "none",
            "abc123",
            "bun test",
          ),
        );
        expect(review).toContain("git -C /tmp/repository diff abc123 HEAD");
        expect(review).toContain("never an undo");
        expect(review).toContain("the full run is yours");
        expect(review).not.toContain("foreman/ts-123456");
      }),
  );

  // A pre-existing failure is filed once per author that hits it, reworded each
  // time, and each duplicate costs the fleet a full suite run. The whole dedup
  // is this block: the search command renders the project, and the instruction
  // is to append to an existing task rather than file a new one.
  it.live("an author searches the backlog before filing a pre-existing failure", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        authorPrompt(prompts, ready, "/tmp/worktree", "/tmp/repository", "worktree"),
      );

      expect(prompt).toContain("foreman list -p foreman");
      expect(prompt).toContain("foreman show ts-123456");
      expect(prompt).not.toMatch(/tasks (show|log)/);
      expect(prompt).toContain("match on the test name, not on");
      expect(prompt).toContain("do not file a new one");
      expect(prompt).toContain('foreman log <id> "<what failed>"');
      expect(prompt).toContain("only when nothing in the backlog describes it");
    }),
  );

  it.live("asks a successful reviewer for an exit, not a merge", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        reviewPrompt(
          prompts,
          item,
          "/tmp/worktree",
          "/tmp/repository",
          "worktree",
          "abc1234",
          "bun test",
        ),
      );

      expect(prompt).toContain("foreman exit ts-123456 approved");
      expect(prompt).toContain("foreman exit ts-123456 returned");
      expect(prompt).not.toContain("tasks label");
      expect(prompt).not.toContain("git -C /tmp/repository merge");
      expect(prompt).not.toContain("tasks done ts-123456");
      expect(prompt).toContain("Never approve work that landing would omit");
    }),
  );

  // A git process in the operator's checkout collides with a landing that
  // holds the index lock, so the whole prompt is asserted to run git nowhere
  // but the worktree, not merely to avoid merging there. The fork point is
  // what makes that possible: without it the author's work cannot be named
  // from inside the worktree at all.
  it.live("keeps every reviewer command out of the operator's checkout", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        reviewPrompt(
          prompts,
          item,
          "/tmp/worktree",
          "/tmp/repository",
          "worktree",
          "abc1234",
          "bun test",
        ),
      );

      expect(prompt).toContain("git -C /tmp/worktree diff abc1234 HEAD");
      expect(prompt).not.toContain("git -C /tmp/repository");
      expect(prompt).toContain("Never run git in /tmp/repository");
      expect(prompt).toContain("Do not read another task's worktree");
    }),
  );

  // Both wordings are asserted because the sentence is the whole of what stops
  // three agents running one machine's test suite at once, and the branch that
  // is never rendered in the operator's own config is the one that would rot.
  it.live("names the landing verification the reviewer must not repeat", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        reviewPrompt(
          prompts,
          item,
          "/tmp/worktree",
          "/tmp/repository",
          "worktree",
          "abc1234",
          "bun test",
        ),
      );

      expect(prompt).toContain("Foreman runs `bun test` in /tmp/repository");
      expect(prompt).toContain("do not spend a full suite run repeating it");
    }),
  );

  it.live("leaves the full run to a reviewer whose project has no verification", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        reviewPrompt(
          prompts,
          item,
          "/tmp/worktree",
          "/tmp/repository",
          "worktree",
          "abc1234",
          undefined,
        ),
      );

      expect(prompt).toContain("lands this branch on git's exit code alone");
      expect(prompt).toContain("The full run is yours");
      expect(prompt).not.toContain("do not spend a full suite run repeating it");
    }),
  );

  it.live("diagnoses stuck work without taking over its implementation", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        prompts.diagnose(item, "/tmp/worktree", "/tmp/repository", "diagnose"),
      );

      expect(prompt).toContain("Diagnose why this attempt appears stuck");
      expect(prompt).toContain("foreman log ts-123456 -");
      expect(prompt).toContain("Do not take over the implementation");
      expect(prompt).not.toContain("tasks open ts-123456");
    }),
  );

  it.live("diagnostic review includes uncommitted edits", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        prompts.diagnose(item, "/tmp/worktree", "/tmp/repository", "review"),
      );

      expect(prompt).toContain("Review the work as it exists, including uncommitted edits");
    }),
  );

  it.live("sends an onboarding agent to the checkout and back off it", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) => prompts.onboard(item, "/tmp/repository"));

      expect(prompt).toContain("git -C /tmp/repository checkout -b foreman/ts-123456");
      // The whole safety of the run rests on the operator's branch ending where
      // they left it, so the instruction to return to it is asserted, not assumed.
      expect(prompt).toContain("git -C /tmp/repository checkout - ");
    }),
  );

  // A rare case reaches only the agents whose task carries its label, so every
  // other prompt stays short; the rule itself must still arrive where it applies.
  it.live("gives the research and already-done rules only to tasks that call for them", () =>
    Effect.gen(function* () {
      const plainAuthor = yield* run((prompts) =>
        authorPrompt(prompts, ready, "/tmp/worktree", "/tmp/repository", "worktree"),
      );
      const researchAuthor = yield* run((prompts) =>
        authorPrompt(
          prompts,
          { ...ready, labels: ["research"] },
          "/tmp/worktree",
          "/tmp/repository",
          "worktree",
        ),
      );
      expect(plainAuthor).not.toContain("labelled `research`");
      expect(researchAuthor).toContain("labelled `research`: the deliverable is a report");

      const review = (labels: ReadonlyArray<string>, alreadyDone = false) =>
        run((prompts) =>
          reviewPrompt(
            prompts,
            {
              ...item,
              labels: [...labels],
              runs: alreadyDone
                ? [authorRun("cheap", { open: false, ending: "already-done" })]
                : [],
            },
            "/tmp/worktree",
            "/tmp/repository",
            "worktree",
            "abc1234",
            "bun test",
          ),
        );
      const plain = yield* review([]);
      expect(plain).not.toContain("ended its run `already-done`");
      expect(plain).not.toContain("labelled `research`");
      expect(yield* review([], true)).toContain("ended its run `already-done`");
      expect(yield* review(["research"])).toContain(
        "labelled `research`: the deliverable is the report",
      );
    }),
  );

  it.live(
    "a prompt is the task, the workspace, the instructions and the exits, in that order",
    () =>
      Effect.gen(function* () {
        const prompt = yield* run((prompts) =>
          authorPrompt(prompts, ready, "/tmp/worktree", "/tmp/repository", "worktree"),
        );
        const order = ["## Task", "## Workspace", "## Start", "## Exits"].map((heading) =>
          prompt.indexOf(heading),
        );
        expect(order.every((at) => at >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        expect(prompt).toContain(
          "`foreman exit ts-123456 already-done`: the task goes to review-gate.",
        );
        expect(prompt).toContain("If you name none, the task retries.");
      }),
  );

  // The operator draws the contract: a new exit, a park on a stop and their
  // own instructions file all reach the agent with no change to foreman.
  it.live("an operator's drawing and instructions file make the prompt", () =>
    Effect.gen(function* () {
      const config = mkdtempSync(join(scratch, "prompts-"));
      mkdirSync(join(config, "foreman", "prompts"), { recursive: true });
      writeFileSync(
        join(config, "foreman", "prompts", "careful.md"),
        "Read {{ task }} twice in {{ worktree }}.",
      );
      const block: AgentNode = {
        kind: "agent",
        id: "careful",
        role: "review",
        model: "reviewers",
        instructions: "careful",
        stopped: "park",
        exits: [
          { id: "approved", name: "approved", to: "land-gate" },
          { id: "needs-tests", name: "needs-tests", to: "queue", fails: "author" },
        ],
      };
      const previous = process.env["XDG_CONFIG_HOME"];
      process.env["XDG_CONFIG_HOME"] = config;
      try {
        const prompt = yield* run((prompts) =>
          prompts.agent(block, {
            task: item,
            worktree: "/tmp/worktree",
            repository: "/tmp/repository",
            workspace: "worktree",
            base: "abc1234",
            trunk: "develop",
            pipeline: undefined,
          }),
        );
        expect(prompt).toContain("Read ts-123456 twice in /tmp/worktree.");
        expect(prompt).toContain(
          "`foreman exit ts-123456 needs-tests`: the task returns to the queue, and the author's model is charged with a failure.",
        );
        expect(prompt).not.toContain("returned");
        expect(prompt).toContain("If you name none, the task parks.");
      } finally {
        if (previous === undefined) delete process.env["XDG_CONFIG_HOME"];
        else process.env["XDG_CONFIG_HOME"] = previous;
      }
    }),
  );

  it.live("an unknown placeholder is a problem in the drawing and refuses the render", () =>
    Effect.gen(function* () {
      const block: AgentNode = { ...blockOf("author"), instructions: "typo" };
      const pipeline = { nodes: [block] };
      expect(instructionProblems(pipeline, new Map([["typo", "Read {{ title }}."]]))).toEqual([
        "author: typo.md uses {{ title }}, which is no placeholder: use task, project, branch, base, worktree",
      ]);
      expect(instructionProblems(pipeline, new Map())).toEqual([
        "author: no readable instructions file is named typo.md",
      ]);
      expect(
        instructionProblems(
          EXAMPLE_PIPELINES.worktree,
          new Map([
            ["author", "{{ base }}"],
            ["review", ""],
          ]),
        ),
      ).toEqual([]);

      const config = mkdtempSync(join(scratch, "prompts-"));
      mkdirSync(join(config, "foreman", "prompts"), { recursive: true });
      writeFileSync(join(config, "foreman", "prompts", "typo.md"), "Read {{ title }}.");
      const previous = process.env["XDG_CONFIG_HOME"];
      process.env["XDG_CONFIG_HOME"] = config;
      try {
        const failure = yield* Prompts.use((prompts) =>
          prompts.agent(block, {
            task: ready,
            worktree: "/tmp/worktree",
            repository: "/tmp/repository",
            workspace: "worktree",
            base: "abc1234",
            trunk: "develop",
            pipeline: undefined,
          }),
        ).pipe(Effect.flip, Effect.provide(promptsLayer));
        expect(failure.message).toContain("{{ title }} is no placeholder");
      } finally {
        if (previous === undefined) delete process.env["XDG_CONFIG_HOME"];
        else process.env["XDG_CONFIG_HOME"] = previous;
      }
    }),
  );

  it.live("an operator's file wins over the instructions foreman ships", () =>
    Effect.gen(function* () {
      const config = mkdtempSync(join(scratch, "prompts-"));
      mkdirSync(join(config, "foreman", "prompts"), { recursive: true });
      writeFileSync(
        join(config, "foreman", "prompts", "author.md"),
        "Operator text for {{ task }}.",
      );
      const previous = process.env["XDG_CONFIG_HOME"];
      process.env["XDG_CONFIG_HOME"] = config;
      try {
        const prompt = yield* run((prompts) =>
          authorPrompt(prompts, ready, "/tmp/worktree", "/tmp/repository", "worktree"),
        );
        expect(prompt).toContain("Operator text for ts-123456.");
        expect(prompt).not.toContain("You are working alone on one task");
        expect(prompt).toContain("`foreman exit ts-123456 done`");
      } finally {
        if (previous === undefined) delete process.env["XDG_CONFIG_HOME"];
        else process.env["XDG_CONFIG_HOME"] = previous;
      }
    }),
  );
});

// A drawing may rename or remove any exit, so the instructions foreman ships
// for agent blocks name none: only the generated Exits section does, from the
// block itself.
describe("the instructions foreman ships for agent blocks", () => {
  const exitNames = new Set(
    Object.values(EXAMPLE_PIPELINES).flatMap((pipeline) =>
      pipeline.nodes.flatMap((node) =>
        node.kind === "agent" || node.kind === "command" ? node.exits.map((exit) => exit.name) : [],
      ),
    ),
  );

  const shipped = new Set(
    Object.values(EXAMPLE_PIPELINES).flatMap((pipeline) =>
      pipeline.nodes.flatMap((node) => (node.kind === "agent" ? [instructionsOf(node)] : [])),
    ),
  );

  for (const name of shipped) {
    test(`${name}.md names no exit`, () => {
      const text = readFileSync(join(import.meta.dirname, "..", "prompts", `${name}.md`), "utf8");
      expect(text).not.toContain("foreman exit");
      for (const exit of exitNames) expect(text).not.toContain(`\`${exit}\``);
    });
  }

  it.live(
    "every agent block's prompt offers the four blocked exits, which no drawing declares",
    () =>
      Effect.gen(function* () {
        for (const role of ["author", "review"] as const) {
          const prompt = yield* run((prompts) =>
            prompts.agent(blockOf(role), {
              task:
                role === "author"
                  ? ready
                  : { ...item, runs: [authorRun("cheap", { open: false, ending: "done" })] },
              worktree: "/tmp/worktree",
              repository: "/tmp/repository",
              workspace: "worktree",
              base: "abc1234",
              trunk: "develop",
              pipeline: EXAMPLE_PIPELINES.worktree,
            }),
          );
          const id = role === "author" ? ready.id : item.id;
          for (const reason of ["decision", "prerequisite", "stale-brief", "environment"]) {
            expect(prompt).toContain(`\`foreman exit ${id} blocked-${reason} -\``);
          }
          expect(prompt).toContain(`\`foreman blocks <question id> ${id}\``);
          expect(prompt).toContain("It charges no failure and counts no attempt.");
          // Each role's live-ask instruction, with its wait and options requirements,
          // matched across line wraps. prompt.ts's blocked exit does not repeat it,
          // so the test fails when a role's own prompt file loses the instruction.
          const flat = prompt.replace(/\s+/g, " ");
          expect(flat).toContain(
            "ask it with your harness's question tool (for example `AskUserQuestion` in Claude Code): one question, 2-4 options, the recommended option first. Wait for the answer, then log it as a decision.",
          );
          if (role === "review") {
            expect(flat).toContain(
              "Do not answer it, and do not ask it again with your question tool.",
            );
          }
        }
      }),
  );

  it.live("the claim guidance follows the declared claim, under the name it is drawn with", () =>
    Effect.gen(function* () {
      const pipeline = pipelineOf(
        renameExit(EXAMPLE_PIPELINES.worktree, "author", "already-done", "nothing-to-do"),
      );
      const author = blockOf("author", pipeline);
      const prompt = (block: AgentNode) =>
        run((prompts) =>
          prompts.agent(block, {
            task: ready,
            worktree: "/tmp/worktree",
            repository: "/tmp/repository",
            workspace: "worktree",
            base: "abc1234",
            trunk: "develop",
            pipeline,
          }),
        );
      const renamed = yield* prompt(author);
      expect(renamed).toContain("`foreman exit ts-123456 nothing-to-do`");
      expect(renamed).toContain(
        "Name `nothing-to-do` only when trunk already does everything the task asks",
      );
      expect(renamed).not.toContain("already-done");
      // A name alone means nothing: an exit called already-done that declares
      // no claim gets no guidance.
      const unmarked = yield* prompt({
        ...blockOf("author"),
        exits: blockOf("author").exits.map(({ empty: _empty, ...exit }) => exit),
      });
      expect(unmarked).not.toContain("only when trunk already does everything");

      // The reviewer reads the claim the author made, under its name as drawn now.
      const review = yield* run((prompts) =>
        prompts.agent(blockOf("review"), {
          task: { ...item, runs: [authorRun("cheap", { open: false, ending: "already-done" })] },
          worktree: "/tmp/worktree",
          repository: "/tmp/repository",
          workspace: "worktree",
          base: "abc1234",
          trunk: "develop",
          pipeline,
        }),
      );
      expect(review).toContain(
        "ended its run `nothing-to-do`: it claims trunk (`develop`) already does",
      );
    }),
  );
});

describe("a schedule's template read through the real reader", () => {
  const withConfigDirectory = <A, E, R>(
    files: Record<string, string>,
    f: () => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(scratch, "config-"));
      mkdirSync(join(root, "foreman", "prompts"), { recursive: true });
      for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(root, "foreman", "prompts", `${name}.md`), text);
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const before = process.env["XDG_CONFIG_HOME"];
          process.env["XDG_CONFIG_HOME"] = root;
          return before;
        }),
        (before) =>
          Effect.sync(() => {
            if (before === undefined) delete process.env["XDG_CONFIG_HOME"];
            else process.env["XDG_CONFIG_HOME"] = before;
          }),
      );
      return yield* f();
    }).pipe(Effect.scoped);

  // The template a policy file names, as the dispatcher reads it from the policy.
  const templateOf = (template: string) => {
    const policy = S.decodeSync(Policy)({
      projects: {
        alpha: { schedules: [{ name: "retro", every: { landed: 5 }, title: "t", template }] },
      },
    });
    const [schedule] = schedulesOf(policy, "alpha");
    if (schedule === undefined || isRunSchedule(schedule)) {
      throw new Error("the policy has no filing schedule");
    }
    return schedule.template;
  };

  const render = (template: string) =>
    Prompts.use((prompts) =>
      prompts.template(template, { project: "alpha", since: "2026-01-01T00:00:00.000Z" }),
    ).pipe(Effect.provide(promptsLayer));

  it.live("the operator's copy named by a policy entry's .md wins over the shipped file", () =>
    Effect.gen(function* () {
      const text = yield* withConfigDirectory(
        { retro: "Operator retro: {{ project }} since {{ since }}." },
        () => render(templateOf("retro.md")),
      );
      expect(text).toBe("Operator retro: alpha since 2026-01-01T00:00:00.000Z.");
    }),
  );

  it.live("the shipped retro template renders with the values a schedule gives it", () =>
    Effect.gen(function* () {
      const text = yield* withConfigDirectory({}, () => render(templateOf("retro.md")));
      expect(text).not.toContain("{{");
      expect(text).toContain("foreman runs -p alpha --since 2026-01-01T00:00:00.000Z");
    }),
  );
});

describe("vars", () => {
  const withVars: AgentNode = {
    ...blockOf("review"),
    instructions: "focused",
    vars: { focus: "security" },
  };

  test("instructions may use the block's vars, and not another block's", () => {
    const texts = new Map([["focused", "Look at {{ focus }}."]]);
    expect(instructionProblems({ nodes: [withVars] }, texts)).toEqual([]);
    const without: AgentNode = { ...withVars, vars: undefined };
    expect(instructionProblems({ nodes: [without] }, texts)).toEqual([
      "review: focused.md uses {{ focus }}, which is no placeholder: use task, project, branch, base, worktree",
    ]);
  });

  it.live("a var's value reaches the rendered prompt", () =>
    Effect.gen(function* () {
      const config = mkdtempSync(join(scratch, "prompts-"));
      mkdirSync(join(config, "foreman", "prompts"), { recursive: true });
      writeFileSync(join(config, "foreman", "prompts", "focused.md"), "Look at {{ focus }}.");
      const previous = process.env["XDG_CONFIG_HOME"];
      process.env["XDG_CONFIG_HOME"] = config;
      try {
        const prompt = yield* run((prompts) =>
          prompts.agent(withVars, {
            task: ready,
            worktree: "/tmp/worktree",
            repository: "/tmp/repository",
            workspace: "worktree",
            base: "abc1234",
            trunk: "develop",
            pipeline: undefined,
          }),
        );
        expect(prompt).toContain("Look at security.");
      } finally {
        if (previous === undefined) delete process.env["XDG_CONFIG_HOME"];
        else process.env["XDG_CONFIG_HOME"] = previous;
      }
    }),
  );
});

describe("an author on old work", () => {
  const author = (extra: { briefAge?: { days: number; commits: number }; catchUp?: CatchUp }) =>
    run((prompts) =>
      prompts.agent(blockOf("author"), {
        task: ready,
        worktree: "/tmp/worktree",
        repository: "/tmp/repository",
        workspace: "worktree",
        base: "abc1234",
        trunk: "develop",
        pipeline: EXAMPLE_PIPELINES.worktree,
        ...extra,
      }),
    );

  it.live("is told to check a brief trunk has moved far past, and how to claim it done", () =>
    Effect.gen(function* () {
      const prompt = yield* author({ briefAge: { days: 40, commits: STALE_BRIEF_COMMITS } });
      expect(prompt).toContain(
        `filed 40 days ago, and develop has taken ${STALE_BRIEF_COMMITS} commits since`,
      );
      expect(prompt).toContain("foreman log ts-123456 -");
      expect(prompt).toContain("name `already-done`");
    }),
  );

  it.live("is not warned about a brief trunk has barely moved past", () =>
    Effect.gen(function* () {
      const prompt = yield* author({ briefAge: { days: 40, commits: STALE_BRIEF_COMMITS - 1 } });
      expect(prompt).not.toContain("days ago");
    }),
  );

  it.live("is told what foreman merged into its branch", () =>
    Effect.gen(function* () {
      const prompt = yield* author({
        catchUp: { _tag: "Merged", target: "develop", behind: 12, commit: "0123456789abcdef" },
      });
      expect(prompt).toContain("foreman/ts-123456 was 12 commits behind develop");
      expect(prompt).toContain("(0123456)");
    }),
  );

  it.live("merges a conflicting trunk itself first, and never rebases", () =>
    Effect.gen(function* () {
      const prompt = yield* author({
        catchUp: { _tag: "Conflicts", target: "develop", behind: 3, paths: ["a.ts", "b.ts"] },
      });
      expect(prompt).toContain("conflicts in a.ts, b.ts");
      expect(prompt).toContain("run `git merge develop`");
      expect(prompt).toContain("Never rebase");
      expect(prompt).toContain("Keep both sides' behaviour");
      // The catch-up line and the Exits section must agree on what a stop
      // does: the drawing's block retries, a conflicting branch parks.
      expect(prompt).toContain(
        "`foreman log` the conflicting hunks on the task and stop without naming an exit: the task then parks for the operator.",
      );
      expect(prompt).toContain(
        "If you name none, the task retries. While foreman/ts-123456 conflicts with its target, foreman refuses an exit that hands it on, and a task whose author names none parks.",
      );
      expect(prompt).not.toContain("exit that leads to a park");
    }),
  );

  it.live("hears nothing about a branch that was already current", () =>
    Effect.gen(function* () {
      expect(yield* author({ catchUp: { _tag: "Current" } })).toBe(yield* author({}));
    }),
  );
});

describe("checkup prompt", () => {
  it.live("holds the order, the timebox and the rounds", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) =>
        prompts.template("checkup", checkupValues("2026-01-02")),
      );
      const order = [
        "Burn-down",
        "parked task",
        "Overnight failures",
        "prune batch",
        "Proposals",
        "queue:",
      ];
      const at = order.map((step) => prompt.indexOf(step));
      expect(at).toEqual(at.toSorted((a, b) => a - b));
      expect(at).not.toContain(-1);
      expect(prompt).toContain("30 minutes");
      expect(prompt).toContain("4 questions");
      expect(prompt).toContain("foreman burndown --json");
      expect(prompt).toContain("foreman merge-question <duplicate> <kept>");
      expect(prompt).toContain("foreman prune-candidates --json");
      expect(prompt).toContain('foreman prune-cancel <id> --reason "<reason>"');
      expect(prompt).toContain('foreman log <id> "kept: <reason>"');
      expect(prompt).toContain(`${PRUNE_IDLE_DAYS} days`);
      expect(prompt).toContain(`at most ${PRUNE_BATCH}`);
      expect(prompt).not.toContain("{{");
    }),
  );
});

describe("intake prompt", () => {
  it.live("names the project, files open tasks and never dispatches", () =>
    Effect.gen(function* () {
      const prompt = yield* run((prompts) => prompts.template("intake", { project: "widgets" }));
      expect(prompt).toContain("intake coordinator for widgets");
      expect(prompt).toContain("foreman add");
      expect(prompt).toContain("-p widgets");
      expect(prompt).toContain("Never pass `--dispatch`");
    }),
  );
});
