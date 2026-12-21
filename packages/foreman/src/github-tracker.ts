import { Clock, Effect, Exit, Option, Ref, Schedule, Schema as S } from "effect";
import { Item, type ListFilterInput, type Status } from "tasks";
import { Github, GithubError } from "./github.ts";
import type { Policy } from "./policy.ts";
import { projectSet } from "./projects.ts";
import {
  type Adapter,
  defineAdapter,
  keepOpenOrClosedSince,
  type TaskEdit,
  type TrackedDependency,
} from "./tracker.ts";
import { TrackerError } from "./errors.ts";
import { allTrackerPages } from "./tracker-pages.ts";

/**
 * GitHub issues as foreman's tasks, over `gh` (docs/issue-trackers.md,
 * sections 1 and 5).
 *
 * An issue's id is `<project>#<number>`. Status is the issue's state plus one
 * `status:*` label; priority is a `priority:*` label.
 *
 * Reads come from one snapshot per project: one GraphQL query for the open
 * issues, plus each closed issue a `lookup` found, by number. `refresh` reads
 * it anew, and the dispatcher calls it once at the start of each reading, so a
 * tick pays one query per project per reading. A write drops the snapshot of
 * its project, so the next read sees the write. A failed read is kept until
 * the next refresh too, so two reads in one reading cannot disagree about
 * whether the project answered.
 *
 * The snapshot carries each issue's latest comments, so `recentLogs` costs no
 * call per issue; `logs` reads the whole log with a call of its own.
 *
 * Below a tenth of the GraphQL allowance left, `refresh` reads only on every
 * fifth call until the allowance resets, and keeps the last snapshot between.
 */
export const githubTracker = (
  repoOf: (project: string) => Effect.Effect<string, TrackerError>,
): Effect.Effect<Adapter, never, Github> =>
  Effect.gen(function* () {
    const github = yield* Github;
    const snapshots = yield* Ref.make(new Map<string, Read>());
    // Closed issues a `lookup` found. Each snapshot asks for them by number,
    // because the open-issue list leaves out an issue closed on GitHub while
    // foreman still holds a run on it.
    const closed = yield* Ref.make(new Map<string, ReadonlySet<number>>());
    const viewer = yield* Ref.make<string | undefined>(undefined);
    const ensured = yield* Ref.make(new Set<string>());

    const fail = (command: string) => (error: GithubError | TrackerError) =>
      new TrackerError({ command, detail: error.detail });

    const fetch = (project: string): Effect.Effect<Snapshot, TrackerError> =>
      Effect.gen(function* () {
        const repo = yield* repoOf(project);
        const [owner = "", name = ""] = repo.split("/");
        const extra = [...((yield* Ref.get(closed)).get(project) ?? [])];
        const issues: Array<IssueNode> = [];
        let after: string | undefined;
        let rate: RateLimit | undefined;
        do {
          const data = yield* github.graphql(snapshotQuery(after === undefined ? extra : []), {
            owner,
            name,
            ...(after === undefined ? {} : { after }),
          });
          const page = yield* decode(SnapshotData, `read ${project}`)(data);
          if (page.repository === null) {
            return yield* new TrackerError({
              command: `read ${project}`,
              detail: `no repository ${repo}`,
            });
          }
          // `issues` is the open list; every other key is a closed issue asked for by number.
          const { issues: list, ...aliases } = page.repository;
          const open = yield* decode(IssuePage, `read ${project}`)(list);
          const asked = yield* decode(
            S.Array(S.NullOr(IssueNode)),
            `read ${project}`,
          )(Object.values(aliases));
          issues.push(...open.nodes, ...asked.filter((node) => node !== null));
          after = open.pageInfo.hasNextPage ? (open.pageInfo.endCursor ?? undefined) : undefined;
          rate = page.rateLimit;
        } while (after !== undefined);
        return {
          repo,
          issues: new Map(issues.map((issue) => [issue.number, issue])),
          rate,
          skipped: 0,
        };
      }).pipe(Effect.mapError(fail(`read ${project}`)));

    /** The project's snapshot: the one this reading holds, else a new read. */
    const snapshot = (project: string) =>
      Effect.gen(function* () {
        const held = (yield* Ref.get(snapshots)).get(project);
        if (held !== undefined) return yield* held;
        return yield* load(project);
      });

    const load = (project: string, skipped = 0) =>
      fetch(project).pipe(
        Effect.map((read) => ({ ...read, skipped })),
        Effect.exit,
        Effect.tap((exit) => Ref.update(snapshots, (all) => new Map(all).set(project, exit))),
        Effect.flatten,
      );

    const forget = (project: string) =>
      Ref.update(snapshots, (all) => {
        const next = new Map(all);
        next.delete(project);
        return next;
      });

    const refresh = (project: string) =>
      Effect.gen(function* () {
        const held = (yield* Ref.get(snapshots)).get(project);
        const now = yield* Clock.currentTimeMillis;
        if (held !== undefined && held._tag === "Success") {
          const { rate, skipped } = held.value;
          if (rate !== undefined && starved(rate, now) && skipped < 4) {
            yield* Ref.update(snapshots, (all) =>
              new Map(all).set(project, Exit.succeed({ ...held.value, skipped: skipped + 1 })),
            );
            return;
          }
        }
        yield* load(project);
      }).pipe(Effect.asVoid);

    const items = (project: string) =>
      snapshot(project).pipe(
        Effect.map(({ repo, issues }) =>
          [...issues.values()].map((issue) => itemOf(project, repo, issue)),
        ),
      );

    /** Every page of an issue query of its own, which leaves the snapshot as it was. */
    const paged = (
      project: string,
      command: string,
      query: string,
      variables: Readonly<Record<string, string>>,
    ) =>
      Effect.gen(function* () {
        const repo = yield* repoOf(project);
        const [owner = "", name = ""] = repo.split("/");
        const found = yield* allTrackerPages(
          (after) =>
            Effect.gen(function* () {
              const data = yield* github.graphql(query, {
                owner,
                name,
                ...variables,
                ...(after === undefined ? {} : { after }),
              });
              const page = yield* decode(SnapshotData, command)(data);
              if (page.repository === null)
                return yield* new TrackerError({
                  command,
                  detail: `no repository ${repo}`,
                });
              const issues = yield* decode(IssuePage, command)(page.repository.issues);
              return {
                nodes: issues.nodes,
                hasNextPage: issues.pageInfo.hasNextPage,
                endCursor: issues.pageInfo.endCursor,
              };
            }),
          () => new TrackerError({ command, detail: "GitHub omitted the cursor for another page" }),
        );
        return found.map((issue) => itemOf(project, repo, issue));
      }).pipe(Effect.mapError(fail(command)));

    const labeled = (project: string, label: string) =>
      paged(project, `list ${label}`, labeledIssuesQuery, { label });

    const openOrClosedSince = (project: string, since: Date) =>
      Effect.gen(function* () {
        const held = yield* items(project);
        const closedSince = yield* paged(project, `read closed of ${project}`, closedSinceQuery, {
          since: since.toISOString(),
        });
        return keepOpenOrClosedSince([...held, ...closedSince], since);
      });

    const issueOf = (task: string) => {
      const parsed = parseId(task);
      return parsed === undefined
        ? Effect.fail(new TrackerError({ command: task, detail: "not a GitHub issue id" }))
        : Effect.succeed(parsed);
    };

    /**
     * The issue as REST reads it now, through the ETag cache: what a status
     * move checks before it writes, and what claim confirmation re-reads.
     */
    const current = (repo: string, number: number) =>
      github
        .get(`repos/${repo}/issues/${number}`)
        .pipe(Effect.flatMap(decode(RestIssue, `issue ${number}`)));

    const me = Effect.gen(function* () {
      const known = yield* Ref.get(viewer);
      if (known !== undefined) return known;
      const user = yield* github
        .get("user")
        .pipe(Effect.flatMap(decode(S.Struct({ login: S.String }), "user")));
      yield* Ref.set(viewer, user.login);
      return user.login;
    });

    /** Makes the label in the repo once per process; `--force` makes it safe to repeat. */
    const ensureLabel = (repo: string, label: string) =>
      Effect.gen(function* () {
        const key = `${repo} ${label}`;
        if ((yield* Ref.get(ensured)).has(key)) return;
        yield* github.run(["label", "create", label, "-R", repo, "--force"]);
        yield* Ref.update(ensured, (all) => new Set(all).add(key));
      });

    /**
     * Runs one write on an issue: resolves the repo, runs `write`, and drops
     * the project's snapshot whether or not the write finished, because a write
     * that failed half way may still have changed the issue.
     */
    const writing =
      (command: string) =>
      <A>(
        task: string,
        write: (repo: string, number: number) => Effect.Effect<A, GithubError | TrackerError>,
      ) =>
        Effect.gen(function* () {
          const { project, number } = yield* issueOf(task);
          const repo = yield* repoOf(project);
          return yield* write(repo, number).pipe(Effect.ensuring(forget(project)));
        }).pipe(Effect.mapError(fail(`${command} ${task}`)));

    const statusLabels = (labels: ReadonlyArray<{ readonly name: string }>) =>
      labels.map((label) => label.name).filter((name) => name.startsWith(STATUS_PREFIX));

    const lookup = (task: string): Effect.Effect<Option.Option<Item>, TrackerError> =>
      Effect.gen(function* () {
        const { project, number } = yield* issueOf(task);
        const read = yield* snapshot(project);
        const held = read.issues.get(number);
        if (held !== undefined) return Option.some(itemOf(project, read.repo, held));
        const [owner = "", name = ""] = read.repo.split("/");
        const data = yield* github.graphql(singleQuery, { owner, name, number });
        const single = yield* decode(SingleData, `show ${task}`)(data);
        const issue = single.repository?.issue;
        if (issue === null || issue === undefined) return Option.none();
        yield* Ref.update(closed, (all) =>
          new Map(all).set(project, new Set([...(all.get(project) ?? []), number])),
        );
        return Option.some(itemOf(project, read.repo, issue));
      }).pipe(Effect.mapError(fail(`show ${task}`)));

    /**
     * Makes `second` wait for `first` with GitHub's `addBlockedBy`, which takes
     * the two issues' node ids, so each is read by number first. An edge the
     * project's snapshot already shows is not written again.
     */
    const blocks = (first: string, second: string) =>
      Effect.gen(function* () {
        const blocker = yield* issueOf(first);
        const blocked = yield* issueOf(second);
        const read = yield* snapshot(blocked.project);
        const blockerRepo = yield* repoOf(blocker.project);
        const existing = read.issues
          .get(blocked.number)
          ?.blockedBy.nodes.some(
            (node) =>
              node.number === blocker.number && node.repository.nameWithOwner === blockerRepo,
          );
        if (existing === true) return;
        const nodeId = (repo: string, number: number) =>
          Effect.gen(function* () {
            const [owner = "", name = ""] = repo.split("/");
            const data = yield* github.graphql(nodeIdQuery, { owner, name, number });
            const found = yield* decode(NodeIdData, `show ${repo}#${number}`)(data);
            const id = found.repository?.issue?.id;
            return id === undefined
              ? yield* new TrackerError({
                  command: `show ${repo}#${number}`,
                  detail: "no such issue",
                })
              : id;
          });
        const blockerId = yield* nodeId(blockerRepo, blocker.number);
        const blockedId = yield* nodeId(read.repo, blocked.number);
        yield* github
          .graphql(addBlockedByMutation, { issue: blockedId, blocker: blockerId })
          .pipe(Effect.ensuring(forget(blocked.project)));
      }).pipe(Effect.mapError(fail(`blocks ${first} ${second}`)));

    const blocked = (task: string) =>
      Effect.gen(function* () {
        const { project, number } = yield* issueOf(task);
        const issue = (yield* snapshot(project)).issues.get(number);
        return issue !== undefined && hasOpenBlocker(issue);
      }).pipe(Effect.mapError(fail(`blocked ${task}`)));

    const claim = (task: string) =>
      writing("claim")(task, (repo, number) =>
        Effect.gen(function* () {
          const login = yield* me;
          const claimed = (issue: RestIssue) =>
            issue.state === "open" &&
            issue.labels.some((label) => label.name === IN_PROGRESS) &&
            issue.assignees.some((assignee) => assignee.login === login);
          const before = yield* current(repo, number);
          if (claimed(before)) return;
          if (before.state === "closed")
            yield* github.run(["issue", "reopen", `${number}`, "-R", repo]);
          yield* ensureLabel(repo, IN_PROGRESS);
          const stale = statusLabels(before.labels).filter((name) => name !== IN_PROGRESS);
          yield* github.run([
            "issue",
            "edit",
            `${number}`,
            "-R",
            repo,
            "--add-label",
            IN_PROGRESS,
            "--add-assignee",
            "@me",
            ...(stale.length === 0 ? [] : ["--remove-label", stale.join(",")]),
          ]);
          yield* confirm(current(repo, number), claimed, `claim ${task}`);
        }),
      );

    const reopen = (task: string) =>
      writing("reopen")(task, (repo, number) =>
        Effect.gen(function* () {
          const login = yield* me;
          const before = yield* current(repo, number);
          const stale = statusLabels(before.labels);
          const mine = before.assignees.some((assignee) => assignee.login === login);
          if (before.state === "closed")
            yield* github.run(["issue", "reopen", `${number}`, "-R", repo]);
          if (stale.length === 0 && !mine) return;
          yield* github.run([
            "issue",
            "edit",
            `${number}`,
            "-R",
            repo,
            ...(stale.length === 0 ? [] : ["--remove-label", stale.join(",")]),
            ...(mine ? ["--remove-assignee", "@me"] : []),
          ]);
        }),
      );

    /**
     * Closes the issue with GitHub's `reason` (`completed` for done, `not
     * planned` for canceled) and drops its status labels.
     */
    const close = (event: string, reason: "completed" | "not planned") => (task: string) =>
      writing(event)(task, (repo, number) =>
        Effect.gen(function* () {
          const before = yield* current(repo, number);
          if (before.state !== "closed") {
            yield* github.run(["issue", "close", `${number}`, "-R", repo, "--reason", reason]);
          }
          const stale = statusLabels(before.labels);
          if (stale.length > 0) {
            yield* github.run([
              "issue",
              "edit",
              `${number}`,
              "-R",
              repo,
              "--remove-label",
              stale.join(","),
            ]);
          }
        }),
      );

    /**
     * Rewrites the title and the body, which holds the description and the
     * definition of done as `splitBody` reads them back.
     */
    const edit = (task: string, change: TaskEdit) =>
      Effect.gen(function* () {
        const found = yield* lookup(task);
        if (Option.isNone(found)) {
          return yield* new TrackerError({ command: `edit ${task}`, detail: "no such issue" });
        }
        if (change.title !== undefined && change.title.trim() === "") {
          return yield* new TrackerError({
            command: `edit ${task}`,
            detail: "title cannot be empty",
          });
        }
        const description = change.description ?? found.value.description;
        const definitionOfDone =
          change.definitionOfDone ?? Option.getOrUndefined(found.value.definitionOfDone);
        const body =
          definitionOfDone === undefined || definitionOfDone.trim() === ""
            ? description
            : `${description}\n\n## Definition of done\n${definitionOfDone}`;
        const bodyChanged =
          change.description !== undefined || change.definitionOfDone !== undefined;
        yield* writing("edit")(task, (repo, number) =>
          github
            .run(
              [
                "issue",
                "edit",
                `${number}`,
                "-R",
                repo,
                ...(change.title === undefined ? [] : ["--title", change.title]),
                ...(bodyChanged ? ["--body-file", "-"] : []),
              ],
              { input: body },
            )
            .pipe(Effect.asVoid),
        );
      });

    const setPriority = (task: string, priority: number) =>
      writing("priority")(task, (repo, number) =>
        Effect.gen(function* () {
          if (![1, 2, 3].includes(priority)) {
            return yield* new TrackerError({
              command: `priority ${task}`,
              detail: `invalid priority ${priority}: must be 1 (high), 2 (medium), or 3 (low)`,
            });
          }
          const label = `${PRIORITY_PREFIX}${priority}`;
          const stale = (yield* current(repo, number)).labels
            .map((each) => each.name)
            .filter((name) => name.startsWith(PRIORITY_PREFIX) && name !== label);
          yield* ensureLabel(repo, label);
          yield* github.run([
            "issue",
            "edit",
            `${number}`,
            "-R",
            repo,
            "--add-label",
            label,
            ...(stale.length === 0 ? [] : ["--remove-label", stale.join(",")]),
          ]);
        }),
      );

    /** Holds an open issue as `proposed` or `draft`: closed and claimed work does not move there. */
    const hold = (status: "proposed" | "draft") => (task: string) =>
      writing(status)(task, (repo, number) =>
        Effect.gen(function* () {
          const before = yield* current(repo, number);
          if (
            before.state === "closed" ||
            before.labels.some((each) => each.name === IN_PROGRESS)
          ) {
            return yield* new TrackerError({
              command: `${status} ${task}`,
              detail: `only open work can be ${status}; ${task} is closed or in progress`,
            });
          }
          const label = `${STATUS_PREFIX}${status}`;
          const stale = statusLabels(before.labels).filter((name) => name !== label);
          if (stale.length === 0 && statusLabels(before.labels).includes(label)) return;
          yield* ensureLabel(repo, label);
          yield* github.run([
            "issue",
            "edit",
            `${number}`,
            "-R",
            repo,
            "--add-label",
            label,
            ...(stale.length === 0 ? [] : ["--remove-label", stale.join(",")]),
          ]);
        }),
      );

    return defineAdapter({
      refresh: (project) => refresh(project).pipe(Effect.mapError(fail(`read ${project}`))),
      lookup,
      edit,
      setPriority,
      propose: hold("proposed"),
      draft: hold("draft"),
      blocks,
      blocked,
      list: (filter) =>
        filter.project === undefined && filter.parent === undefined
          ? Effect.fail(
              new TrackerError({ command: "list", detail: "a GitHub list needs a project" }),
            )
          : items(filter.project ?? parseId(filter.parent ?? "")?.project ?? "").pipe(
              Effect.map((all) => all.filter(matches(filter))),
            ),
      openOrClosedSince: (project, since) =>
        project === undefined
          ? Effect.fail(
              new TrackerError({ command: "list", detail: "a GitHub list needs a project" }),
            )
          : openOrClosedSince(project, since),
      labeled,
      dependencies: (project) =>
        snapshot(project).pipe(
          Effect.map(({ repo, issues }) =>
            [...issues.values()].flatMap((issue) =>
              issue.blockedBy.nodes.map((blocker): TrackedDependency => {
                const item = `${project}#${issue.number}`;
                if (blocker.repository.nameWithOwner === repo)
                  return { item, dependsOn: `${project}#${blocker.number}` };
                // A closed blocker reads as `done`: GitHub's `blockedBy` here carries no
                // state reason, and consumers only ask whether the blocker is finished.
                return {
                  item,
                  dependsOn: `${blocker.repository.nameWithOwner}#${blocker.number}`,
                  outside: {
                    status: blocker.state === "OPEN" ? "open" : "done",
                    project: blocker.repository.nameWithOwner,
                  },
                };
              }),
            ),
          ),
        ),
      ready: (project) =>
        project === undefined
          ? Effect.fail(
              new TrackerError({ command: "ready", detail: "a GitHub read needs a project" }),
            )
          : items(project).pipe(
              Effect.map((all) =>
                all.filter((item) => item.status === "open" && item.type === "task"),
              ),
            ),
      url: (task) =>
        Effect.gen(function* () {
          const { project, number } = yield* issueOf(task);
          const { repo } = yield* snapshot(project);
          return Option.some(`https://github.com/${repo}/issues/${number}`);
        }),
      logs: (task) =>
        Effect.gen(function* () {
          const { project, number } = yield* issueOf(task);
          const repo = yield* repoOf(project);
          const out = yield* github.run([
            "issue",
            "view",
            `${number}`,
            "-R",
            repo,
            "--json",
            "comments",
          ]);
          const { comments } = yield* decode(S.fromJsonString(Comments), `log of ${task}`)(out);
          return comments.map(logOf);
        }).pipe(Effect.mapError(fail(`log of ${task}`))),
      recentLogs: (task) =>
        Effect.gen(function* () {
          const { project, number } = yield* issueOf(task);
          const held = (yield* snapshot(project)).issues.get(number);
          return held === undefined ? [] : held.comments.nodes.map(logOf);
        }).pipe(Effect.mapError(fail(`recent log of ${task}`))),
      add: (task) =>
        Effect.gen(function* () {
          const repo = yield* repoOf(task.project);
          yield* Effect.forEach(task.labels, (label) => ensureLabel(repo, label));
          // A task filed as proposed carries its status as a label, the way
          // an issue's status is its `status:<value>` label: `open` is the
          // issue's own state, so it needs no label.
          const status = task.status ?? "open";
          const statusLabel = status === "open" ? undefined : `status:${status}`;
          if (statusLabel !== undefined) yield* ensureLabel(repo, statusLabel);
          const out = yield* github
            .run(
              [
                "issue",
                "create",
                "-R",
                repo,
                "--title",
                task.title,
                "--body-file",
                "-",
                ...task.labels.flatMap((label) => ["--label", label]),
                ...(statusLabel === undefined ? [] : ["--label", statusLabel]),
              ],
              { input: task.description },
            )
            .pipe(Effect.ensuring(forget(task.project)));
          const number = /\/issues\/(\d+)\s*$/.exec(out.trim())?.[1];
          if (number === undefined) {
            return yield* new TrackerError({
              command: `add ${task.title}`,
              detail: `no issue URL in: ${out}`,
            });
          }
          return `${task.project}#${number}`;
        }).pipe(Effect.mapError(fail(`add ${task.title}`))),
      claim,
      reopen,
      complete: close("complete", "completed"),
      cancel: close("cancel", "not planned"),
      label: (task, label) =>
        writing("label")(task, (repo, number) =>
          ensureLabel(repo, label).pipe(
            Effect.andThen(
              github.run(["issue", "edit", `${number}`, "-R", repo, "--add-label", label]),
            ),
            Effect.asVoid,
          ),
        ),
      unlabel: (task, label) =>
        writing("unlabel")(task, (repo, number) =>
          github
            .run(["issue", "edit", `${number}`, "-R", repo, "--remove-label", label])
            .pipe(Effect.asVoid),
        ),
      relabel: (task, change) =>
        writing("relabel")(task, (repo, number) =>
          Effect.gen(function* () {
            const names = (yield* current(repo, number)).labels.map((label) => label.name);
            const before = names.filter((name) => !reserved(name));
            const after = change(before);
            yield* Effect.forEach(after, (label) => ensureLabel(repo, label));
            yield* github.run(
              ["api", "-X", "PUT", `repos/${repo}/issues/${number}/labels`, "--input", "-"],
              {
                input: JSON.stringify({ labels: [...names.filter(reserved), ...after] }),
              },
            );
            return before;
          }),
        ),
      log: (task, message) =>
        writing("log")(task, (repo, number) =>
          github
            .run(["issue", "comment", `${number}`, "-R", repo, "--body-file", "-"], {
              input: message,
            })
            .pipe(Effect.asVoid),
        ),
    });
  });

/**
 * Re-reads each second until `shows` holds of the read, because GitHub's
 * reads can lag its writes, and a claim the next read does not show would let
 * a second dispatch start a second worker. Gives up after 30 seconds.
 */
export const confirm = <A, E>(
  read: Effect.Effect<A, E>,
  shows: (value: A) => boolean,
  command: string,
) =>
  read.pipe(
    Effect.repeat({ until: shows, schedule: Schedule.spaced("1 second") }),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(new TrackerError({ command, detail: "the claim did not show in 30 seconds" })),
    }),
    Effect.asVoid,
  );

const STATUS_PREFIX = "status:";
const PRIORITY_PREFIX = "priority:";
const IN_PROGRESS = "status:in_progress";

/** Labels that carry status and priority, which `Item.labels` leaves out. */
const reserved = (name: string) =>
  name.startsWith(STATUS_PREFIX) || name.startsWith(PRIORITY_PREFIX);

/** Decodes `input`, naming `command` in the failure. */
const decode =
  <A, I>(schema: S.Codec<A, I>, command: string) =>
  (input: unknown) =>
    S.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError((error) => new TrackerError({ command, detail: String(error) })),
    );

/** `<project>#<number>` split, or `undefined` for any other id. */
export const parseId = (
  id: string,
): { readonly project: string; readonly number: number } | undefined => {
  const match = /^(.+)#(\d+)$/.exec(id);
  return match ? { project: match[1]!, number: Number(match[2]) } : undefined;
};

/** Below this share of the GraphQL allowance, `refresh` reads every fifth call. */
const starved = (rate: RateLimit, now: number) =>
  rate.remaining < rate.limit / 10 && now < new Date(rate.resetAt).getTime();

const matches =
  (filter: ListFilterInput) =>
  (item: Item): boolean =>
    (filter.status === undefined || item.status === filter.status) &&
    (filter.type === undefined || item.type === filter.type) &&
    (filter.parent === undefined || Option.getOrUndefined(item.parent) === filter.parent) &&
    (filter.labels ?? []).every((label) => item.labels.includes(label));

/** The issue as foreman's `Item` (docs/issue-trackers.md, "The issue as an `Item`"). */
export const itemOf = (project: string, repo: string, issue: IssueNode): Item => {
  const labels = issue.labels.nodes.map((label) => label.name);
  const { description, definitionOfDone } = splitBody(issue.body);
  const priority = labels.flatMap((name) => {
    const value = /^priority:([123])$/.exec(name)?.[1];
    return value === undefined ? [] : [Number(value)];
  })[0];
  const updatedAt = new Date(issue.updatedAt);
  const lastComment = issue.comments.nodes.at(-1)?.createdAt;
  return Item.make({
    id: `${project}#${issue.number}`,
    project,
    type: issue.subIssuesSummary.total > 0 || issue.issueType?.name === "Epic" ? "epic" : "task",
    title: issue.title,
    description,
    definitionOfDone: Option.fromNullishOr(definitionOfDone),
    status: statusOf(issue, labels),
    priority: priority ?? 2,
    parent: Option.fromNullishOr(
      issue.parent && issue.parent.repository.nameWithOwner === repo
        ? `${project}#${issue.parent.number}`
        : undefined,
    ),
    labels: labels.filter((name) => !reserved(name)),
    createdAt: new Date(issue.createdAt),
    updatedAt,
    closedAt:
      issue.state === "CLOSED"
        ? Option.map(Option.fromNullishOr(issue.closedAt), (at) => new Date(at))
        : Option.none(),
    lastActivityAt:
      lastComment !== undefined && new Date(lastComment) > updatedAt
        ? new Date(lastComment)
        : updatedAt,
  });
};

/**
 * An open issue's status is its `status:*` label. With no such label, an
 * assignee is a claim a person made, which reads as `in_progress` and is its
 * owner's, because foreman holds no author run on it.
 */
const statusOf = (issue: IssueNode, labels: ReadonlyArray<string>): Status => {
  if (issue.state === "CLOSED") return issue.stateReason === "COMPLETED" ? "done" : "canceled";
  const label = labels.find((name) => name.startsWith(STATUS_PREFIX))?.slice(STATUS_PREFIX.length);
  if (label === "proposed" || label === "draft" || label === "in_progress") return label;
  if (issue.assignees.nodes.length > 0) return "in_progress";
  if (hasOpenBlocker(issue)) return "blocked";
  return "open";
};

/** Whether an open issue blocks `issue`: what holds it out of `ready`. */
const hasOpenBlocker = (issue: IssueNode): boolean =>
  issue.blockedBy.nodes.some((blocker) => blocker.state === "OPEN");

/** The body less its `## Definition of done` section, and that section. */
export const splitBody = (
  body: string,
): { readonly description: string; readonly definitionOfDone: string | undefined } => {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+definition of done\s*$/i.test(line));
  if (start === -1) return { description: body.trim(), definitionOfDone: undefined };
  const after = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  const end = after === -1 ? lines.length : after;
  return {
    description: [...lines.slice(0, start), ...lines.slice(end)].join("\n").trim(),
    definitionOfDone: lines
      .slice(start + 1, end)
      .join("\n")
      .trim(),
  };
};

/** How many of an issue's latest comments a snapshot holds: what `recentLogs` answers. */
const SNAPSHOT_COMMENTS = 10;

const ISSUE_FIELDS = `
  number title body state stateReason createdAt updatedAt closedAt
  labels(first: 50) { nodes { name } }
  assignees(first: 10) { nodes { login } }
  parent { number repository { nameWithOwner } }
  subIssuesSummary { total }
  issueType { name }
  blockedBy(first: 20) { nodes { number state repository { nameWithOwner } } }
  comments(last: ${SNAPSHOT_COMMENTS}) { nodes { author { login } body createdAt } }`;

/** The project's read: open issues by page, and on the first page the closed issues asked for by number. */
const snapshotQuery = (numbers: ReadonlyArray<number>) => `
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, after: $after, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ...issue }
    }
    ${numbers.map((number) => `n${number}: issue(number: ${number}) { ...issue }`).join("\n    ")}
  }
  rateLimit { remaining limit resetAt }
}
fragment issue on Issue { ${ISSUE_FIELDS} }`;

const labeledIssuesQuery = `
query($owner: String!, $name: String!, $label: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, after: $after, states: [OPEN, CLOSED], labels: [$label], orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ...issue }
    }
  }
  rateLimit { remaining limit resetAt }
}
fragment issue on Issue { ${ISSUE_FIELDS} }`;

/**
 * The issues closed since a time, and some closed before it: GitHub's `since`
 * filters on the last update, which a closure sets and a later comment moves.
 */
const closedSinceQuery = `
query($owner: String!, $name: String!, $since: DateTime!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, after: $after, states: CLOSED, filterBy: { since: $since }, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ...issue }
    }
  }
  rateLimit { remaining limit resetAt }
}
fragment issue on Issue { ${ISSUE_FIELDS} }`;

const singleQuery = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { ${ISSUE_FIELDS} } }
}`;

const nodeIdQuery = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { id } }
}`;

/** `AddBlockedByInput`: `issueId` is the issue that waits, `blockingIssueId` the one it waits for. */
const addBlockedByMutation = `
mutation($issue: ID!, $blocker: ID!) {
  addBlockedBy(input: { issueId: $issue, blockingIssueId: $blocker }) { clientMutationId }
}`;

const NodeIdData = S.Struct({
  repository: S.NullOr(S.Struct({ issue: S.NullOr(S.Struct({ id: S.String })) })),
});

const Repo = S.Struct({ nameWithOwner: S.String });

const CommentNode = S.Struct({
  author: S.NullOr(S.Struct({ login: S.String })),
  body: S.String,
  createdAt: S.String,
});

const IssueNode = S.Struct({
  number: S.Finite,
  title: S.String,
  body: S.String,
  state: S.String,
  stateReason: S.NullOr(S.String),
  createdAt: S.String,
  updatedAt: S.String,
  closedAt: S.NullOr(S.String),
  labels: S.Struct({ nodes: S.Array(S.Struct({ name: S.String })) }),
  assignees: S.Struct({ nodes: S.Array(S.Struct({ login: S.String })) }),
  parent: S.NullOr(S.Struct({ number: S.Finite, repository: Repo })),
  subIssuesSummary: S.Struct({ total: S.Finite }),
  issueType: S.NullOr(S.Struct({ name: S.String })),
  blockedBy: S.Struct({
    nodes: S.Array(S.Struct({ number: S.Finite, state: S.String, repository: Repo })),
  }),
  comments: S.Struct({ nodes: S.Array(CommentNode) }),
});
export type IssueNode = typeof IssueNode.Type;

const RateLimit = S.Struct({ remaining: S.Finite, limit: S.Finite, resetAt: S.String });
type RateLimit = typeof RateLimit.Type;

const IssuePage = S.Struct({
  pageInfo: S.Struct({ hasNextPage: S.Boolean, endCursor: S.NullOr(S.String) }),
  nodes: S.Array(IssueNode),
});

const SnapshotData = S.Struct({
  repository: S.NullOr(S.Record(S.String, S.Unknown)),
  rateLimit: S.optional(RateLimit),
});

const SingleData = S.Struct({
  repository: S.NullOr(S.Struct({ issue: S.NullOr(IssueNode) })),
});

const RestIssue = S.Struct({
  state: S.String,
  labels: S.Array(S.Struct({ name: S.String })),
  assignees: S.Array(S.Struct({ login: S.String })),
});
type RestIssue = typeof RestIssue.Type;

const logOf = (comment: typeof CommentNode.Type) => ({
  message: comment.body,
  author: comment.author?.login ?? "ghost",
  createdAt: new Date(comment.createdAt),
});

const Comments = S.Struct({
  comments: S.Array(
    S.Struct({
      author: S.NullOr(S.Struct({ login: S.String })),
      body: S.String,
      createdAt: S.String,
    }),
  ),
});

interface Snapshot {
  readonly repo: string;
  readonly issues: ReadonlyMap<number, IssueNode>;
  readonly rate: RateLimit | undefined;
  /** How many refreshes in a row kept this snapshot because the allowance was low. */
  readonly skipped: number;
}

/** A project's read for this reading: the snapshot, or the failure every read repeats until the next refresh. */
type Read = Exit.Exit<Snapshot, TrackerError>;

/**
 * The GitHub repo, `OWNER/NAME`, of a checkout, read with `gh repo view` in
 * it, so the repo is never stored. Each checkout's repo is read once per
 * process. `repoAt` takes the checkout; `repoOf` takes a project and finds its
 * checkout in the policy's registry, read anew on each call.
 */
export const checkoutRepos = (policy: Effect.Effect<Policy>) =>
  Effect.gen(function* () {
    const github = yield* Github;
    const known = yield* Ref.make(new Map<string, string>());
    const repoAt = (directory: string): Effect.Effect<string, TrackerError> =>
      Effect.gen(function* () {
        const cached = (yield* Ref.get(known)).get(directory);
        if (cached !== undefined) return cached;
        const repo = (yield* github.run(
          ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
          { cwd: directory },
        )).trim();
        yield* Ref.update(known, (all) => new Map(all).set(directory, repo));
        return repo;
      }).pipe(
        Effect.mapError(
          (error) => new TrackerError({ command: `repo at ${directory}`, detail: error.message }),
        ),
      );
    const repoOf = (project: string): Effect.Effect<string, TrackerError> =>
      Effect.gen(function* () {
        const directory = projectSet(yield* policy).find(
          (candidate) => candidate.name === project,
        )?.directory;
        if (directory === undefined) {
          return yield* new TrackerError({
            command: `repo of ${project}`,
            detail: `${project} is not a registered project: foreman project add <checkout>`,
          });
        }
        return yield* repoAt(directory);
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "TrackerError"
            ? error
            : new TrackerError({ command: `repo of ${project}`, detail: error.message }),
        ),
      );
    return { repoAt, repoOf };
  });
