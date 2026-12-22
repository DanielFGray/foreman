import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Option, Scope, Stream, SubscriptionRef } from "effect";
import type { FactoryView } from "foreman/factory-view";
import type { CanvasCommand, Op } from "../../src/contract.ts";
import { viewFor } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { makePluginHost } from "../../src/plugin-host.ts";
import { boxOf, connectFactory, reading, token } from "./fixtures.ts";
import dashboard, { ProjectCardView, slotOf } from "./index.ts";
import { HANG_GUARD, until } from "foreman/test-wait";

/** One project's card, mounted on a wire host, and the commands it sent. */
const mounted = (project: string, view: FactoryView) =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const commands: Array<CanvasCommand> = [];
    const wire = makeWireHost((patch) => ops.push(...patch));
    const scope = Scope.makeUnsafe();
    yield* viewFor(`dashboard/${project}`, slotOf(project), "Project card", () =>
      ProjectCardView(project, Stream.make(view)),
    )
      .mount(wire, {
        command: (command) => Effect.sync(() => void commands.push(command)),
        focus: Stream.make(Option.none<string>()),
        selection: Stream.make(Option.none<never>()),
        floor: Stream.empty,
        camera: Stream.empty,
        room: Stream.empty,
        actions: Stream.empty,
      })
      .pipe(Effect.provideService(Scope.Scope, scope));
    const texts = () =>
      ops.flatMap((op) => (op._tag === "Text" || op._tag === "SetText" ? op.text.split("\n") : []));
    /** The button whose text names `label`, or undefined. */
    const buttonId = (label: string) => {
      const tags = new Map<number, string>();
      const text = new Map<number, string>();
      const parent = new Map<number, number>();
      for (const op of ops) {
        if (op._tag === "Create") tags.set(op.id, op.tag);
        if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
        if (op._tag === "Insert") parent.set(op.id, op.parent);
        if (op._tag === "Remove") text.delete(op.id);
      }
      for (const [id, shown] of text) {
        if (!shown.includes(label)) continue;
        // The text may sit inside another element (a text inside a button), so
        // the button is the nearest ancestor that is one.
        let owner = parent.get(id);
        while (owner !== undefined && tags.get(owner) !== "button") owner = parent.get(owner);
        if (owner !== undefined) return owner;
      }
      return undefined;
    };
    /** The colour role of the count before the step named `label`. */
    const roleOf = (label: string) => {
      const text = new Map<number, string>();
      const parent = new Map<number, number>();
      const roles = new Map<number, string>();
      for (const op of ops) {
        if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
        if (op._tag === "Insert") parent.set(op.id, op.parent);
        if (op._tag === "Prop" && op.name === "role") roles.set(op.id, op.value as string);
      }
      // The element whose text is the step's name, and the one before it in the
      // same row: the count.
      let name: number | undefined;
      for (const [id, shown] of text) {
        if (shown === label) name = parent.get(id);
      }
      if (name === undefined) return undefined;
      const row = parent.get(name);
      if (row === undefined) return undefined;
      const before = [...parent.keys()].filter((id) => parent.get(id) === row && id < name);
      const count = before[before.length - 1];
      if (count === undefined) return undefined;
      return roles.get(count);
    };
    const close = () => Scope.close(scope, Exit.void);
    return { wire, texts, buttonId, roleOf, until, commands, close };
  });

describe("a project's card", () => {
  it.live("it shows the project's tasks and steps", () =>
    Effect.gen(function* () {
      const card = yield* mounted(
        "alpha",
        reading([
          boxOf("alpha", [
            token({ key: "a", lane: "queue" }),
            token({ key: "b", lane: "authoring" }),
          ]),
        ]),
      );
      yield* card.until(() => card.texts().some((line) => line.includes("alpha")));
      expect(card.texts().join("\n")).toContain("2 tasks");
      yield* card.close();
    }),
  );

  it.live("it shows only its own project", () =>
    Effect.gen(function* () {
      const card = yield* mounted(
        "alpha",
        reading([
          boxOf("alpha", [token({ key: "a", lane: "queue" })]),
          boxOf("bravo", [token({ key: "b", project: "bravo" })]),
        ]),
      );
      yield* card.until(() => card.texts().some((line) => line.includes("alpha")));
      expect(card.texts().join("\n")).toContain("alpha");
      expect(card.texts().join("\n")).not.toContain("bravo");
      yield* card.close();
    }),
  );

  it.live("a card says what needs the operator", () =>
    Effect.gen(function* () {
      const card = yield* mounted(
        "alpha",
        reading([boxOf("alpha", [token({ key: "a", lane: "needs-you", state: "waiting" })])]),
      );
      yield* card.until(() => card.texts().some((line) => line.includes("alpha")));
      expect(card.texts().join("\n")).toContain("1 need you");
      yield* card.close();
    }),
  );

  it.live("a step's count wears the colour of its tasks' state", () =>
    Effect.gen(function* () {
      const card = yield* mounted(
        "alpha",
        reading([
          boxOf("alpha", [
            token({ key: "a", lane: "queue", state: "waiting" }),
            token({ key: "b", lane: "authoring", state: "running", node: "author" }),
          ]),
        ]),
      );
      yield* card.until(() => card.texts().some((line) => line.includes("alpha")));
      // The waiting task's step wears the waiting colour, the running task's
      // step the running colour.
      expect(card.roleOf("queued")).toBe("token_waiting");
      expect(card.roleOf("author")).toBe("token_running");
      yield* card.close();
    }),
  );

  it.live("a click on the project flies the camera to it", () =>
    Effect.gen(function* () {
      const card = yield* mounted("alpha", reading([boxOf("alpha", [])]));
      yield* card.until(() => card.buttonId("alpha") !== undefined);
      const button = card.buttonId("alpha") ?? -1;
      card.wire.event(button, "click", {});
      yield* card.until(() => card.commands.length === 1);
      expect(card.commands).toEqual([{ _tag: "PanTo", project: "alpha" }]);
      yield* card.close();
    }),
  );

  test("the card stands in the world's slot of its project", () => {
    expect(slotOf("alpha")).toBe("world.project:alpha");
  });
});

it.live("a factory disconnect releases project cards before the next connection", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const host = yield* makePluginHost;
      yield* host.load(dashboard);
      for (let connection = 0; connection < 2; connection++) {
        const provider = yield* connectFactory(host);
        expect((yield* SubscriptionRef.get(host.views)).map((v) => v.slot)).toEqual([
          slotOf("demo"),
        ]);
        yield* host.unload(provider);
        expect(yield* SubscriptionRef.get(host.views)).toHaveLength(0);
      }
    }).pipe(Effect.scoped, Effect.timeout(HANG_GUARD));
  }),
);
