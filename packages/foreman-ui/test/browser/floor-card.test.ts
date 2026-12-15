/**
 * A task on the floor with a live terminal: its token draws the terminal's
 * card, and the card shows the terminal's output. Runs under `foreman
 * test-run`, so the terminal lives in an isolated hc core.
 */
import { RegistryProvider } from "@effect/atom-react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";
import { App } from "../../src/App.tsx";
import { pageInputsAtom } from "../../src/rpc.ts";
import "../../src/styles.css";

let root: Root | undefined;
let uiPort = 0;
let address = "";

beforeAll(async () => {
  address = await commands.startTerminal("echo floor-card-probe; while true; do sleep 1; done");
  uiPort = await commands.startUiServer(location.origin, undefined, address);
});

afterAll(async () => {
  await commands.stopUiServer();
  await commands.stopTerminal(address);
});

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  location.hash = "";
});

describe("the floor's live card", () => {
  it("draws a card inside the token of a task whose terminal is live", async () => {
    location.hash = "#floor?project=amux";
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    root = createRoot(host);
    const inputs = {
      rpcUrl: `ws://127.0.0.1:${uiPort}/rpc`,
      pluginUrl: "ws://127.0.0.1:1/rpc",
      reload: () => {},
    };
    root.render(
      createElement(
        RegistryProvider,
        { initialValues: [[pageInputsAtom, inputs]] },
        createElement(App),
      ),
    );
    await expect.element(page.getByTestId("floor-token").first()).toBeInTheDocument();
    await vi.waitFor(
      () => {
        const card = document.querySelector<HTMLElement>('[data-testid="floor-card"]');
        expect(card).not.toBeNull();
        expect(card?.closest('[data-testid="floor-token"]')).not.toBeNull();
        expect(card?.querySelector(`[data-terminal="${address}"] .xterm`)).not.toBeNull();
      },
      { timeout: 15000 },
    );
  });
});
