import { describe, expect, test } from "@effect/vitest";
import { spendsAccount, spendsName } from "./account.ts";
import type { Ladder, Rung } from "./ladder.ts";
import type { AgentNode } from "./pipeline.ts";
import type { Provider } from "./dispatcher/model.ts";
import type { ProjectPipeline } from "./pipeline-file.ts";
import type { Reviewer } from "./reviewers.ts";
import { starvedBlocks } from "./starved.ts";

/** A key of `provider`, an account foreman has no name for, keyed "<provider> key". */
const keyed = (provider: string) => spendsAccount({ vendor: "other", provider, login: "key" });

/** The account a model's prefix names, as the opencode connection for it would. */
const keyedBy = (model: string | undefined) => keyed(model?.split("/")[0] ?? "none");

const rung = (name: string, model: string | undefined, over: Partial<Rung> = {}): Rung => ({
  name,
  harness: "test",
  level: 0,
  model,
  spends: keyedBy(model),
  enabled: true,
  author: true,
  unmetered: false,
  ...over,
});
const reviewer = (name: string, model: string): Reviewer => ({
  name,
  harness: "test",
  model,
  spends: keyedBy(model),
  unmetered: false,
});

const LADDER: Ladder = [rung("a1", "acct-a/one"), rung("b1", "acct-b/one")];
const REVIEWERS = [reviewer("ra", "acct-a/r"), reviewer("rb", "acct-b/r")];
const SEATS = { ladder: LADDER, reviewers: REVIEWERS };

const account = (provider: string, usedPercent: number, unreadable?: string): Provider => ({
  account: spendsName(keyed(provider)),
  spends: keyed(provider),
  plan: undefined,
  allowances: unreadable === undefined ? [{ window: "5h", usedPercent, resetsAt: undefined }] : [],
  rungs: LADDER.filter((r) => r.model?.startsWith(provider)).map((r) => r.name),
  reviewers: REVIEWERS.filter((r) => r.model.startsWith(provider)).map((r) => r.name),
  unreadable,
  onBreak: undefined,
});

const block = (id: string, role: "author" | "review", model: string): AgentNode => ({
  kind: "agent",
  id,
  role,
  model,
  exits: [],
});

const starved = (
  nodes: ReadonlyArray<AgentNode>,
  providers: ReadonlyArray<Provider>,
  seats = SEATS,
) =>
  starvedBlocks(
    new Map<string, ProjectPipeline>([["app", { _tag: "Runs", pipeline: { nodes }, drawn: true }]]),
    seats,
    providers,
  );

describe("starvedBlocks", () => {
  test("gives the earliest reset of the spent accounts as when the block can run again", () => {
    const resetting = (provider: string, usedPercent: number, resetsAt: Date): Provider => ({
      ...account(provider, usedPercent),
      allowances: [{ window: "5h", usedPercent, resetsAt }],
    });
    expect(
      starved(
        [block("author", "author", "ladder")],
        [
          resetting("acct-a", 100, new Date("2026-12-19T03:00:00Z")),
          resetting("acct-b", 100, new Date("2026-12-19T01:30:00Z")),
        ],
      ),
    ).toEqual([
      {
        project: "app",
        node: "author",
        role: "author",
        accounts: ["acct-a key", "acct-b key"],
        freeAt: new Date("2026-12-19T01:30:00Z"),
      },
    ]);
  });

  test("an account on break stops its seats until the break ends", () => {
    const until = new Date("2026-12-19T04:00:00Z");
    const paused = (provider: string): Provider => ({
      ...account(provider, 10),
      onBreak: { until, windows: [] },
    });
    expect(
      starved([block("author", "author", "ladder")], [paused("acct-a"), paused("acct-b")]),
    ).toEqual([
      {
        project: "app",
        node: "author",
        role: "author",
        accounts: ["acct-a key", "acct-b key"],
        freeAt: until,
      },
    ]);
    expect(
      starved([block("author", "author", "ladder")], [paused("acct-a"), account("acct-b", 10)]),
    ).toEqual([]);
  });

  test("lists a ladder block when every author rung is on a spent account", () => {
    expect(
      starved(
        [block("author", "author", "ladder")],
        [account("acct-a", 100), account("acct-b", 100)],
      ),
    ).toEqual([
      {
        project: "app",
        node: "author",
        role: "author",
        accounts: ["acct-a key", "acct-b key"],
        freeAt: null,
      },
    ]);
  });

  test("leaves a block alone while one seat can pay", () => {
    expect(
      starved(
        [block("author", "author", "ladder"), block("review", "review", "reviewers")],
        [account("acct-a", 100), account("acct-b", 10)],
      ),
    ).toEqual([]);
  });

  test("a named rung or reviewer is starved by its own account alone", () => {
    expect(
      starved(
        [block("author", "author", "a1"), block("review", "review", "rb")],
        [account("acct-a", 100), account("acct-b", 10)],
      ),
    ).toEqual([
      { project: "app", node: "author", role: "author", accounts: ["acct-a key"], freeAt: null },
    ]);
  });

  test("an unreadable account is never spent", () => {
    expect(
      starved([block("author", "author", "a1")], [account("acct-a", 0, "no usage source")]),
    ).toEqual([]);
  });

  test("an unmetered seat can always pay", () => {
    const seats = { ...SEATS, ladder: [rung("a1", "acct-a/one", { unmetered: true })] };
    const providers = [{ ...account("acct-a", 100), rungs: [] }];
    expect(starved([block("author", "author", "ladder")], providers, seats)).toEqual([]);
  });

  test("a retired rung is not a seat of the ladder rule", () => {
    const seats = {
      ...SEATS,
      ladder: [rung("a1", "acct-a/one"), rung("b1", "acct-b/one", { enabled: false })],
    };
    const providers = [account("acct-a", 100), account("acct-b", 0)];
    expect(starved([block("author", "author", "ladder")], providers, seats)).toEqual([
      { project: "app", node: "author", role: "author", accounts: ["acct-a key"], freeAt: null },
    ]);
  });

  test("a block with no seat at all is not an out-of-quota block", () => {
    expect(starved([block("author", "author", "missing")], [account("acct-a", 100)])).toEqual([]);
  });

  test("a stopped project lists nothing", () => {
    expect(
      starvedBlocks(
        new Map<string, ProjectPipeline>([["app", { _tag: "Stopped", problems: ["bad"] }]]),
        SEATS,
        [account("acct-a", 100)],
      ),
    ).toEqual([]);
  });
});
