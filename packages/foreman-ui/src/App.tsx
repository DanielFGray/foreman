/**
 * The status page (docs/web-ui.md): the disconnect banner, the wait for the
 * first reading, and the dashboard over the newest reading. `#floor` shows the
 * floor of one project beside the HUD the plugin host serves.
 */
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Dashboard } from "./dashboard.tsx";
import { Floor } from "./floor.tsx";
import { startHud } from "./plugin/hud.ts";
import { termUrl, terminalCard } from "./terminal-card.ts";
import { connectionAtom, pageInputsAtom, readingsAtom } from "./rpc.ts";

const hash = () => globalThis.location.hash;
const subscribeHash = (notify: () => void) => {
  globalThis.addEventListener("hashchange", notify);
  return () => globalThis.removeEventListener("hashchange", notify);
};

export const App = () => {
  const connection = useAtomValue(connectionAtom);
  const readings = useAtomValue(readingsAtom);
  const route = useSyncExternalStore(subscribeHash, hash);
  return (
    <>
      {connection === "disconnected" ? (
        <div className="banner" data-testid="disconnected" role="status">
          Disconnected from foreman. Retrying each second…
        </div>
      ) : null}
      {route.startsWith("#floor") ? (
        <FloorPage project={new URLSearchParams(route.slice("#floor".length + 1)).get("project")} />
      ) : AsyncResult.isSuccess(readings) ? (
        <Dashboard reading={readings.value} />
      ) : AsyncResult.isFailure(readings) ? (
        <div className="app">
          <p data-testid="readings-error">Could not read the fleet.</p>
        </div>
      ) : (
        <div className="app">
          <p data-testid="readings-loading" className="muted">
            Connecting…
          </p>
        </div>
      )}
    </>
  );
};

const FloorPage = ({ project }: { readonly project: string | null }) => (
  <div className="floor-page">
    <Floor project={project} />
    <Hud />
  </div>
);

/** The HUD column. The plugin host's panels are DOM this component's effect owns, so React does not render them. */
const Hud = () => {
  const ref = useRef<HTMLDivElement>(null);
  const inputs = useAtomValue(pageInputsAtom);
  useEffect(() => {
    const container = ref.current;
    if (container === null) return;
    return startHud(container, inputs.pluginUrl, (address) =>
      terminalCard(address, termUrl(globalThis.location)),
    );
  }, [inputs.pluginUrl]);
  return <div ref={ref} className="hud" data-testid="hud" />;
};
