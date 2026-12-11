import { describe, expect, test } from "bun:test";
import type { Ladder, Rung } from "./ladder.ts";
import type { AgentNode } from "./pipeline.ts";
import type { Provider } from "./dispatcher/model.ts";
import type { ProjectPipeline } from "./pipeline-file.ts";
import type { Reviewer } from "./reviewers.ts";
import { starvedBlocks } from "./starved.ts";

const rung = (name: string, model: string | undefined, over: Partial<Rung> = {}): Rung => ({
  name,
  harness: "test",
  level: 0,
  model,
  provider: undefined,
  enabled: true,
  author: true,
  unmetered: false,
  ...over,
});
const reviewer = (name: string, model: string): Reviewer => ({
  name,
  harness: "test",
  model,
  provider: undefined,
  unmetered: false,
});

const LADDER: Ladder = [rung("a1", "acct-a/one"), rung("b1", "acct-b/one")];
const REVIEWERS = [reviewer("ra", "acct-a/r"), reviewer("rb", "acct-b/r")];
const SEATS = { ladder: LADDER, reviewers: REVIEWERS };

const account = (provider: string, usedPercent: number, unreadable?: string): Provider => ({
  provider,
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
  test("lists a ladder block when every author rung is on a spent account", () => {
    expect(
      starved(
        [block("author", "author", "ladder")],
        [account("acct-a", 100), account("acct-b", 100)],
      ),
    ).toEqual([{ project: "app", node: "author", accounts: ["acct-a", "acct-b"] }]);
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
    ).toEqual([{ project: "app", node: "author", accounts: ["acct-a"] }]);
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
      { project: "app", node: "author", accounts: ["acct-a"] },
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
