/**
 * The floor, drawn in the page (docs/design/plugins.md, "The floor becomes a
 * view"): one project's region, its blocks and each task token at its block.
 * The positions come from `projectFloor`, which the page does not compute.
 * The HUD beside it is the plugin host's views (`plugin/hud.ts`).
 */
import { useAtomValue } from "@effect/atom-react";
import { Effect, Stream } from "effect";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { FactoryBox } from "foreman/factory-view";
import { projectFloor, type ProjectFloor } from "foreman/floor-view";
import { UiRpc } from "./rpc.ts";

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
  return <ProjectFloorView box={box} />;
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
  return <RegionView floor={projectFloor(box, pipeline.value.drawing)} />;
};

/** The region, with its blocks at their drawn rectangles and tokens at their block's centre. */
const RegionView = ({ floor }: { readonly floor: ProjectFloor }) => {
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
          </div>
        ),
      )}
    </div>
  );
};
