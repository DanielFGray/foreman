// @vitest-environment happy-dom
/** What the page asks of its plugin half, and what it says when that fails. */
import { afterEach, expect, test, vi } from "@effect/vitest";
import page from "./page.ts";

/** A socket that opens at once and keeps what the page sends. */
class FakeSocket extends EventTarget {
  static sent: Array<string> = [];
  static refuses = false;
  readyState = 0;
  constructor() {
    super();
    queueMicrotask(() => {
      this.readyState = FakeSocket.refuses ? 3 : 1;
      this.dispatchEvent(new Event(FakeSocket.refuses ? "error" : "open"));
    });
  }
  send(data: string) {
    FakeSocket.sent.push(data);
  }
  close() {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const open = (props: unknown, refuses = false) => {
  FakeSocket.sent = [];
  FakeSocket.refuses = refuses;
  vi.stubGlobal("WebSocket", FakeSocket);
  return page({
    element: document.body,
    base: "ws://127.0.0.1/panes/http/foreman-floor/",
    props,
    setProps: () => undefined,
    terminal: () => ({ element: document.createElement("div"), dispose: () => {} }),
  });
};

test.each([
  ["none at all", undefined, {}],
  ["none for the project", {}, {}],
  ["a project", { project: "shop" }, { project: "shop" }],
])("the page asks for the floor its props name: %s", async (_name, props, payload) => {
  const stop = open(props);
  await vi.waitFor(() => expect(FakeSocket.sent).toHaveLength(1));
  expect(JSON.parse(FakeSocket.sent[0] ?? "")).toMatchObject({ tag: "floor", payload });
  stop();
});

test("a floor that cannot reach its plugin says so", async () => {
  const stop = open({}, true);
  await vi.waitFor(() =>
    expect(document.querySelector(".floor-note")?.textContent).toContain(
      "the floor's plugin does not answer",
    ),
  );
  stop();
});
