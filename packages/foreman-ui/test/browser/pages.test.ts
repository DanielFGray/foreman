/**
 * Browser Mode checks against the real UI server Layer: the project list and
 * the disconnected banner. Vitest serves the React page; the UI
 * server Layer provides the contract over WebSocket (docs/web-ui.md, Tests).
 * A missing Chromium fails this gate.
 */
import { RegistryProvider } from "@effect/atom-react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";
import { App } from "../../src/App.tsx";
import { pageInputsAtom } from "../../src/rpc.ts";
import "../../src/styles.css";

let root: Root | undefined;
let uiPort = 0;

beforeAll(async () => {
  uiPort = await commands.startUiServer(location.origin);
});

afterAll(async () => {
  await commands.stopUiServer();
});

/** Mounts the page, connected to the fixture UI server. */
const mountPage = (reload: () => void = () => {}) => {
  const host = document.createElement("div");
  host.id = "root";
  document.body.replaceChildren(host);
  root = createRoot(host);
  const inputs = {
    rpcUrl: `ws://127.0.0.1:${uiPort}/rpc`,
    pluginUrl: "ws://127.0.0.1:1/rpc",
    termUrl: "ws://127.0.0.1:1/term",
    reload,
  };
  root.render(
    createElement(
      RegistryProvider,
      { initialValues: [[pageInputsAtom, inputs]] },
      createElement(App),
    ),
  );
};

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

describe("foreman-ui pages", () => {
  it("lists projects", async () => {
    mountPage();
    await expect.element(page.getByTestId("project-list")).toBeInTheDocument();
    await expect.element(page.getByTestId("project-amux")).toBeInTheDocument();
    await expect.element(page.getByTestId("project-foreman")).toBeInTheDocument();
  });

  it("shows disconnected while the server is down, then reloads once it is back", async () => {
    let reloads = 0;
    mountPage(() => {
      reloads += 1;
    });
    await expect.element(page.getByTestId("project-list")).toBeInTheDocument();

    await commands.stopUiServer();
    await expect.element(page.getByTestId("disconnected")).toBeInTheDocument();

    // Several one-second retries fail while the server is down: the banner
    // stays and no reload happens.
    // fixed wait: the server is down and nothing marks a retry that failed; a late banner only weakens the check.
    await new Promise((ready) => setTimeout(ready, 2_500));
    await expect.element(page.getByTestId("disconnected")).toBeInTheDocument();
    expect(reloads).toBe(0);

    await commands.startUiServer(location.origin, uiPort);
    // A retry runs each second; the poll ends at the first reload, and its limit is only a hang guard.
    await expect.poll(() => reloads, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  });
});
