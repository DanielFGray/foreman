import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { isFor } from "../command-card/offers.ts";
import { openOffers } from "./index.ts";
import { programsOf, type openTerminal } from "./terminals.ts";

const projects = [
  { project: "alpha", directory: "/work/alpha" },
  { project: "beta", directory: "/work/beta" },
];

describe("open-terminal offers", () => {
  it.live(
    "a selected project offers each program; running one opens it there and attaches its card",
    () =>
      Effect.gen(function* () {
        const opened: Array<unknown> = [];
        const open: typeof openTerminal = async (request) => {
          opened.push({ ...request });
          return "t77";
        };
        const offers = openOffers(projects, programsOf(["claude"]), open);
        const forBeta = offers.filter((offer) =>
          isFor(offer.target, { _tag: "Project", name: "beta" }),
        );
        expect(forBeta.map((offer) => offer.label)).toEqual(["open shell", "open claude"]);

        const done = yield* forBeta[1]!.run("");
        expect(opened).toEqual([
          {
            project: "beta",
            directory: "/work/beta",
            program: { name: "claude", argv: ["claude"] },
          },
        ]);
        expect(done).toEqual({
          note: "opened claude in beta",
          then: { _tag: "Attach", address: "t77" },
        });
      }),
  );

  it.live("a failed open fails with the reason, and attaches nothing", () =>
    Effect.gen(function* () {
      const offers = openOffers(projects, programsOf([]), () =>
        Promise.reject(new Error("hc is gone")),
      );
      const failed = yield* Effect.flip(offers[0]!.run(""));
      expect(failed).toBe("could not open shell: hc is gone");
    }),
  );
});
