/**
 * A live terminal card: an xterm.js screen of one hc terminal, fed by the UI
 * server's `/term` stream (`foreman/terminal-stream`). The card never types
 * into the terminal, so its keyboard input is off.
 */
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

export interface TerminalCardView {
  readonly element: HTMLElement;
  /** The screen's rows as text, for tests that check what the stream drew. */
  readonly text: () => string;
  /** Closes the stream and frees the screen. Call it when the card leaves the page. */
  readonly dispose: () => void;
}

/** The `/term` WebSocket on the page's own origin. */
export const termUrl = (location: Pick<Location, "host" | "protocol">): string =>
  `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/term`;

/**
 * A card for the terminal `address`. Its grid comes from the stream's first
 * message, so the screen sizes itself before any output arrives.
 */
export const terminalCard = (address: string, url: string): TerminalCardView => {
  const element = document.createElement("div");
  element.className = "terminal-card";
  element.dataset.terminal = address;
  // screenReaderMode puts the screen's rows in the DOM as text, for assistive technology and for tests.
  const screen = new Terminal({
    disableStdin: true,
    fontSize: 11,
    scrollback: 0,
    screenReaderMode: true,
  });
  screen.open(element);
  try {
    screen.loadAddon(new WebglAddon());
  } catch {
    // No WebGL context: xterm draws the screen with the DOM renderer.
  }
  const socket = new WebSocket(`${url}?t=${encodeURIComponent(address)}`);
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event: MessageEvent<unknown>) => {
    if (typeof event.data === "string") {
      const grid = JSON.parse(event.data) as { cols: number; rows: number };
      screen.resize(grid.cols, grid.rows);
      return;
    }
    if (event.data instanceof ArrayBuffer) screen.write(new Uint8Array(event.data));
  };
  return {
    element,
    text: () => {
      const buffer = screen.buffer.active;
      const rows: string[] = [];
      for (let row = 0; row < buffer.length; row++)
        rows.push(buffer.getLine(row)?.translateToString(true) ?? "");
      return rows.join("\n");
    },
    dispose: () => {
      socket.close();
      screen.dispose();
      element.remove();
    },
  };
};
