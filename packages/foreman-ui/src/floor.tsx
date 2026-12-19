/**
 * The floor, drawn in the page (docs/design/plugins.md, "The floor becomes a
 * view"): one project's region, its blocks and each task token at its block.
 * The positions come from `projectFloor`, which the page does not compute.
 * Above the region: each stage's and each slot's stall (`stalls.ts`), and the
 * production strip of the last day. The HUD beside it is the plugin host's
 * views (`plugin/hud.ts`).
 */
import { useAtomValue } from "@effect/atom-react";
import { Effect, Stream } from "effect";
import { useEffect, useRef } from "react";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { FactoryBox, SlotView, StageStalls } from "foreman/factory-view";
import type { Rate, Throughput } from "foreman/production-view";
import { projectFloor, stallText, type ProjectFloor } from "foreman/floor-view";
import { UiRpc, pageInputsAtom } from "./rpc.ts";
import { terminalCard } from "./terminal-card.ts";

/** A terminal's live card, drawn under its token; it closes its stream when it leaves the floor. */
const LiveCard = ({ address }: { readonly address: string }) => {
  const ref = useRef<HTMLDivElement>(null);
  const inputs = useAtomValue(pageInputsAtom);
  useEffect(() => {
    const container = ref.current;
    if (container === null) return;
    const card = terminalCard(address, inputs.termUrl);
    container.replaceChildren(card.element);
    return card.dispose;
  }, [address, inputs.termUrl]);
  return <div ref={ref} className="floor-card" data-testid="floor-card" />;
};

/** Every registered project's box, from the Factory stream. */
const factoryAtom = UiRpc.runtime.atom(
  Stream.unwrap(UiRpc.use((client) => Effect.sync(() => client("Factory", void 0 as never)))),
);

/** One project's pipeline drawing, from the Pipeline stream. */
const pipelineAtom = Atom.family((project: string) =>
  UiRpc.runtime.atom(
    Stream.unwrap(
      UiRpc.use((client) =>
        Effect.sync(() => client("Pipeline", { project, flow: "across" as const })),
      ),
    ),
  ),
);

/** The project the page draws: the one named by `?project=`, else the first box. */
export const Floor = ({ project }: { readonly project: string | null }) => {
  const factory = useAtomValue(factoryAtom);
  if (AsyncResult.isFailure(factory))
    return <p data-testid="floor-error">Could not read the floor.</p>;
  if (!AsyncResult.isSuccess(factory)) {
    return (
      <p data-testid="floor-loading" className="muted">
        Connecting…
      </p>
    );
  }
  const boxes = factory.value.boxes;
  const box = boxes.find((one) => one.project === project) ?? boxes[0];
  if (box === undefined) return <p data-testid="floor-empty">No project on the floor.</p>;
  return (
    <>
      <SlotStrip slots={factory.value.slotStalls} />
      <ProjectFloorView box={box} />
    </>
  );
};

const ProjectFloorView = ({ box }: { readonly box: FactoryBox }) => {
  const pipeline = useAtomValue(pipelineAtom(box.project));
  if (!AsyncResult.isSuccess(pipeline)) {
    return (
      <p data-testid="floor-loading" className="muted">
        Drawing {box.project}…
      </p>
    );
  }
  const terminals = new Map(
    box.tokens.flatMap((token) =>
      token.terminal === null ? [] : [[token.key, token.terminal] as const],
    ),
  );
  return (
    <>
      <StageStrip stalls={box.stalls} />
      <ProductionStrip project={box.project} />
      <RegionView floor={projectFloor(box, pipeline.value.drawing)} terminals={terminals} />
    </>
  );
};

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const StageStrip = ({ stalls }: { readonly stalls: StageStalls }) => (
  <ul className="floor-stalls" data-testid="floor-stalls">
    {Object.entries(stalls).map(([stage, stall]) => (
      <li
        key={stage}
        className={`stall-${stall._tag}`}
        data-testid="floor-stall"
        data-stage={stage}
      >
        <strong>{stage}</strong> {stallText(stall, clock)}
      </li>
    ))}
  </ul>
);

const SlotStrip = ({ slots }: { readonly slots: ReadonlyArray<SlotView> }) => (
  <ul className="floor-stalls" data-testid="floor-slots">
    {slots.map((slot, index) => (
      <li key={index} className={`stall-${slot.stall._tag}`} data-testid="floor-slot">
        <strong>slot {index + 1}</strong> {slot.task ?? stallText(slot.stall, clock)}
      </li>
    ))}
  </ul>
);

/** The last day's production of one project, refreshed each minute. */
const productionAtom = Atom.family((project: string) =>
  UiRpc.query("Production", { range: "24h", launcher: "all", project }).pipe(
    Atom.withRefresh("1 minute"),
  ),
);

const THROUGHPUT: ReadonlyArray<readonly [keyof Throughput, string]> = [
  ["landings", "landings"],
  ["authorRuns", "author runs"],
  ["reviewReturns", "review returns"],
];

const ProductionStrip = ({ project }: { readonly project: string }) => {
  const production = useAtomValue(productionAtom(project));
  if (!AsyncResult.isSuccess(production)) return null;
  return (
    <ul className="floor-production" data-testid="floor-production">
      {THROUGHPUT.map(([key, name]) => (
        <li key={key} data-testid="floor-rate" data-rate={key}>
          <span>{name}</span> <Sparkline rate={production.value.throughput[key]} />{" "}
          <strong>{production.value.throughput[key].perHour.toFixed(1)}/h</strong>
        </li>
      ))}
    </ul>
  );
};

/** A rate's per-hour line over the range, oldest at the left. */
const Sparkline = ({ rate }: { readonly rate: Rate }) => {
  const width = 120;
  const height = 20;
  const top = Math.max(1, ...rate.series);
  const step = width / Math.max(1, rate.series.length - 1);
  const points = rate.series
    .map((value, index) => `${index * step},${height - (value / top) * height}`)
    .join(" ");
  return (
    <svg className="sparkline" width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
};

/** The region, with its blocks at their drawn rectangles and tokens at their block's centre. */
const RegionView = ({
  floor,
  terminals,
}: {
  readonly floor: ProjectFloor;
  /** The hc terminal of each token that has a live agent, by the token's key. */
  readonly terminals: ReadonlyMap<string, string>;
}) => {
  const origin = { x: floor.region.x, y: floor.region.y };
  return (
    <div
      className="floor"
      data-testid="floor"
      data-project={floor.project}
      style={{ width: floor.region.w, height: floor.region.h }}
    >
      {floor.blocks.map((block) => (
        <div
          key={block.id}
          className="floor-block"
          data-testid="floor-block"
          data-kind={block.kind}
          style={{
            left: block.rect.x - origin.x,
            top: block.rect.y - origin.y,
            width: block.rect.w,
            height: block.rect.h,
          }}
        >
          {block.kind}
        </div>
      ))}
      {floor.tokens.flatMap((token) =>
        token.at === null ? (
          []
        ) : (
          <div
            key={token.key}
            className={`floor-token state-${token.state}`}
            data-testid="floor-token"
            style={{ left: token.at.x - origin.x, top: token.at.y - origin.y }}
          >
            {token.label}
            {terminals.has(token.key) ? (
              <LiveCard address={terminals.get(token.key) ?? ""} />
            ) : null}
          </div>
        ),
      )}
    </div>
  );
};
