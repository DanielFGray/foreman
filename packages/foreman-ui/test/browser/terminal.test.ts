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

/** Resolves with the socket's close event, or rejects after the hang guard. */
const closeOf = (socket: WebSocket) =>
  new Promise<CloseEvent>((resolve, reject) => {
    socket.addEventListener("close", resolve);
    setTimeout(() => reject(new Error("the socket stayed open")), 15000);
  });

describe("the /term stream's end", () => {
  it("closes the socket for an address hc does not name", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${uiPort}/term?t=nosuch`);
    await closeOf(socket);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it("closes the socket when its terminal ends", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${uiPort}/term?t=${address}`);
    socket.binaryType = "arraybuffer";
    await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.OPEN), { timeout: 15000 });
    const closed = closeOf(socket);
    await commands.stopTerminal(address);
    await closed;
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });
});
