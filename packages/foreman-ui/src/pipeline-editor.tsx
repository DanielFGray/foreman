/**
 * Pipeline editor: the project's draft drawn as wires, with exit-to-block
 * rejoins through dragology, a tray and a form that place blocks, a block drag
 * that stores where the operator puts it, and an inspector that sets the
 * clicked one (`pipeline-blocks`). A drawing with no stored position is laid
 * out by its belt; one the operator has positioned draws each block where it
 * stands. Each drag lists PipelineChange candidates; the preview snaps to the
 * closest, green with no problem and amber with the count from problemsOf on
 * the expansion.
 *
 * The project's request queue (`pipeline-queue`) holds the newest view the
 * server sent and the requests it has not answered; the page draws the waiting
 * edits replayed over that view (`frameAfter`). Edits, Save and Discard go to
 * the server one at a time, in the order the operator asked for them, so the
 * replay matches what the server applies and Save or Discard takes in every
 * drop before it. When the queue drains, a fresh stream subscription reads the
 * current state and follows changes made by other writers.
 */
import { useAtomValue } from "@effect/atom-react";
import {
  type DragSpec,
  type DragSpecBuilder,
  type Draggable,
  DraggableRenderer,
  getElementPositionCheap,
  renderStateReadOnly,
  translate,
} from "dragology";
import { Option } from "effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { Drawing } from "foreman/pipeline";
import { freshBlockId, move, PLACEABLE, type Placeable } from "foreman/pipeline-belt";
import { applyChange, type PipelineChange, type WireRef } from "foreman/pipeline-edit";
import { KIND_ICON, writtenDrawingOf } from "foreman/pipeline-layout";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Inspector, Palette } from "./pipeline-blocks.tsx";
import {
  type CheckInputs,
  frameAfter,
  frameOf,
  handlePoint,
  inputPoint,
  movesWire,
  portKey,
  problemsOfExpansion,
  rejoinFrames,
  type EditorFrame,
} from "./pipeline-preview.ts";
import { pipelineQueue } from "./pipeline-queue.ts";
import { pipelineAtom } from "./rpc.ts";
import { useFlow, useWidth } from "./screen.ts";

/** The editor for one project's pipeline on `/p/<project>`. */
export const PipelineEditor = ({ project }: { readonly project: string }) => {
  const flow = useFlow();
  const [canvasWidth, canvasRef] = useWidth();
  const queue = useMemo(() => pipelineQueue(project), [project]);
  const queued = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const revision = queued.revision;
  const streamed = useAtomValue(pipelineAtom(project)(flow)(revision));
  /** The frame dragology reports while a drag is under way. */
  const [dragFrame, setDragFrame] = useState<Option.Option<EditorFrame>>(Option.none());
  /** The block the inspector sets, by id. */
  const [selected, setSelected] = useState<Option.Option<string>>(Option.none());
  const discarding = queued.pending.some(({ request }) => request._tag === "Discard");
  const draggable = useMemo(
    () => editorSvgOf(selected, setSelected, !discarding, canvasWidth),
    [selected, discarding, canvasWidth],
  );

  useEffect(() => {
    if (AsyncResult.isSuccess(streamed)) queue.observe(revision, streamed.value);
  }, [streamed, queue, revision]);

  const reading = Option.fromNullishOr(queued.base);
  const message = Option.fromNullishOr(queued.message);

  /** The edits waiting or in flight, which the page replays over the server's view. */
  const unanswered = queued.pending.flatMap(({ request }) =>
    request._tag === "Edit" ? [request.change] : [],
  );
  const shown = Option.map(reading, (view) => frameAfter(view, unanswered, flow));

  const queueEdit = (change: PipelineChange) => {
    queue.enqueue({ _tag: "Edit", change }, flow);
    if (change._tag === "Place") setSelected(Option.some(change.id));
  };

  const onDropState = (dropped: EditorFrame) => {
    const changed = Option.exists(shown, (frame) => !sameDrawing(frame.pipeline, dropped.pipeline));
    Option.map(
      Option.filter(dropped.pending, () => changed),
      queueEdit,
    );
  };

  if (AsyncResult.isFailure(streamed)) {
    return (
      <div className="pipeline-editor" data-testid="pipeline-editor">
        <p className="muted" data-testid="pipeline-loading">
          Could not load the pipeline.
        </p>
      </div>
    );
  }

  return Option.match(Option.all({ base: shown, view: reading }), {
    onNone: () => (
      <div className="pipeline-editor" data-testid="pipeline-editor">
        <p className="muted" data-testid="pipeline-loading">
          Loading pipeline…
        </p>
      </div>
    ),
    onSome: ({ base, view }) => {
      const display = Option.getOrElse(dragFrame, () => base);
      const hint = Option.flatMap(dragFrame, hintOf);
      const width = Math.max(display.drawing.width, canvasWidth);
      const canvasHeight = Math.max(
        display.floor +
          FREE_BELOW +
          TRAY_GAP +
          trayHeightOf(width, trayKinds(display.checks).length),
        240,
      );
      return (
        <div className="pipeline-editor" data-testid="pipeline-editor">
          <Toolbar
            hasDraft={view.draft !== null || queued.pending.length > 0}
            problems={base.problems}
            warnings={base.warnings}
            message={message}
            saving={queued.pending.some(({ request }) => request._tag === "Save")}
            discarding={discarding}
            onSave={() => queue.enqueue({ _tag: "Save" }, flow)}
            onDiscard={() => queue.enqueue({ _tag: "Discard" }, flow)}
          />
          <fieldset className="editor-controls" disabled={discarding}>
            <Palette
              composites={view.choices.composites}
              plugins={view.choices.plugins}
              empty={base.pipeline.nodes.length === 0}
              onEdit={queueEdit}
            />
          </fieldset>
          <div className="pipeline-canvas" data-testid="pipeline-canvas" ref={canvasRef}>
            <DraggableRenderer
              draggable={draggable}
              state={display}
              width={width}
              height={canvasHeight}
              onDragState={(next) => setDragFrame(Option.some(next))}
              onDropState={onDropState}
              onDragStatus={(status) => {
                if (status.type === "idle") setDragFrame(Option.none());
              }}
            />
          </div>
          {/* Below the canvas, so a hint appearing mid-drag moves nothing under the pointer. */}
          {Option.match(hint, {
            onNone: () => null,
            onSome: (shownHint) => (
              <div
                className={`drag-preview tone-${shownHint.tone}`}
                data-testid="drag-preview"
                data-tone={shownHint.tone}
                data-problems={String(shownHint.problems)}
              >
                {shownHint.text}
              </div>
            ),
          })}
          {base.problems.length > 0 ? (
            <ul className="pipeline-problem-list" data-testid="pipeline-problem-list">
              {base.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          ) : null}
          {base.warnings.length > 0 ? (
            <ul className="pipeline-warning-list" data-testid="pipeline-warning-list">
              {base.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
          <fieldset className="editor-controls" disabled={discarding}>
            <Inspector
              node={Option.getOrUndefined(
                Option.flatMap(selected, (id) =>
                  Option.fromNullishOr(base.pipeline.nodes.find((node) => node.id === id)),
                ),
              )}
              choices={view.choices}
              offers={view.offers}
              onEdit={queueEdit}
            />
          </fieldset>
        </div>
      );
    },
  });
};

/** What the preview says about the drag's change and the problems it leaves. */
const hintOf = (frame: EditorFrame) => {
  const count = frame.problems.length;
  const tone = count === 0 ? ("green" as const) : ("amber" as const);
  const problems = count === 1 ? "1 problem" : `${count} problems`;
  return Option.map(frame.pending, (change) => {
    switch (change._tag) {
      case "Move":
        return { tone, problems: count, text: `Move ${change.id}.` };
      case "Place":
        return { tone, problems: count, text: `Place a ${change.kind} here.` };
      case "Remove":
        return { tone: "amber" as const, problems: count, text: `Release to remove ${change.id}.` };
      default:
        return {
          tone,
          problems: count,
          text:
            count === 0
              ? "Drop here: the result passes the drawing check."
              : `Drop here: the result has ${problems}.`,
        };
    }
  });
};

const sameDrawing = (a: Drawing, b: Drawing): boolean => JSON.stringify(a) === JSON.stringify(b);

const wirePath = (points: ReadonlyArray<readonly [number, number]>): string =>
  points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x} ${y}`).join("");

/** Default wire stroke; preview tones stay as stroke so dragology can lerp them. */
const WIRE_STROKE = "#656d76";
const WIRE_GOOD = "#1a7f37";
const WIRE_WARN = "#9a6700";
/** A wire that runs back against the flow, coloured apart from a forward one. */
const WIRE_BACK = "#8250df";

/** The palette under the drawing: one chip per kind the operator can drag in. */
const TRAY_GAP = 12;
const TRAY_HEAD = 20;
const TRAY_PAD = 8;
const TRAY_CHIP_W = 104;
const TRAY_CHIP_H = 26;
const TRAY_CHIP_GAP = 6;
/**
 * Open room kept below the drawing's content, so a block can be put lower than
 * the rest. Without it the tray would sit at the content's bottom and a drop
 * below the lowest block would read as "back to the tray" (removed), leaving
 * the drawing area bounded by what is already drawn.
 */
const FREE_BELOW = 160;

/** The kinds a tray chip can place: a composite and a command need a definition or plugin to name. */
const trayKinds = (checks: CheckInputs): ReadonlyArray<Placeable> =>
  PLACEABLE.filter((kind) =>
    kind === "composite"
      ? Object.keys(checks.composites).length > 0
      : kind === "command"
        ? Object.keys(checks.plugins).length > 0
        : true,
  );

const trayColumns = (width: number): number =>
  Math.max(1, Math.floor((width - 2 * TRAY_PAD + TRAY_CHIP_GAP) / (TRAY_CHIP_W + TRAY_CHIP_GAP)));

const trayRows = (width: number, count: number): number =>
  Math.max(1, Math.ceil(count / trayColumns(width)));

/** How tall the tray is at this width: its title row, its chip rows and its padding. */
const trayHeightOf = (width: number, count: number): number =>
  TRAY_HEAD + trayRows(width, count) * (TRAY_CHIP_H + TRAY_CHIP_GAP) + TRAY_PAD;

/** The palette tray's top edge: open room below the drawing, then a gap. */
const trayTopOf = (frame: EditorFrame): number => frame.floor + FREE_BELOW + TRAY_GAP;

/** Where chip `index` sits inside the tray, before the tray's own offset. */
const chipAt = (index: number, width: number): { readonly x: number; readonly y: number } => {
  const columns = trayColumns(width);
  return {
    x: TRAY_PAD + (index % columns) * (TRAY_CHIP_W + TRAY_CHIP_GAP),
    y: TRAY_HEAD + Math.floor(index / columns) * (TRAY_CHIP_H + TRAY_CHIP_GAP),
  };
};

/** The definition or plugin a dragged-in composite or command names: the first one on offer. */
const ofFor = (kind: Placeable, checks: CheckInputs): string | undefined =>
  kind === "composite"
    ? Object.keys(checks.composites).sort()[0]
    : kind === "command"
      ? Object.keys(checks.plugins).sort()[0]
      : undefined;

/** The position a drop stores: whole, never below the canvas's corner. */
const wholePosition = (at: { readonly x: number; readonly y: number }) => ({
  x: Math.max(0, Math.round(at.x)),
  y: Math.max(0, Math.round(at.y)),
});

/** Where an element of the drawing with `id` stands in the frame, if it draws. */
const boxOf = (frame: EditorFrame, id: string) =>
  frame.drawing.blocks.find((block) => block.id === id);

/** The frame a varied position draws, with the floor held where the drag began so the tray stays put. */
const variedFrame = (
  state: EditorFrame,
  floor: number,
  pending: PipelineChange | undefined,
): EditorFrame => ({
  ...frameOf(state.pipeline, state.problems, state.warnings, state.checks, state.flow),
  floor,
  pending: Option.fromNullishOr(pending),
});

/** A block dragged from the tray: a new block that follows the pointer onto the drawing. */
const placeDrag = (
  state: EditorFrame,
  kind: Placeable,
  d: DragSpecBuilder<EditorFrame>,
): DragSpec<EditorFrame> => {
  const of = ofFor(kind, state.checks);
  if ((kind === "composite" || kind === "command") && of === undefined) return d.fixed(state);
  const id = freshBlockId(state.pipeline, kind);
  const change: PipelineChange = {
    _tag: "Place",
    kind,
    id,
    ...(of === undefined ? {} : { of }),
    at: { x: TRAY_PAD, y: TRAY_HEAD },
  };
  const placed = applyChange(
    state.pipeline,
    change,
    state.checks.composites,
    new Set(),
    state.checks.plugins,
  );
  if (placed._tag === "Refused") return d.fixed(state);
  const reading = problemsOfExpansion(placed.pipeline, state.checks);
  const base: EditorFrame = {
    ...frameOf(placed.pipeline, reading.problems, reading.warnings, state.checks, state.flow),
    floor: state.floor,
  };
  const size = { w: boxOf(base, id)?.w ?? 0, h: boxOf(base, id)?.h ?? 0 };
  return d.custom((ctx) => {
    // The chip's grab point at the press, so the new block is centred where
    // the pointer picked the chip up and follows every move from there.
    const press = getElementPositionCheap(ctx, ctx.startState) ?? undefined;
    const start =
      press === undefined ? undefined : { x: press.x - size.w / 2, y: press.y - size.h / 2 };
    return (frame) => {
      const at =
        press === undefined || start === undefined
          ? { x: frame.pointer.x - size.w / 2, y: frame.pointer.y - size.h / 2 }
          : { x: start.x + frame.pointer.x - press.x, y: start.y + frame.pointer.y - press.y };
      const whole = wholePosition(at);
      const over = whole.y + size.h / 2 >= trayTopOf(state);
      const next = variedFrame(
        { ...base, pipeline: move(base.pipeline, id, whole) },
        state.floor,
        over ? undefined : { ...change, at: whole },
      );
      return { preview: () => renderStateReadOnly(ctx, next), dropState: next, gap: 0 };
    };
  });
};

/** A block dragged on the drawing: it follows the pointer, and dropped on the tray it is put back. */
const moveDrag = (
  state: EditorFrame,
  block: { readonly id: string; readonly x: number; readonly y: number; readonly h: number },
  d: DragSpecBuilder<EditorFrame>,
): DragSpec<EditorFrame> => {
  const placed = move(state.pipeline, block.id, { x: block.x, y: block.y });
  const base: EditorFrame = {
    ...frameOf(placed, state.problems, state.warnings, state.checks, state.flow),
    floor: state.floor,
  };
  return d.custom((ctx) => (frame) => {
    // The pointer's distance from the block's origin at the press, so the
    // grabbed point of the block stays under the pointer.
    const whole = wholePosition({
      x: frame.pointer.x - ctx.anchorPos.x,
      y: frame.pointer.y - ctx.anchorPos.y,
    });
    const over = whole.y + block.h / 2 >= trayTopOf(state);
    const next = variedFrame(
      { ...base, pipeline: move(base.pipeline, block.id, whole) },
      state.floor,
      over
        ? { _tag: "Remove", id: block.id }
        : { _tag: "Move", id: block.id, x: whole.x, y: whole.y },
    );
    return { preview: () => renderStateReadOnly(ctx, next), dropState: next, gap: 0 };
  });
};

/** The palette under the drawing, each chip a drag source for a new block. */
const trayOf = (
  state: EditorFrame,
  width: number,
  d: DragSpecBuilder<EditorFrame>,
  draggedId: string | null,
) => {
  const kinds = trayKinds(state.checks);
  const top = trayTopOf(state);
  return (
    <g id="palette-tray" data-testid="palette-tray">
      <rect
        x={0}
        y={top}
        width={width}
        height={trayHeightOf(width, kinds.length)}
        className="palette-tray"
      />
      <text x={TRAY_PAD} y={top + 13} className="palette-tray-title">
        Blocks: drag one into the drawing
      </text>
      {kinds.map((kind, index) => {
        const at = chipAt(index, width);
        const id = `palette-${kind}`;
        return (
          <g
            id={id}
            transform={translate(at.x, top + at.y)}
            dragologyZIndex={draggedId === id ? "/1" : false}
            dragologyOnDrag={() => placeDrag(state, kind, d)}
          >
            <rect
              width={TRAY_CHIP_W}
              height={TRAY_CHIP_H}
              rx={5}
              className="palette-chip"
              data-testid={`tray-${kind}`}
            />
            <text x={8} y={17} className="palette-chip-label">
              {KIND_ICON[kind]} {kind}
            </text>
          </g>
        );
      })}
    </g>
  );
};

/**
 * The drawing, with `selected` outlined. A click on a block selects it for the
 * inspector; a click is below dragology's drag threshold, so it reaches the block.
 * A block can be dragged where the operator wants it; the palette under the
 * drawing drags a new one in, and a block dragged back to the palette is removed.
 * Without `droppable` (a discard waits, and will remove the drawing an edit
 * would change) a drag offers no rejoin and no placement, so it drops nothing.
 */
const editorSvgOf =
  (
    selected: Option.Option<string>,
    onSelect: (id: Option.Option<string>) => void,
    droppable: boolean,
    width: number,
  ): Draggable<EditorFrame> =>
  ({ state, d, draggedId }) => {
    const { problems, pending } = state;
    // A block being placed varies its position in the pipeline, so the drawing
    // comes from it. A wire being re-dragged carries the committed layout with
    // one end moved, which dragology snaps between, so it draws its own.
    const drawing = Option.exists(pending, (change) => change._tag === "Rejoin")
      ? state.drawing
      : writtenDrawingOf(state.pipeline, state.checks.composites, state.flow);

    return (
      <g>
        {drawing.wires.map((wire) => {
          const draggingThis = Option.exists(pending, (change) => movesWire(change, wire));
          const stroke = draggingThis
            ? problems.length === 0
              ? WIRE_GOOD
              : WIRE_WARN
            : wire.back
              ? WIRE_BACK
              : WIRE_STROKE;
          return (
            <path
              id={`wire-${wire.from}-${portKey(wire.port)}`}
              d={wirePath(wire.points)}
              // className stays "wire": dragology cannot lerp "wire" vs "wire back".
              className="wire"
              stroke={stroke}
              strokeWidth={draggingThis ? 3 : 2}
              strokeDasharray={wire.back ? "6 4" : "0"}
              fill="none"
            />
          );
        })}
        {drawing.blocks.map((block) => (
          <g
            id={`block-${block.id}`}
            transform={translate(block.x, block.y)}
            onClick={() => onSelect(Option.some(block.id))}
            dragologyZIndex={draggedId === `block-${block.id}` ? "/1" : false}
            dragologyOnDrag={() => (droppable ? moveDrag(state, block, d) : d.fixed(state))}
          >
            <rect
              width={block.w}
              height={block.h}
              rx={6}
              data-testid={`select-${block.id}`}
              className="block"
            />
            {/* dragology blends each render into the next and cannot blend two class
                names, so the outline is always drawn and selection sets its opacity. */}
            <rect
              width={block.w}
              height={block.h}
              rx={6}
              className="block-outline"
              strokeOpacity={Option.contains(selected, block.id) ? 1 : 0}
            />
            <text x={10} y={18} className="block-label">
              {block.icon} {block.id}
            </text>
            <title>{block.summary}</title>
          </g>
        ))}
        {drawing.blocks.map((block) =>
          Option.match(inputPoint(drawing, block.id, state.flow), {
            onNone: () => null,
            onSome: (at) => (
              <circle
                id={`input-${block.id}`}
                data-testid={`block-${block.id}`}
                transform={translate(at[0], at[1])}
                r={10}
                className="input-dot"
              />
            ),
          }),
        )}
        {drawing.wires.map((wire) => {
          const ref: WireRef = { from: wire.from, port: wire.port };
          const id = `exit-${wire.from}-${portKey(wire.port)}`;
          const at = Option.orElse(handlePoint(state, ref), () =>
            Option.fromNullishOr(wire.points[0]),
          );
          return Option.match(at, {
            onNone: () => null,
            onSome: (point) => (
              <circle
                id={id}
                data-testid={id}
                transform={translate(point[0], point[1])}
                r={7}
                className="exit-dot"
                dragologyZIndex={draggedId === id ? "/1" : false}
                dragologyOnDrag={() => {
                  const committed: EditorFrame = { ...state, pending: Option.none() };
                  const frames = droppable
                    ? rejoinFrames(committed.pipeline, ref, state.checks, state.flow)
                    : [];
                  const options = frames.length === 0 ? [committed] : frames;
                  return d.closest(options).whenFar(committed, { gap: 160 }).withFloating();
                }}
              />
            ),
          });
        })}
        {droppable ? trayOf(state, width, d, draggedId) : null}
      </g>
    );
  };

const Toolbar = ({
  hasDraft,
  problems,
  warnings,
  message,
  saving,
  discarding,
  onSave,
  onDiscard,
}: {
  readonly hasDraft: boolean;
  readonly problems: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly message: Option.Option<string>;
  readonly saving: boolean;
  readonly discarding: boolean;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
}) => {
  // Neither button takes a second request while one waits in the queue.
  const busy = saving || discarding;

  return (
    <div className="pipeline-toolbar" data-testid="pipeline-toolbar">
      <span className="muted" data-testid="pipeline-problems">
        {problems.length === 0
          ? "No problems"
          : `${problems.length} problem${problems.length === 1 ? "" : "s"}`}
      </span>
      {warnings.length > 0 ? (
        <span className="muted" data-testid="pipeline-warnings">
          {`${warnings.length} warning${warnings.length === 1 ? "" : "s"}`}
        </span>
      ) : null}
      {hasDraft ? (
        <>
          <button
            type="button"
            data-testid="pipeline-save"
            disabled={busy || problems.length > 0}
            onClick={onSave}
          >
            {saving ? "Saving…" : "Save"}
          </button>
          <button type="button" data-testid="pipeline-discard" disabled={busy} onClick={onDiscard}>
            {discarding ? "Discarding…" : "Discard"}
          </button>
        </>
      ) : (
        <span className="muted">No draft open</span>
      )}
      {Option.match(message, {
        onNone: () => null,
        onSome: (text) => (
          <span className="muted" data-testid="pipeline-toolbar-message">
            {text}
          </span>
        ),
      })}
    </div>
  );
};
