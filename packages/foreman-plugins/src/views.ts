/**
 * A plugin's view: an `effect/ui` component of the foreman vocabulary and the
 * slot where the canvas puts it. The plugin host mounts it once per canvas
 * connection, on that connection's WireHost, so each client has its own Model.
 */
import { Effect, Layer, Match, Option, Schema, Stream } from "effect";
import * as Scope from "effect/Scope";
import * as Command from "effect/ui/Command";
import type * as Component from "effect/ui/Component";
import * as Renderer from "effect/ui/Renderer";
import { Selectable as SelectableSchema } from "./contract.ts";
import type {
  CanvasAction,
  CanvasCommand,
  Floor as FloorCall,
  Rect,
  Selectable,
  Slot as SlotSchema,
} from "./contract.ts";
import type { Elements } from "./vocabulary.ts";
import type { WireHost } from "./wire-host.ts";

/** Where a view's container goes. */
export type Slot = typeof SlotSchema.Type;

/** What the client's floor shows: the payload of the `Floor` call. */
export type FloorView = typeof FloorCall.payloadSchema.Type;

/** Where the client's camera looks: the world rectangle on screen, and the zoom. */
export interface CameraView {
  readonly view: Rect;
  readonly zoom: number;
}

/** The size of the room a panel's content has where it stands, in the content's own unit. */
export interface RoomView {
  readonly w: number;
  readonly h: number;
}

/** What a mounted view may do to the client that draws it. */
export interface CanvasSink {
  readonly command: (command: CanvasCommand) => Effect.Effect<void>;
  /**
   * The project the client's camera has settled on: the current one first,
   * then each change. None while it rests on no project, or the client has not
   * said. It is per client, like the view.
   */
  readonly focus: Stream.Stream<Option.Option<string>>;
  /**
   * What the client has selected: the current selection first, then each
   * change. None while nothing is selected, or the client has not said. It is
   * per client, like the view; `Select` changes it.
   */
  readonly selection: Stream.Stream<Option.Option<Selectable>>;
  /**
   * The projects' boxes and the cards on the client's floor: the current
   * layout first, then each change. Empty until the client says.
   */
  readonly floor: Stream.Stream<FloorView>;
  /** Where the client's camera looks: the current view first, then each change. None until the client says. */
  readonly camera: Stream.Stream<Option.Option<CameraView>>;
  /**
   * The room this view's content has in its place: the current size first,
   * then each change. None until the client says. It is the view's own, not
   * the client's: it says how much room there is, never where the view stands.
   */
  readonly room: Stream.Stream<Option.Option<RoomView>>;
  /** The client's keymap: the current table first, then each change. Empty until the client says. */
  readonly actions: Stream.Stream<ReadonlyArray<CanvasAction>>;
}

/**
 * The PanTo Command: fly the client's camera to a project. A view's `update`
 * issues it; the host answers it with a `Command` frame to the client that
 * drew the view.
 */
export class PanTo extends Command.Service<PanTo>()("foreman/PanTo", {
  args: { project: Schema.String },
}) {}

/** Fly to a task on the floor and select it. */
export class PanToTask extends Command.Service<PanToTask>()("foreman/PanToTask", {
  args: { project: Schema.String, id: Schema.String },
}) {}

/**
 * The FocusTerminal Command: fly the client's camera to a terminal's card, by
 * its hc address, and give that card the keyboard.
 */
export class FocusTerminal extends Command.Service<FocusTerminal>()("foreman/FocusTerminal", {
  args: { address: Schema.String },
}) {}

/**
 * The Attach Command: show a terminal the client's floor has no card for yet.
 * The client flies to the card when the terminal appears.
 */
export class Attach extends Command.Service<Attach>()("foreman/Attach", {
  args: { address: Schema.String },
}) {}

/**
 * The PanToPoint Command: move the client's camera so a point of the world is
 * at the middle of its screen. The zoom stays.
 */
export class PanToPoint extends Command.Service<PanToPoint>()("foreman/PanToPoint", {
  args: { x: Schema.Finite, y: Schema.Finite },
}) {}

/**
 * The Select Command: make a card, a task or a project the client's
 * selection, or clear it with null. The client reports the result back as its
 * selection (`CanvasSink.selection`).
 */
export class Select extends Command.Service<Select>()("foreman/Select", {
  args: { selection: Schema.NullOr(SelectableSchema) },
}) {}

/**
 * The RunAction Command: run a keymap action of the client, by its name, on
 * the selection the operator saw when they asked. A command card's button and
 * a palette row issue it.
 */
export class RunAction extends Command.Service<RunAction>()("foreman/RunAction", {
  args: { name: Schema.String, selection: Schema.NullOr(SelectableSchema) },
}) {}

/**
 * The Command that asks the client for `command`: how a view's `update` runs
 * a CanvasCommand that a plugin's own code answered (a palette command, an
 * offer), with `$.run(issue(command))`.
 */
export const issue = (command: CanvasCommand) =>
  Match.value(command).pipe(
    Match.tagsExhaustive({
      PanTo: ({ project }) => PanTo.make({ project }),
      FocusTerminal: ({ address }) => FocusTerminal.make({ address }),
      Attach: ({ address }) => Attach.make({ address }),
      PanToTask: ({ id, project }) => PanToTask.make({ id, project }),
      PanToPoint: ({ x, y }) => PanToPoint.make({ x, y }),
      Select: ({ selection }) => Select.make({ selection }),
      RunAction: ({ name, selection }) => RunAction.make({ name, selection }),
    }),
  );

/** The Commands a view may issue. */
export type ViewCommands =
  | PanTo
  | PanToTask
  | FocusTerminal
  | Attach
  | PanToPoint
  | Select
  | RunAction;

export interface ViewSpec {
  readonly name: string;
  readonly slot: Slot;
  /** What the canvas's title bar shows, also while the view draws nothing. */
  readonly title: string;
  /**
   * What the title bar's close button does: it sets the plugin's own open
   * state, so the view then draws nothing. A view with none has no close
   * button.
   */
  readonly close?: Effect.Effect<void>;
  /** Mount the view on `wire`; it unmounts when the calling scope closes. */
  readonly mount: (wire: WireHost, canvas: CanvasSink) => Effect.Effect<void, never, Scope.Scope>;
}

/** A canvas that says nothing of its camera or floor. */
export const NO_CANVAS = {
  focus: Stream.make(Option.none<string>()),
  selection: Stream.make(Option.none<Selectable>()),
  floor: Stream.succeed<FloorView>({ projects: [], cards: [] }),
  camera: Stream.make(Option.none<CameraView>()),
  room: Stream.make(Option.none<RoomView>()),
  actions: Stream.succeed<ReadonlyArray<CanvasAction>>([]),
} satisfies Omit<CanvasSink, "command">;

type ViewComponent = Component.Members<string, {}, any, any, any, ViewCommands, Elements, any>;

/**
 * A view that shows `component`, with no props, in `slot`, titled `title`.
 * `close` is what its title bar's close button does, when it has one.
 */
export const viewOf = (
  name: string,
  slot: Slot,
  title: string,
  component: ViewComponent,
  close?: Effect.Effect<void>,
): ViewSpec => viewFor(name, slot, title, () => component, close);

/**
 * A view whose component is made for the client that shows it, from that
 * client's `CanvasSink`: for a view that follows the client's focus.
 */
export const viewFor = (
  name: string,
  slot: Slot,
  title: string,
  make: (canvas: CanvasSink) => ViewComponent,
  close?: Effect.Effect<void>,
): ViewSpec => ({
  name,
  slot,
  title,
  ...(close === undefined ? {} : { close }),
  mount: (wire, canvas) =>
    Renderer.mount(make(canvas), {}, wire.root).pipe(
      Effect.asVoid,
      Effect.provide(
        Layer.mergeAll(
          wire.layer,
          PanToTask.toLayer(({ project, id }) =>
            canvas.command({ _tag: "PanToTask", project, id }),
          ),
          PanTo.toLayer(({ project }) => canvas.command({ _tag: "PanTo", project })),
          FocusTerminal.toLayer(({ address }) =>
            canvas.command({ _tag: "FocusTerminal", address }),
          ),
          Attach.toLayer(({ address }) => canvas.command({ _tag: "Attach", address })),
          PanToPoint.toLayer(({ x, y }) => canvas.command({ _tag: "PanToPoint", x, y })),
          Select.toLayer(({ selection }) => canvas.command({ _tag: "Select", selection })),
          RunAction.toLayer(({ name, selection }) =>
            canvas.command({ _tag: "RunAction", name, selection }),
          ),
        ),
      ),
    ),
});
