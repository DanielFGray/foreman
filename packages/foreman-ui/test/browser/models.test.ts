/**
 * The Models page against the real UI server Layer. Each test's drop writes
 * the fixture store's ladder, and the next test starts from what it left, so
 * this file has its own server and its tests run in order.
 *
 * The fixture ladder: Level 1 holds cheap and sonnet, Level 2 strong, and sol
 * is disabled between them; opus reviews.
 */
import { RegistryProvider } from "@effect/atom-react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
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
});

const mountModels = async () => {
  history.replaceState(null, "", "/models");
  const host = document.createElement("div");
  host.id = "root";
  document.body.replaceChildren(host);
  root = createRoot(host);
  const inputs = { rpcUrl: `ws://127.0.0.1:${uiPort}/rpc`, reload: () => {} };
  root.render(
    createElement(
      RegistryProvider,
      { initialValues: [[pageInputsAtom, inputs]] },
      createElement(App),
    ),
  );
  await expect.element(page.getByTestId("models-board")).toBeInTheDocument();
};

/** The rung names of each level row, top down. */
const levels = () =>
  [...document.querySelectorAll('[data-zone^="level:"]')].map((row) =>
    [...row.querySelectorAll(".board-card-name")].map((name) => name.textContent),
  );

const card = (key: string) => page.getByTestId(`card-${key}`);
/** A card's text. The text matcher of `expect.element` takes only the whole text. */
const textOf = (key: string) => () => card(key).element().textContent;
/** Taps a card on its name, clear of the controls inside it. */
const pick = (rung: string) => card(`rung:${rung}`).getByText(rung, { exact: true }).click();
const zone = (id: string) => page.getByTestId(`zone-${id}`);
/** Taps a row on its label, clear of the cards and controls inside it. */
const place = (id: string) => zone(id).getByRole("heading", { level: 2 }).click();

describe("the Models page", () => {
  it("drags a rung into the gap between two levels, giving it a level of its own", async () => {
    await mountModels();
    expect(levels()).toEqual([["cheap", "sonnet"], ["strong"]]);
    await userEvent.dragAndDrop(card("rung:cheap"), zone("gap:1"));
    await expect.poll(levels).toEqual([["sonnet"], ["cheap"], ["strong"]]);
  });

  it("enables a disabled rung picked from Available and tapped onto a level", async () => {
    await mountModels();
    // The level the last row holds, as the ladder numbers it after the move.
    const top = [...document.querySelectorAll('[data-zone^="level:"]')]
      .at(-1)
      ?.getAttribute("data-zone");
    expect(textOf("rung:sol")()).toContain("disabled");
    await pick("sol");
    await place(top ?? "");
    await expect.poll(levels).toEqual([["sonnet"], ["cheap"], ["sol", "strong"]]);
    await expect.poll(textOf("rung:sol")).not.toContain("disabled");
  });

  it("shows the registry's reason when a drop is refused", async () => {
    await mountModels();
    for (const rung of ["sonnet", "cheap", "strong"]) {
      await pick(rung);
      await place("available");
      await expect.element(zone("available").getByTestId(`card-rung:${rung}`)).toBeInTheDocument();
    }
    await pick("sol");
    await place("available");
    await expect
      .element(page.getByTestId("models-problem"))
      .toHaveTextContent("every rung is disabled");
    expect(levels()).toEqual([["sol"]]);
  });

  it("stacks each row's label over its cards on a phone, with no sideways scroll", async () => {
    const desktop = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(390, 844);
    try {
      await mountModels();
      const label = document.querySelector('[data-zone="reviewers"] .board-label');
      const first = document.querySelector('[data-zone="reviewers"] .board-card');
      expect(label?.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        first?.getBoundingClientRect().top ?? 0,
      );
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    } finally {
      await page.viewport(desktop.width, desktop.height);
    }
  });
});
