import { expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { openEntries, openOffers } from "./index.ts";
import { programsOf, type openTerminal } from "./terminals.ts";

const beta = { project: "beta", directory: "/work/beta" };

it.effect("a project offers each program, and running one answers the terminal to open", () =>
  Effect.gen(function* () {
    const opened: Array<unknown> = [];
    const open: typeof openTerminal = async (request) => {
      opened.push({ ...request });
      return "t77";
    };
    const offers = openOffers(beta, programsOf(["claude"]), open);
    expect(offers.map((offer) => offer.label)).toEqual(["open shell", "open claude"]);
    expect(yield* offers[1]!.run("")).toEqual({
      note: "opened claude in beta",
      terminal: Option.some("t77"),
    });
    // The palette lists the same for every project, and opens the same way.
    const entries = openEntries([beta], programsOf([]), open);
    expect(yield* entries[0]!.run).toEqual(Option.some("t77"));
    expect(opened).toEqual([
      { directory: "/work/beta", program: { name: "claude", argv: ["claude"] } },
      { directory: "/work/beta", program: { name: "shell", argv: [] } },
    ]);
  }),
);

it.effect("a terminal that does not start fails the offer with the reason", () =>
  Effect.gen(function* () {
    const offers = openOffers(beta, programsOf([]), () => Promise.reject(new Error("hc is gone")));
    expect(yield* Effect.flip(offers[0]!.run(""))).toBe("could not open shell: hc is gone");
  }),
);
