/**
 * A terminal card against a live hc terminal: the UI server's `/term` route
 * streams the terminal's output into the card's xterm screen. Run under
 * `foreman test-run`, so the terminal lives in an isolated hc core.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { commands } from "vitest/browser";
import { terminalCard } from "../../src/terminal-card.ts";

let uiPort = 0;
let address = "";

beforeAll(async () => {
  uiPort = await commands.startUiServer(location.origin);
  address = await commands.startTerminal("echo terminal-card-probe; while true; do sleep 1; done");
});

afterAll(async () => {
  await commands.stopTerminal(address);
  await commands.stopUiServer();
});

describe("a terminal card", () => {
  it("draws the output of a live hc terminal", async () => {
    const card = terminalCard(address, `ws://127.0.0.1:${uiPort}/term`);
    document.body.append(card.element);
    await vi.waitFor(() => expect(card.text()).toContain("terminal-card-probe"), {
      timeout: 15000,
    });
    card.dispose();
  });
});
