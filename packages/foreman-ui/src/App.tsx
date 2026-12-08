/**
 * The status page (docs/web-ui.md): the disconnect banner, the wait for the
 * first reading, and the dashboard over the newest reading.
 */
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Dashboard } from "./dashboard.tsx";
import { connectionAtom, readingsAtom } from "./rpc.ts";

export const App = () => {
  const connection = useAtomValue(connectionAtom);
  const readings = useAtomValue(readingsAtom);
  return (
    <>
      {connection === "disconnected" ? (
        <div className="banner" data-testid="disconnected" role="status">
          Disconnected from foreman. Retrying each second…
        </div>
      ) : null}
      {AsyncResult.isSuccess(readings) ? (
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
