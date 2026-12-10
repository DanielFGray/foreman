import { describe, expect, test } from "bun:test";
import { Effect, Exit, Scope, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import type { Op } from "../../src/contract.ts";
import { NO_FOCUS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { OpenTerminalPanel } from "./index.ts";
import { programsOf, type openTerminal } from "./terminals.ts";

const settle = Effect.sleep("30 millis");

const reading = {
  boxes: [
    { project: "alpha", directory: "/work/alpha" },
    { project: "beta", directory: "/work/beta" },
  ],
} as unknown as FactoryView;

/** Mount the panel; returns what it patched and the Commands it issued. */
const mounted = async (open: typeof openTerminal, kinds: ReadonlyArray<string>) => {
  const commands: Array<unknown> = [];
  const patches: Array<Op> = [];
  const wire = makeWireHost((ops) => patches.push(...ops));
  const scope = Scope.makeUnsafe();
  await Effect.runPromise(
    viewOf(
      "open-terminal",
      "hud.left",
      OpenTerminalPanel({ factory: Stream.make(reading), programs: programsOf(kinds), open }),
    )
      .mount(wire, {
        command: (command) => Effect.sync(() => void commands.push(command)),
        focus: NO_FOCUS,
      })
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  await Effect.runPromise(settle);
  const [projects, programs] = patches.flatMap((op) =>
    op._tag === "Create" && op.tag === "list" ? [op.id] : [],
  ) as [number, number];
  return {
    commands,
    patches,
    wire,
    projects,
    programs,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

describe("open-terminal panel", () => {
  test("choosing a project pans to it; choosing a program opens it there and attaches the card", async () => {
    const opened: Array<unknown> = [];
    const panel = await mounted(
      async (request) => {
        opened.push({ ...request });
        return "t77";
      },
      ["claude"],
    );

    const items = (id: number) =>
      panel.patches.findLast((op) => op._tag === "Prop" && op.id === id && op.name === "items");
    expect(items(panel.projects)).toMatchObject({ value: ["alpha", "beta"] });
    expect(items(panel.programs)).toMatchObject({ value: ["shell", "claude"] });

    // A program before a project opens nothing.
    panel.wire.event(panel.programs, "select", { index: 1 });
    await Effect.runPromise(settle);
    expect(opened).toEqual([]);

    panel.wire.event(panel.projects, "select", { index: 1 });
    panel.wire.event(panel.programs, "select", { index: 1 });
    await Effect.runPromise(settle);
    expect(opened).toEqual([
      {
        project: "beta",
        directory: "/work/beta",
        program: { name: "claude", argv: ["claude"] },
      },
    ]);
    expect(panel.commands).toEqual([
      { _tag: "PanTo", project: "beta" },
      { _tag: "Attach", address: "t77" },
    ]);
    await panel.close();
  });

  test("a failed open is said in the panel and attaches nothing", async () => {
    const panel = await mounted(() => Promise.reject(new Error("hc is gone")), []);
    panel.wire.event(panel.projects, "select", { index: 0 });
    panel.wire.event(panel.programs, "select", { index: 0 });
    await Effect.runPromise(settle);
    expect(panel.commands).toEqual([{ _tag: "PanTo", project: "alpha" }]);
    const texts = panel.patches.flatMap((op) =>
      op._tag === "Text" || op._tag === "SetText" ? [op.text] : [],
    );
    expect(texts.some((t) => t.includes("could not open") && t.includes("hc is gone"))).toBe(true);
    await panel.close();
  });
});
