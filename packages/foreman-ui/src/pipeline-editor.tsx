/**
 * Pipeline editor: the project's draft drawn as wires (layoutOf via the stream's
 * DrawingView), with exit-to-block rejoins through dragology, a palette that
 * places blocks and an inspector that sets the clicked one (`pipeline-blocks`).
 * Each drag lists PipelineChange candidates; the preview snaps to the closest,
 * green with no problem and amber with the count from problemsOf on the
 * expansion.
 *
 * The page holds the newest view the server sent (a Pipeline stream frame or an
 * edit's answer) and the requests it has not answered, and draws the edits
 * replayed over the view (`frameAfter`). Edits, Save and Discard go to the
 * server one at a time, in the order the operator asked for them, so the
 * replay matches what the server applies and Save or Discard takes in every
 * drop before it. Nothing else holds a drawing, so a view that differs from
 * what the page dropped is drawn as soon as it arrives.
 */
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { type Draggable, DraggableRenderer, translate } from "dragology";
import { Exit, Option } from "effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { Drawing } from "foreman/pipeline";
import type { PipelineChange, WireRef } from "foreman/pipeline-edit";
import type { ShownPipeline } from "foreman/pipeline-view";
import { useEffect, useMemo, useRef, useState } from "react";
import { Inspector, Palette } from "./pipeline-blocks.tsx";
import {
  frameAfter,
  handlePoint,
  inputPoint,
  movesWire,
  portKey,
  rejoinFrames,
  type EditorFrame,
} from "./pipeline-preview.ts";
import { pipelineAtom, UiRpc } from "./rpc.ts";
import { useFlow, useWidth } from "./screen.ts";
import { reasonOf } from "./reason.ts";

/**
 * A request the editor sends to the server. Save and Discard sit in the same
 * queue as the edits, so each acts on every drop before it.
 */
type EditorRequest =
  | { readonly _tag: "Edit"; readonly change: PipelineChange }
  | { readonly _tag: "Save" }
  | { readonly _tag: "Discard" };

/** A queued request with the id that tells the one in flight from its turn. */
type QueuedRequest = { readonly id: number; readonly request: EditorRequest };

/** The editor for one project's pipeline on `/p/<project>`. */
export const PipelineEditor = ({ project }: { readonly project: string }) => {
  const flow = useFlow();
  const [canvasWidth, canvasRef] = useWidth();
  const streamed = useAtomValue(pipelineAtom(project)(flow));
  const edit = useAtomSet(UiRpc.mutation("PipelineEdit"), { mode: "promiseExit" });
  const save = useAtomSet(UiRpc.mutation("PipelineSave"), { mode: "promiseExit" });
  const discard = useAtomSet(UiRpc.mutation("PipelineDiscard"), { mode: "promiseExit" });

  const [reading, setReading] = useState<Option.Option<ShownPipeline>>(Option.none());
  /** Requests sent or waiting to be sent, oldest first; only the first is in flight. */
  const [queue, setQueue] = useState<ReadonlyArray<QueuedRequest>>([]);
  /** The frame dragology reports while a drag is under way. */
  const [dragFrame, setDragFrame] = useState<Option.Option<EditorFrame>>(Option.none());
  const [message, setMessage] = useState<Option.Option<string>>(Option.none());
  /** The block the inspector sets, by id. */
  const [selected, setSelected] = useState<Option.Option<string>>(Option.none());
  const draggable = useMemo(() => editorSvgOf(selected, setSelected), [selected]);
  /** The id of the request already sent, so a re-render does not send it twice. */
  const sending = useRef<Option.Option<number>>(Option.none());
  const nextId = useRef(0);

  useEffect(() => {
    if (AsyncResult.isSuccess(streamed)) setReading(Option.some(streamed.value));
  }, [streamed]);

  const enqueue = (request: EditorRequest) => {
    const id = nextId.current;
    nextId.current += 1;
    setQueue((queue) => [...queue, { id, request }]);
    setMessage(Option.none());
  };

  const head = queue[0];
  useEffect(() => {
    if (head === undefined || Option.contains(sending.current, head.id)) return;
    sending.current = Option.some(head.id);
    // The next request goes only after this one is answered, whatever it is.
    const advance = () => setQueue((queue) => queue.slice(1));
    const { request } = head;
    switch (request._tag) {
      case "Edit":
        void edit({ payload: { project, change: request.change, flow } }).then(
          Exit.match({
            onSuccess: (answer) => {
              setReading(Option.some(answer));
              advance();
            },
            // The edits after a refused one were drawn over it, so they go too.
            onFailure: (cause) => {
              setQueue([]);
              setMessage(Option.some(`Edit not saved: ${reasonOf(cause)}`));
            },
          }),
        );
        return;
      case "Save":
        void save({ payload: { project } }).then(
          Exit.match({
            onSuccess: () => {
              advance();
              setMessage(Option.some("Saved."));
            },
            // The draft is still open, so an edit queued after the save still applies.
            onFailure: (cause) => {
              advance();
              setMessage(Option.some(`Save not written: ${reasonOf(cause)}`));
            },
          }),
        );
        return;
      case "Discard":
        void discard({ payload: { project } }).then(
          Exit.match({
            onSuccess: () => {
              // The discard leaves the drawn pipeline as it was, so the page can
              // drop its draft now; an edit queued after this one replays over
              // that pipeline, which is what the server applies it to.
              setReading(Option.map((view) => ({ ...view, draft: null })));
              advance();
              setMessage(Option.some("Discarded."));
            },
            onFailure: (cause) => {
              advance();
              setMessage(Option.some(`Discard not done: ${reasonOf(cause)}`));
            },
          }),
        );
    }
  }, [head, edit, save, discard, project, flow]);

  /** The edits waiting or in flight, which the page replays over the server's view. */
  const unanswered = queue.flatMap(({ request }) =>
    request._tag === "Edit" ? [request.change] : [],
  );
  const shown = Option.map(reading, (view) => frameAfter(view, unanswered, flow));

  const queueEdit = (change: PipelineChange) => {
    enqueue({ _tag: "Edit", change });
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
      const hint = Option.flatMap(dragFrame, (frame) =>
        Option.map(frame.pending, () => hintOf(frame.problems.length)),
      );
      return (
        <div className="pipeline-editor" data-testid="pipeline-editor">
          <Toolbar
            hasDraft={view.draft !== null || queue.length > 0}
            problems={base.problems}
            message={message}
            saving={queue.some(({ request }) => request._tag === "Save")}
            discarding={queue.some(({ request }) => request._tag === "Discard")}
            onSave={() => enqueue({ _tag: "Save" })}
            onDiscard={() => enqueue({ _tag: "Discard" })}
          />
          <Palette
            composites={view.choices.composites}
            empty={base.pipeline.nodes.length === 0}
            onEdit={queueEdit}
          />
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
          <div className="pipeline-canvas" data-testid="pipeline-canvas" ref={canvasRef}>
            <DraggableRenderer
              draggable={draggable}
              state={display}
              width={Math.max(display.drawing.width, canvasWidth)}
              height={Math.max(display.drawing.height, 240)}
              onDragState={(next) => setDragFrame(Option.some(next))}
              onDropState={onDropState}
              onDragStatus={(status) => {
                if (status.type === "idle") setDragFrame(Option.none());
              }}
            />
          </div>
          {base.problems.length > 0 ? (
            <ul className="pipeline-problem-list" data-testid="pipeline-problem-list">
              {base.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          ) : null}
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
        </div>
      );
    },
  });
};

/** What the preview says about a drag candidate with `count` problems. */
const hintOf = (count: number) => ({
  tone: count === 0 ? ("green" as const) : ("amber" as const),
  problems: count,
  text:
    count === 0
      ? "Drop here: the result passes the drawing check."
      : `Drop here: the result has ${count} problem${count === 1 ? "" : "s"}.`,
});

const sameDrawing = (a: Drawing, b: Drawing): boolean => JSON.stringify(a) === JSON.stringify(b);

const wirePath = (points: ReadonlyArray<readonly [number, number]>): string =>
  points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x} ${y}`).join("");

/** Default wire stroke; preview tones stay as stroke so dragology can lerp them. */
const WIRE_STROKE = "#656d76";
const WIRE_GOOD = "#1a7f37";
const WIRE_WARN = "#9a6700";

/**
 * The drawing, with `selected` outlined. A click on a block selects it for the
 * inspector; a click is below dragology's drag threshold, so it reaches the block.
 */
const editorSvgOf =
  (
    selected: Option.Option<string>,
    onSelect: (id: Option.Option<string>) => void,
  ): Draggable<EditorFrame> =>
  ({ state, d, draggedId }) => {
    const { drawing, problems, pending } = state;

    return (
      <g>
        {drawing.wires.map((wire) => {
          const draggingThis = Option.exists(pending, (change) => movesWire(change, wire));
          const stroke = draggingThis
            ? problems.length === 0
              ? WIRE_GOOD
              : WIRE_WARN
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
                  const frames = rejoinFrames(committed.pipeline, ref, state.checks, state.flow);
                  const options = frames.length === 0 ? [committed] : frames;
                  return d.closest(options).whenFar(committed, { gap: 160 }).withFloating();
                }}
              />
            ),
          });
        })}
      </g>
    );
  };

const Toolbar = ({
  hasDraft,
  problems,
  message,
  saving,
  discarding,
  onSave,
  onDiscard,
}: {
  readonly hasDraft: boolean;
  readonly problems: ReadonlyArray<string>;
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
