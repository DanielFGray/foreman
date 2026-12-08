/**
 * Pure helpers for exit-to-block wire drags: each drop candidate is a
 * PipelineChange, checked with problemsOf on the expansion (docs/web-ui.md).
 */
import { Option } from "effect";
import { expand } from "foreman/composite";
import { problemsOf, warningsOf, type Composites, type Drawing } from "foreman/pipeline";
import { applyChange, type PipelineChange, type WireRef } from "foreman/pipeline-edit";
import { writtenDrawingOf } from "foreman/pipeline-layout";
import type { DrawingView, Flow, ShownPipeline, ViewOf } from "foreman/pipeline-view";

type WirePort = WireRef["port"];
type Point = readonly [number, number];

/** The definitions, plugins and offers the server checks a pipeline with, as the Pipeline stream sends them. */
export type CheckInputs = Pick<ShownPipeline, "composites" | "offers" | "plugins">;

/** The parts of the server's view the editor draws from. */
export type ServerView = Pick<
  ShownPipeline,
  "pipeline" | "problems" | "warnings" | "drawing" | "draft" | "composites" | "offers" | "plugins"
>;

/**
 * One frame the editor draws: pipeline, its layout, and problems and warnings
 * of the expansion. `checks` are the inputs those problems were checked with,
 * so a drag from this frame checks its candidates the same way.
 */
export type EditorFrame = {
  readonly pipeline: Drawing;
  readonly problems: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly drawing: DrawingView;
  readonly checks: CheckInputs;
  /** The direction `drawing` is laid out in. */
  readonly flow: Flow;
  /**
   * The bottom of the drawing's content, held still while a drag previews a
   * move so the palette tray stays put. The tray sits open room below it; a
   * block is removed only when it is dropped on the tray.
   */
  readonly floor: number;
  /** The change a drag candidate makes to the frame it started from. */
  readonly pending: Option.Option<PipelineChange>;
};

/**
 * The frame the page shows: the server's view with the edits it has not
 * answered yet replayed over it, oldest first. An edit the view no longer
 * takes is left out, since the server refuses it too and its answer says why.
 * With no edit waiting, the problems are the server's own.
 */
export const frameAfter = (
  shown: ServerView,
  unanswered: ReadonlyArray<PipelineChange>,
  flow: Flow,
): EditorFrame => {
  const view = viewOf(shown);
  const replayed = unanswered.reduce(
    (state: { readonly pipeline: Drawing; readonly composites: Composites }, change) => {
      const result = applyChange(
        state.pipeline,
        change,
        state.composites,
        new Set(),
        shown.plugins,
      );
      return result._tag === "Refused"
        ? state
        : { pipeline: result.pipeline, composites: { ...state.composites, ...result.composites } };
    },
    { pipeline: view.pipeline, composites: shown.composites },
  );
  const checks: CheckInputs = {
    composites: replayed.composites,
    offers: shown.offers,
    plugins: shown.plugins,
  };
  const { problems, warnings } =
    unanswered.length === 0 ? view : problemsOfExpansion(replayed.pipeline, checks);
  return frameOf(replayed.pipeline, problems, warnings, checks, flow);
};

/** The draft the server shows, else the pipeline the project runs. */
export const viewOf = (shown: ServerView): ViewOf =>
  shown.draft !== null
    ? shown.draft
    : {
        pipeline: shown.pipeline,
        problems: shown.problems,
        warnings: shown.warnings,
        drawing: shown.drawing,
      };

/** Stable key for a wire port in test ids and SVG element ids. */
export const portKey = (port: WirePort): string =>
  typeof port === "number" ? `route-${port}` : port.replaceAll(":", "-");

/** Whether two wire ports are the same. */
export const samePort = (a: WirePort, b: WirePort): boolean => a === b;

/** Problems and warnings of a drawing after expand, as the page checks a drag candidate. */
export const problemsOfExpansion = (
  pipeline: Drawing,
  checks: CheckInputs,
): { readonly problems: ReadonlyArray<string>; readonly warnings: ReadonlyArray<string> } => {
  const expanded = expand(pipeline, checks.composites);
  if (expanded._tag === "Failed") return { problems: expanded.problems, warnings: [] };
  return {
    problems: problemsOf(expanded.pipeline, checks.offers, checks.plugins),
    warnings: warningsOf(expanded.pipeline, checks.plugins),
  };
};

/** Frame for a drawing with nothing pending. */
export const frameOf = (
  pipeline: Drawing,
  problems: ReadonlyArray<string>,
  warnings: ReadonlyArray<string>,
  checks: CheckInputs,
  flow: Flow,
): EditorFrame => {
  const drawing = writtenDrawingOf(pipeline, checks.composites, flow);
  return {
    pipeline,
    problems,
    warnings,
    drawing,
    checks,
    flow,
    floor: drawing.height,
    pending: Option.none(),
  };
};

/**
 * The committed drawing with one wire's end moved to `to`. Block positions stay
 * put so dragology's closest snaps to the blocks the operator sees; a full
 * layoutOf runs only after the drop. The moved wire turns once halfway along
 * the flow, as the layout's wires do.
 */
export const drawingWithRejoin = (
  drawing: DrawingView,
  wire: WireRef,
  to: string,
  flow: Flow,
): DrawingView =>
  Option.match(inputPoint(drawing, to, flow), {
    onNone: () => drawing,
    onSome: (end) => ({
      ...drawing,
      wires: drawing.wires.map((one) => {
        if (one.from !== wire.from || !samePort(one.port, wire.port)) return one;
        const start = one.points[0] ?? one.anchor;
        const points: ReadonlyArray<Point> =
          flow === "down"
            ? [start, [start[0], (start[1] + end[1]) / 2], [end[0], (start[1] + end[1]) / 2], end]
            : [start, [(start[0] + end[0]) / 2, start[1]], [(start[0] + end[0]) / 2, end[1]], end];
        return { ...one, to, points };
      }),
    }),
  });

/**
 * Every Rejoin a drop of this exit can give, each checked with problemsOf.
 * Drawings keep the committed layout so closest matches the visible blocks.
 * The current target is included so closest can snap back to "no change".
 */
export const rejoinFrames = (
  pipeline: Drawing,
  wire: WireRef,
  checks: CheckInputs,
  flow: Flow,
): ReadonlyArray<EditorFrame> => {
  const base = writtenDrawingOf(pipeline, checks.composites, flow);
  const blocks = pipeline.nodes.map((node) => node.id).filter((id) => id !== wire.from);
  const targets =
    typeof wire.port === "string" && wire.port.startsWith("exit:") ? [...blocks, "queue"] : blocks;
  return targets.flatMap((to): ReadonlyArray<EditorFrame> => {
    const change: PipelineChange = { _tag: "Rejoin", wire, to };
    const result = applyChange(pipeline, change, checks.composites, new Set(), checks.plugins);
    if (result._tag === "Refused") return [];
    const problems = problemsOfExpansion(result.pipeline, checks);
    return [
      {
        pipeline: result.pipeline,
        problems: problems.problems,
        warnings: problems.warnings,
        drawing: drawingWithRejoin(base, wire, to, flow),
        checks,
        flow,
        floor: base.height,
        pending: Option.some(change),
      },
    ];
  });
};

/**
 * Where a wire enters a block, as the layout routes it: the block's start
 * along the flow, centred across it (left-centre across, top-centre down).
 * The queue's input is on the source block's side, centred along the flow.
 */
export const inputPoint = (drawing: DrawingView, id: string, flow: Flow): Option.Option<Point> => {
  const down = flow === "down";
  return id === "queue"
    ? Option.map(
        Option.fromNullishOr(drawing.blocks.find((block) => block.kind === "source")),
        (source): Point =>
          down ? [source.x, source.y + source.h / 2] : [source.x + source.w / 2, source.y],
      )
    : Option.map(
        Option.fromNullishOr(drawing.blocks.find((one) => one.id === id)),
        (block): Point =>
          down ? [block.x + block.w / 2, block.y] : [block.x, block.y + block.h / 2],
      );
};

/** Where an exit's drag handle sits in this frame: at the target's input when rejoined, else at the wire's start. */
export const handlePoint = (frame: EditorFrame, wire: WireRef): Option.Option<Point> =>
  Option.match(
    Option.filter(frame.pending, (change) => movesWire(change, wire)),
    {
      onSome: (change) =>
        change._tag === "Rejoin" ? inputPoint(frame.drawing, change.to, frame.flow) : Option.none(),
      onNone: () =>
        Option.fromNullishOr(
          frame.drawing.wires.find((one) => one.from === wire.from && samePort(one.port, wire.port))
            ?.points[0],
        ),
    },
  );

/** Whether a change rejoins this wire. */
export const movesWire = (change: PipelineChange, wire: WireRef): boolean =>
  change._tag === "Rejoin" &&
  change.wire.from === wire.from &&
  samePort(change.wire.port, wire.port);
