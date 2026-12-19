import { Effect, Option, Ref } from "effect";
import { Github, pullRequestsOf, requiredChecksOf } from "../github.ts";
import { Fleet, labelFor, taskOf, type Worker } from "../fleet.ts";
import { Prompts } from "../prompt.ts";
import { type Policy, pullRequestOf, trackerOf } from "../policy.ts";
import { epicChainsOf, queueEntriesOf } from "../queue.ts";
import { Paths } from "../paths.ts";
import { readPolicy } from "../policy-file.ts";
import {
  readPipelines,
  type ProjectPipeline,
  pipelineFor,
  projectPipeline,
} from "../pipeline-file.ts";
import { readCommandKinds } from "../command-kinds-file.ts";
import { instructionNames, isUnderReview, offersOf } from "../pipeline.ts";
import { type PullRequestReading, readingOf } from "../pull-request-landing.ts";
import type { Seats } from "../reviewers.ts";
import { type Hold, Repository } from "../repository.ts";
import { type Held } from "./model.ts";
import { ours } from "./fleet-state.ts";
import { landedCommit, routedCommit } from "../lap.ts";
import { type Item, Records } from "../records.ts";
import { type RepositoryError, TrackerError } from "../errors.ts";
import { type Project } from "../projects.ts";
import { Tracker } from "../tracker.ts";
import {
  occupancyOf,
  occupies,
  placementIn,
  returnedFrom,
  runningPipeline,
  workspaceOf,
} from "./placement.ts";
import { DispatcherState } from "./state.ts";
import { makeWorkspaces } from "./workspaces.ts";

/**
 * What one reading of the world said.
 *
 * `observe` asks the sources and returns only what every consumer needs.
 * Nothing here decides what to do; the reading's interpretation does that.
 */
export const makeWorld = Effect.gen(function* () {
  const fleet = yield* Fleet;
  const records = yield* Records;
  const tracker = yield* Tracker;
  const repository = yield* Repository;
  const prompts = yield* Prompts;
  const github = yield* Github;
  const paths = yield* Paths;
  const dispatcherState = yield* DispatcherState;
  const platform = dispatcherState.platform;
  const signedOut = dispatcherState.signedOut;
  const repoOf = dispatcherState.repoOf;
  const { resolveProjects, targetHoldsOf } = yield* makeWorkspaces;

  /**
   * One reading of the world, holding only what every consumer of it needs.
   *
   * The tick reads twice — the passes between the two write to the store and
   * to git, so what fill decides from must be read after them — and this is
   * the part both readings pay for. Everything here gates a dispatch: `held`
   * passes a project over, `branches` says which reviews have a diff behind
   * them, and the focus scope decides the reserved slot. The columns that
   * only a person looks at are read in `interpret` instead, so the second
   * reading does not pay for them.
   */
  const observe = (seats: Seats) =>
    Effect.gen(function* () {
      // The roster is every dispatcher's: the fleet lists every task's workers
      // whoever started them, and a label records no ownership — two
      // foremen against different configs are not competing for the same
      // slots. The checkout a workspace's worktree belongs to is what the
      // config's project set scopes, and the fleet reports it, so ownership is
      // settled before the store is asked anything. Scoping by the task's
      // project instead means one store read per workspace on the machine
      // before knowing whether any of them is this dispatcher's — and it cannot
      // classify a workspace whose task has been deleted at all.
      const everyone = yield* fleet.roster;

      // The operator's policy, read every pass so an edit takes effect on the
      // next one. Its registry names the projects.
      const { policy, error: policyError } = yield* readPolicy(paths.policy).pipe(
        Effect.provideContext(platform),
      );
      const resolved = yield* resolveProjects(policy);

      // Each project's tracker reads its tasks once for this reading. A
      // project whose tracker did not answer leaves the project set: none of
      // its workers is ours this reading, so none settles or reads as an
      // orphan, and none of its branches is swept, because the tracker that
      // would say which tasks still hold them said nothing.
      const unreachable = yield* Effect.forEach(resolved.projects, (project) =>
        Effect.gen(function* () {
          const reason = yield* Ref.get(signedOut);
          if (trackerOf(policy, project.name) === "github" && Option.isSome(reason)) {
            return yield* new TrackerError({ command: "gh auth status", detail: reason.value });
          }
          yield* tracker.refresh(project.name);
        }).pipe(
          Effect.as<ReadonlyArray<Held>>([]),
          Effect.catch((error) =>
            Effect.logWarning(`holding ${project.name}: ${error.message}`).pipe(
              Effect.as<ReadonlyArray<Held>>([
                { project: project.name, reason: "unreachable", detail: error.message },
              ]),
            ),
          ),
        ),
      ).pipe(Effect.map((rows) => rows.flat()));
      const projects = resolved.projects.filter(
        (project) => !unreachable.some((held) => held.project === project.name),
      );
      // A draining project stays in the set so its work finishes, and takes no new work.
      const taking = new Set(
        projects.filter((project) => !project.removing).map((project) => project.name),
      );
      const roster = ours(everyone, new Set(projects.map((project) => project.directory)));

      // Every workspace's task, read once. The roster is joined to the store
      // rather than filtered through status queries, because a task leaves a
      // column's status at the exact moment it moves to another — the durable
      // join is what lets work that has reached a terminal state still be
      // settled.
      //
      // A store that would not answer is not an answer: the workspace is left
      // out of this reading entirely and the next tick asks again. Only
      // `lookup` returning nothing is a fact, and it makes the workspace an
      // orphan below.
      const scopedNames = new Set(projects.map((project) => project.name));
      const readings = yield* Effect.forEach(roster, (worker) =>
        records.lookup(worker.task).pipe(
          Effect.map((task) => [{ worker, task }] as const),
          Effect.catch((error) =>
            Effect.logWarning(`skipped worker ${worker.task}: ${error}`).pipe(
              Effect.as<ReadonlyArray<{ worker: Worker; task: Option.Option<Item> }>>([]),
            ),
          ),
        ),
      ).pipe(
        Effect.map((entries) => entries.flat()),
        // A hand worker has no checkout to be scoped by, so its task's project
        // decides whether it is this dispatcher's to count.
        Effect.map((entries) =>
          entries.filter(
            ({ worker, task }) =>
              worker.owner === "foreman" ||
              (Option.isSome(task) && scopedNames.has(task.value.project)),
          ),
        ),
      );

      // Each checkout's tip and its uncommitted paths. A task that works in the
      // operator's checkout starts only from a clean tree, and a task on the
      // operator's own branch reads its work at that tip. A checkout that cannot
      // answer is held as unreadable, so nothing starts or lands there.
      type CheckoutState = {
        readonly project: string;
        readonly changes: ReadonlyArray<string>;
        readonly head: string | undefined;
        readonly unanswered: string | undefined;
      };
      const checkoutStates = yield* Effect.forEach(
        projects,
        (project): Effect.Effect<CheckoutState> =>
          Effect.all([
            repository.changes(project.directory),
            repository.head(project.directory),
          ]).pipe(
            Effect.map(([changes, head]): CheckoutState => ({
              project: project.name,
              changes,
              head,
              unanswered: undefined,
            })),
            Effect.catch((error: RepositoryError): Effect.Effect<CheckoutState> =>
              Effect.succeed({
                project: project.name,
                changes: [],
                head: undefined,
                unanswered: error.detail,
              }),
            ),
          ),
      );
      const changes: ReadonlyMap<string, ReadonlyArray<string>> = new Map(
        checkoutStates
          .filter((entry) => entry.unanswered === undefined && entry.changes.length > 0)
          .map((entry) => [entry.project, entry.changes] as const),
      );
      const unanswered = checkoutStates.flatMap((entry): ReadonlyArray<Held> =>
        entry.unanswered === undefined
          ? []
          : [{ project: entry.project, reason: "unreadable", detail: entry.unanswered }],
      );
      const heads = new Map(checkoutStates.map((entry) => [entry.project, entry.head] as const));

      // Which checkouts the operator is presently working in. Read every tick
      // like everything else: you clean a tree up between two ticks and the
      // project comes back on its own. The reason rides along, because a hold
      // that clears itself and one that needs a hand-run command must not read
      // the same on the dashboard.
      const checkouts = yield* Effect.forEach(projects, (project) =>
        repository.isFree(project.directory).pipe(
          Effect.map((result: Hold): ReadonlyArray<Held> =>
            result._tag === "Clean"
              ? []
              : [
                  {
                    project: project.name,
                    reason: result.reason,
                    detail: result.detail,
                    ...(result.branch === undefined ? {} : { branch: result.branch }),
                  },
                ],
          ),
          // A checkout foreman cannot read is a checkout it must not merge
          // into either, so an unreadable repository is held rather than free.
          Effect.catch((error: RepositoryError) =>
            Effect.logWarning(`holding ${project.name}: ${error}`).pipe(
              Effect.as<ReadonlyArray<Held>>([
                {
                  project: project.name,
                  reason: "unreadable",
                  detail: error.detail,
                },
              ]),
            ),
          ),
        ),
      ).pipe(
        Effect.map((rows) => rows.reduce<ReadonlyArray<Held>>((all, row) => [...all, ...row], [])),
      );
      const checkoutHolds: ReadonlyArray<Held> = [
        ...resolved.missing,
        ...checkouts,
        ...unreachable,
        ...unanswered,
      ];

      // Every claimed task across every tracker, narrowed to the projects of
      // this reading. A project whose tracker failed or whose checkout is
      // missing is held, so its claims are not read this reading.
      // Placement later splits working authors from tasks under review.
      const everywhere = yield* records.claimedEverywhere;
      const reachable = new Set(projects.map((project) => project.name));
      const claims = everywhere.filter((task) => reachable.has(task.project));
      const inFlight = claims.filter((task) => task.parked === undefined);
      // One query, gated by the task store: `ready` returns a task only once every task
      // blocking it is done, whichever project that blocker lives in. The
      // allowlist is applied afterwards, to the tasks store's answer rather than to the
      // question, so a blocker outside the fleet still holds its dependents.
      const ready = yield* records.ready(Option.none());
      const readyIds = new Set(ready.map((task) => task.id));
      // A parked open task the store holds back for an open blocker: it waits
      // in the operator's column, and only `ready` may say its blocker closed.
      const onBlocker = (yield* records.parkedOpen).filter(
        (task) => reachable.has(task.project) && !readyIds.has(task.id),
      );
      // A remote tracker can move a claim before the records transaction commits.
      // The park owns placement until a decision clears it.
      const queue = [...ready, ...claims.filter((task) => task.parked !== undefined), ...onBlocker];
      // The queue ranks by the epics over its own tasks; a board groups the
      // claimed tasks by theirs too.
      const epics = yield* records.epicsOver([...queue, ...inFlight]);

      // Each project's pipeline, read with the policy and checked against the
      // ladder on every pass: a ladder edit can make a drawing invalid.
      const drawings = yield* readPipelines(paths.pipelines).pipe(Effect.provideContext(platform));
      const kinds = (yield* readCommandKinds(paths.commands).pipe(Effect.provideContext(platform)))
        .value.commands;
      const offers = offersOf(seats);
      // One expansion per project: instruction names come from those readings.
      const projectReadings = projects.map(
        (project) => [project.name, pipelineFor(drawings.value, project.name)] as const,
      );
      const instructionSources = [
        ...projectReadings.flatMap(([, reading]) =>
          reading._tag === "Expanded" ? [reading.pipeline] : [],
        ),
      ];
      const instructions = yield* prompts.instructions(
        instructionSources.flatMap(instructionNames),
      );
      const pipelines: ReadonlyMap<string, ProjectPipeline> = new Map(
        projectReadings.map(([name, reading]) => [
          name,
          projectPipeline(reading, drawings.error, offers, instructions, kinds),
        ]),
      );
      const targetHolds = yield* Effect.forEach(projects, (project) => {
        const pipeline = runningPipeline(pipelines, project.name);
        return pipeline === undefined ? Effect.succeed([]) : targetHoldsOf(project, pipeline);
      }).pipe(Effect.map((rows) => rows.flat()));

      // Foreman's branches, in every project. One read, three questions: which
      // branches nothing in the pipeline accounts for, whether a task handed
      // back for review has anything on it, and which refs the sweep may
      // delete. One read keeps these answers consistent.
      const branchReads = yield* Effect.forEach(projects, (project) =>
        repository.branches(project.directory).pipe(
          Effect.map((refs) => ({ project, refs, error: undefined as string | undefined })),
          Effect.catch((error: RepositoryError) =>
            Effect.logWarning(`skipped ${project.name}'s branches: ${error}`).pipe(
              Effect.as({ project, refs: [], error: error.detail }),
            ),
          ),
        ),
      );
      const branchReadHolds: ReadonlyArray<Held> = branchReads.flatMap(({ project, error }) =>
        error === undefined ? [] : [{ project: project.name, reason: "unreadable", detail: error }],
      );
      const branches = branchReads.flatMap(({ project, refs }) =>
        refs.flatMap((ref) => {
          const task = taskOf(ref.branch);
          return task
            ? [
                {
                  ...ref,
                  project: project.name,
                  directory: project.directory,
                  task,
                },
              ]
            : [];
        }),
      );

      // An approval is bound to the commit the reviewer read, so every task
      // carries the tip its work has in this reading: its branch's, or, for a
      // direct task, the checkout's while it holds the checkout. A task that
      // landed on a route that goes on has no branch: its tip is the commit
      // it landed as.
      const tips = new Map(branches.map((entry) => [entry.task, entry.tip] as const));

      const withTip = (task: Item): Item => ({
        ...task,
        tip:
          landedCommit(task) ??
          (workspaceOf(pipelines, task) === "none"
            ? occupies(pipelines, task)
              ? heads.get(task.project)
              : undefined
            : tips.get(task.id)),
      });

      const tipped = inFlight.map(withTip);
      const claimed = tipped.filter((task) => !isUnderReview(placementIn(pipelines, task)));
      const reviewing = tipped.filter((task) => isUnderReview(placementIn(pipelines, task)));

      const occupancy = occupancyOf(pipelines, [...claimed, ...reviewing, ...queue]);

      // The pull request of each task at a pull-request land block, and of
      // each queued task such a landing returned (`returnedFrom`). It is the
      // world's record of that landing, so it is read like git, every reading. A
      // returned task costs one `gh` call per reading until it is claimed again
      // or its branch is gone, because its reason is read from that pull request.
      const tippedQueue = queue.map(withTip);
      const pullRequests = new Map(
        yield* Effect.forEach([...claimed, ...reviewing, ...tippedQueue], (task) => {
          const placement = placementIn(pipelines, task);
          const land =
            placement._tag === "At" && placement.node.kind === "land"
              ? placement.node
              : returnedFrom(pipelines, task);
          const project = projects.find((candidate) => candidate.name === task.project);
          return land?.how === "pull-request" && project !== undefined
            ? readPullRequest(task, project, policy).pipe(
                Effect.map((reading) => [[task.id, reading] as const]),
              )
            : Effect.succeed([]);
        }).pipe(Effect.map((entries) => entries.flat())),
      );

      // The page of each task in hand, for the front ends. It comes from the
      // read the refresh above made, so it asks nothing new.
      const urls = new Map(
        yield* Effect.forEach([...claimed, ...reviewing, ...queue], (task) =>
          tracker.url(task.id).pipe(
            Effect.map(
              Option.match({ onNone: () => [], onSome: (url) => [[task.id, url] as const] }),
            ),
            Effect.orElseSucceed(() => []),
          ),
        ).pipe(Effect.map((entries) => entries.flat())),
      );

      // The policy's work-queue entries resolved to tracker items. A task's own
      // id is read too, so the queue knows an entry is closed or gone; an epic
      // entry carries its status and type. A lookup that fails is kept as an
      // unreadable entry, so one unreachable tracker cannot stop the tick.
      const queueEntries = yield* queueEntriesOf(policy.queue, records.lookup);
      // The epics each task sits under, out to the root: an epic may hold
      // another epic, so a queued outer epic grants its whole subtree. The
      // entries already read answer for their own ids.
      const epicChains = yield* epicChainsOf(
        [...queue, ...claimed, ...reviewing],
        records.lookup,
        queueEntries,
      );

      return {
        projects,
        taking,
        readings: readings.map(({ worker, task }) => ({
          worker,
          task: Option.map(task, withTip),
        })),
        roster,
        held: [...checkoutHolds, ...branchReadHolds, ...targetHolds, ...occupancy],
        seats,
        claimed,
        reviewing,
        epics,
        queue: tippedQueue,
        onBlocker: new Set(onBlocker.map((task) => task.id)) as ReadonlySet<string>,
        queueEntries,
        epicChains,
        policy,
        policyError,
        pipelines,
        branches,
        changes,
        pullRequests,
        urls,
        everyProject: resolved.projects,
      } as const;
    });

  /**
   * What the pull request of a task's branch says about its approved
   * commit. A failed read is `Unreadable`, logged, and the task takes no
   * step there this reading.
   */
  const readPullRequest = (task: Item, project: Project, policy: Policy) =>
    Effect.gen(function* () {
      const approved = routedCommit(task);
      if (approved === undefined) {
        return { _tag: "Unreadable", detail: "no approved commit" } as const;
      }
      const settings = pullRequestOf(policy, task.project);
      if (settings.review === "approve" && reviewToken(settings.reviewTokenEnv) === undefined) {
        return {
          _tag: "Unreadable",
          detail: `${project.name} posts approving reviews, but ${settings.reviewTokenEnv ?? "no reviewTokenEnv"} names no token`,
        } as const;
      }
      const repo = yield* repoOf(task.project);
      const pulls = yield* pullRequestsOf(repo, labelFor(task.id));
      const open = pulls.find((pr) => pr.state === "OPEN" && pr.head !== approved);
      const behind =
        open !== undefined && (yield* repository.descends(project.directory, open.head, approved));
      const located = readingOf(pulls, approved, () => behind);
      if (located._tag !== "Ready") return located;
      const checks = yield* requiredChecksOf(repo, located.pr.number);
      return { _tag: "Open", pr: located.pr, checks } as const;
    }).pipe(
      Effect.provideService(Github, github),
      Effect.catch((error) =>
        Effect.succeed({ _tag: "Unreadable", detail: error.message } as const),
      ),
      Effect.tap((reading: PullRequestReading) =>
        reading._tag === "Unreadable"
          ? Effect.logWarning(
              `the pull request of ${task.id} (${project.name}) is unreadable: ${reading.detail}`,
            )
          : Effect.void,
      ),
    );

  return { observe, readPullRequest };
});

/** The world reader and the pull-request reader its observation makes. */
export type World = Effect.Success<typeof makeWorld>;
/** What one reading of the world said. */
export type Observation = Effect.Success<ReturnType<World["observe"]>>;

/** The token in the environment variable `name`, for an approving review; none when it is unset or empty. */
export const reviewToken = (name: string | undefined): string | undefined =>
  name === undefined ? undefined : process.env[name] || undefined;
