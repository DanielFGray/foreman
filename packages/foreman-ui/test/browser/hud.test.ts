/**
 * The HUD against a real plugin host: the host's view mounts in the page, and
 * the page's button sends its event back, so the host's answer is drawn.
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
let pluginPort = 0;

beforeAll(async () => {
  uiPort = await commands.startUiServer(location.origin);
  pluginPort = await commands.startPluginHost(location.origin);
});

afterAll(async () => {
  await commands.stopPluginHost();
  await commands.stopUiServer();
});

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  location.hash = "";
});

const mountFloor = () => {
  location.hash = "#floor?project=amux";
  const host = document.createElement("div");
  host.id = "root";
  document.body.replaceChildren(host);
  root = createRoot(host);
  const inputs = {
    rpcUrl: `ws://127.0.0.1:${uiPort}/rpc`,
    pluginUrl: `ws://127.0.0.1:${pluginPort}/rpc`,
    termUrl: "ws://127.0.0.1:1/term",
    reload: () => {},
  };
  root.render(
    createElement(
      RegistryProvider,
      { initialValues: [[pageInputsAtom, inputs]] },
      createElement(App),
    ),
  );
};

describe("the HUD", () => {
  it("draws a plugin's view through the web renderer and sends its press back", async () => {
    mountFloor();
    const panel = page.getByText("Web HUD");
    await expect.element(panel).toBeInTheDocument();
    await expect.element(page.getByText("Web HUD presses: 0")).toBeInTheDocument();
    await page.getByRole("button", { name: "press" }).click();
    await expect.element(page.getByText("Web HUD presses: 1")).toBeInTheDocument();
  });
});
