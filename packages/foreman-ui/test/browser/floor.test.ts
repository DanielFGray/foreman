/**
 * The floor page against the fixture UI server: the registered project's
 * region draws its blocks from the TypeScript floor view, and the page
 * stays up while no plugin host is running (the HUD waits).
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

afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  location.hash = "";
});

const mountFloor = (project: string) => {
  location.hash = `#floor?project=${project}`;
  const host = document.createElement("div");
  host.id = "root";
  document.body.replaceChildren(host);
  root = createRoot(host);
  const inputs = {
    rpcUrl: `ws://127.0.0.1:${uiPort}/rpc`,
    pluginUrl: "ws://127.0.0.1:1/rpc",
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

describe("the floor page", () => {
  it("draws one project's region with a block for each drawn block", async () => {
    mountFloor("amux");
    await expect.element(page.getByTestId("floor")).toHaveAttribute("data-project", "amux");
    await expect.element(page.getByTestId("floor-block").first()).toBeInTheDocument();
    await expect.element(page.getByTestId("hud")).toBeInTheDocument();
  });

  it("says why each of the five stages and each slot stands still, and draws the day's production", async () => {
    mountFloor("amux");
    const STAGES = ["queue", "author", "review", "proof", "landing"];
    const stall = (stage: string) => page.getByTestId("floor-stall").nth(STAGES.indexOf(stage));
    await expect.element(stall("landing")).toBeInTheDocument();
    expect(
      page
        .getByTestId("floor-stall")
        .elements()
        .map((element) => element.getAttribute("data-stage")),
    ).toEqual(STAGES);
    // The return is the reader's local clock time.
    expect(stall("author").element().textContent).toMatch(
      /^author no power: openai subscription, back \d/,
    );
    await expect.element(stall("queue")).toHaveTextContent("queue output full: waits on author");
    await expect.element(stall("landing")).toHaveTextContent("landing no input");
    expect(page.getByTestId("floor-slot").first().element().textContent).toMatch(
      /^slot 1 no power: openai subscription, back \d/,
    );
    await expect.element(page.getByTestId("floor-rate").first()).toBeInTheDocument();
    expect(
      page
        .getByTestId("floor-rate")
        .elements()
        .map((element) => element.getAttribute("data-rate")),
    ).toEqual(["landings", "authorRuns", "reviewReturns"]);
    expect(page.getByTestId("floor-rate").nth(1).element().textContent).toMatch(
      /^author runs\s+\d+\.\d\/h$/,
    );
  });
});
