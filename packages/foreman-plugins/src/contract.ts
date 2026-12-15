/**
 * The plugin contract: what the plugin host and a canvas client say to each
 * other over the plugin host's Effect RPC WebSocket
 * (`packages/foreman/docs/design/plugins.md`).
 *
 * The host mounts each plugin view once per client, through a WireHost, and
 * streams what the effect/ui renderer did to it as `Op`s. The client keeps one
 * node tree per view, applies each patch in order, and sends events back by
 * node id. The renderer computes the diff; the client never diffs.
 */
import { Schema as S } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Status } from "foreman/plugin-status-contract";

/**
 * One mounted view. The host mints it, and it changes when the view mounts
 * again (a new plugin generation, or a reconnect), so an event for a view that
 * is gone names an id nothing answers. A client treats it as opaque.
 */
export const ViewId = S.String;

/**
 * A node of one view. Unique within its view; 0 is the view's container,
 * which the client makes when the view opens.
 */
export const NodeId = S.Int;

/** The prefix of a world slot that names a project. */
export const WORLD_PROJECT = "world.project:";

/**
 * Where a view's container goes.
 *
 * A HUD slot is fixed on screen. `hud.left`, `hud.right` and `hud.float` hold
 * panels, which the operator moves: the slot names where a panel starts, and the
 * canvas keeps where it is after that (`docs/design/panels.md`). A world slot is pinned to a place in the
 * world and moves with the camera: `world.project:<name>` stands at that
 * project's place on the floor. The canvas places world views as it places
 * its labels, so text never overlaps: a view that does not fit on screen
 * beside what was placed before it is hidden until it fits.
 *
 * The canvas epic's rule decides which: anything about one project or
 * terminal is drawn in the world at that place; anything about the whole
 * fleet is fixed on screen.
 */
export const Slot = S.Union([
  S.Literals(["hud.left", "hud.right", "hud.top", "hud.bottom", "hud.float", "hud.overlay"]),
  S.TemplateLiteral([S.Literal(WORLD_PROJECT), S.String]),
]);
export type Slot = typeof Slot.Type;

/** The project a world slot is pinned to, or null for a HUD slot. */
export const projectOfSlot = (slot: string): string | null =>
  slot.startsWith(WORLD_PROJECT) ? slot.slice(WORLD_PROJECT.length) : null;

/** One Host call of the effect/ui renderer, as the client applies it. */
export const Op = S.Union([
  /** Make an element of the foreman vocabulary (`stack`, `row`, `text`, `button`, ...). */
  S.TaggedStruct("Create", { id: NodeId, tag: S.String }),
  /** Make a text node. */
  S.TaggedStruct("Text", { id: NodeId, text: S.String }),
  /** Replace a text node's text. */
  S.TaggedStruct("SetText", { id: NodeId, text: S.String }),
  /** Set one prop of an element; `null` removes it. */
  S.TaggedStruct("Prop", { id: NodeId, name: S.String, value: S.Json }),
  /**
   * Move `id` under `parent`, before `before`, or last when `before` is null.
   * A node that already has a parent leaves it first.
   */
  S.TaggedStruct("Insert", { parent: NodeId, id: NodeId, before: S.NullOr(NodeId) }),
  /** Detach a node and drop it with its subtree. */
  S.TaggedStruct("Remove", { id: NodeId }),
  /** The events an element answers, replacing the last list sent for it. */
  S.TaggedStruct("Listen", { id: NodeId, events: S.Array(S.String) }),
]);
export type Op = typeof Op.Type;

/** A rectangle in canvas world units: its top-left corner and its size. */
export const Rect = S.Struct({ x: S.Finite, y: S.Finite, w: S.Finite, h: S.Finite });
export type Rect = typeof Rect.Type;

/**
 * What the operator has selected on the canvas: a terminal's card (its hc
 * address), a task (its id and project) or a project (its name). The canvas
 * keeps one selection at a time; nothing selected is null where it is sent.
 */
export const Selectable = S.Union([
  S.TaggedStruct("Card", { address: S.String }),
  S.TaggedStruct("Task", { id: S.String, project: S.String }),
  S.TaggedStruct("Project", { name: S.String }),
]);
export type Selectable = typeof Selectable.Type;

/** What a plugin may ask of the client that drew its view. */
export const CanvasCommand = S.Union([
  /** Select the task and fly to its dot or its project box. */
  S.TaggedStruct("PanToTask", { project: S.String, id: S.String }),
  /** Fly the camera to a project's place on the canvas. */
  S.TaggedStruct("PanTo", { project: S.String }),
  /** Fly the camera to a terminal's card, by its hc address, and give it the keyboard. */
  S.TaggedStruct("FocusTerminal", { address: S.String }),
  /**
   * Show a terminal the floor does not have a card for yet: the canvas flies
   * to its card when the terminal appears. For a terminal already on the
   * floor, it flies there at once, without taking the keyboard.
   */
  S.TaggedStruct("Attach", { address: S.String }),
  /** Move the camera so a point of the world, `x` and `y`, is at the middle of the screen. The zoom stays. */
  S.TaggedStruct("PanToPoint", { x: S.Finite, y: S.Finite }),
  /**
   * Make `selection` the client's selection, or clear it when null. A card
   * that is not on the floor cannot be selected; the client then keeps the
   * selection it has. The client answers with a `Selection` call, so the host
   * learns the selection from the client alone.
   */
  S.TaggedStruct("Select", { selection: S.NullOr(Selectable) }),
  /**
   * Run the canvas's keymap action `name`: a command card's button or a
   * palette row asks for it. A card action acts on the card `selection` names,
   * the selection the operator saw when they asked, and on nothing when that
   * card is gone or `selection` is not a card. A name the keymap does not have
   * runs nothing.
   */
  S.TaggedStruct("RunAction", { name: S.String, selection: S.NullOr(Selectable) }),
]);
export type CanvasCommand = typeof CanvasCommand.Type;

/** One item of the `Views` stream, in order. */
export const Frame = S.Union([
  /**
   * A view mounts: the client makes node 0 in `slot`, empty. `slot` is the
   * view's default place, `key` (`<plugin id>/<view name>`) names it across
   * mounts, where a view id does not, and `title` is what the canvas's title
   * bar shows. `closable` is whether the plugin gave a close handler: the
   * title bar then has a close button, which sends a `close` event on node 0.
   */
  S.TaggedStruct("Opened", {
    view: ViewId,
    slot: Slot,
    key: S.String,
    title: S.String,
    closable: S.Boolean,
  }),
  /** Ops for one view, from one renderer commit, applied in order. */
  S.TaggedStruct("Patch", { view: ViewId, ops: S.Array(Op) }),
  /** A view unmounts: the client drops its container and every node in it. */
  S.TaggedStruct("Closed", { view: ViewId }),
  /** A plugin's Command for this client. */
  S.TaggedStruct("Command", { command: CanvasCommand }),
]);
export type Frame = typeof Frame.Type;

/**
 * Every view this client should show, from the views open when it subscribes
 * on: an `Opened` and a full `Patch` for each, then changes.
 */
export const Views = Rpc.make("Views", { success: Frame, stream: true });

/**
 * An event on a node. The answer says whether a handler took it; an event
 * for a view or node that is gone is not an error, and answers false. A
 * `close` event on node 0 is the title bar's close button: the host runs the
 * view's close handler, if it has one.
 */
export const Event = Rpc.make("Event", {
  payload: { view: ViewId, node: NodeId, event: S.String, payload: S.Json },
  success: S.Boolean,
});

/**
 * The project the client's camera has settled on, or null when it rests on no
 * project. The client sends it when the camera settles, and again when it
 * reconnects; the host keeps the latest per connection for the views that
 * connection shows (`CanvasSink.focus`).
 */
export const Focus = Rpc.make("Focus", {
  payload: { project: S.NullOr(S.String) },
  success: S.Void,
});

/**
 * What the client has selected, or null for nothing. The client sends it when
 * its selection changes (the operator's click or arrow key, or a plugin's
 * `Select` Command), and again when it reconnects; the host keeps the latest
 * per connection for the views that connection shows (`CanvasSink.selection`).
 */
export const Selection = Rpc.make("Selection", {
  payload: { selection: S.NullOr(Selectable) },
  success: S.Void,
});

/**
 * One action of the client's keymap: what it does, its keys as the operator
 * reads them, and when it applies (`always`, or to the selected `card` or
 * `task`, `typing` while a card has the keyboard, or `mouse` for a gesture that
 * runs nothing). `typing` is whether it also works bare while a card types.
 */
export const CanvasAction = S.Struct({
  name: S.String,
  description: S.String,
  keys: S.Array(S.String),
  applies: S.Literals(["always", "card", "task", "typing", "mouse"]),
  typing: S.Boolean,
});
export type CanvasAction = typeof CanvasAction.Type;

/**
 * The client's whole keymap as the plugin host lists it: each action once,
 * the prefix included. The client sends it when its keymap is built, and again
 * when it reconnects; the host keeps the latest per connection
 * (`CanvasSink.actions`).
 */
export const Actions = Rpc.make("Actions", {
  payload: { actions: S.Array(CanvasAction) },
  success: S.Void,
});

/**
 * One project's box on the client's floor: its name, and its rectangle in
 * world units (the box that wraps its cards).
 */
export const FloorProject = S.Struct({ name: S.String, rect: Rect });

/** One card on the client's floor: the hc terminal's address, the project whose box holds it, its title and its rectangle. */
export const FloorCard = S.Struct({
  address: S.String,
  project: S.String,
  title: S.String,
  rect: Rect,
});

/**
 * What the client's floor shows: every project's box and every card in it,
 * in world units. The client sends it when the layout changes, and again when
 * it reconnects; the host keeps the latest per connection for the views that
 * connection shows (`CanvasSink.floor`).
 */
export const Floor = Rpc.make("Floor", {
  payload: { projects: S.Array(FloorProject), cards: S.Array(FloorCard) },
  success: S.Void,
});

/**
 * Where the client's camera looks: the world rectangle on screen, and the
 * zoom. The client sends it when it changes, at most a few times a second,
 * and again when it reconnects (`CanvasSink.camera`).
 */
export const Camera = Rpc.make("Camera", {
  payload: { view: Rect, zoom: S.Finite },
  success: S.Void,
});

/**
 * The size of the room one panel's content has in its place: the width and
 * height that its frame and title bar leave, in the content's own unit (a
 * canvas unit on the HUD), with no zoom and no screen scale in it. The client
 * sends it when a panel's place or size settles (a drag, a grip, a float's
 * resize, a window resize), and again when it reconnects. A view reads it as
 * `canvas.room`, so it can lay out to the room it has without learning where it
 * stands.
 */
export const Room = Rpc.make("Room", {
  payload: { view: ViewId, w: S.Finite, h: S.Finite },
  success: S.Void,
});

/** `Status` is answered from the host's memory; `foreman plugins status` asks it (`foreman/plugin-status`). */
export const PluginContract = RpcGroup.make(
  Views,
  Event,
  Focus,
  Selection,
  Floor,
  Camera,
  Room,
  Actions,
  Status,
);
