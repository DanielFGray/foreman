// @vitest-environment happy-dom
/** What the page keeps and lets go when the floor changes under it. */
import { afterEach, beforeEach, expect, test, vi } from "@effect/vitest";
import { Option } from "effect";
import type { FactoryToken } from "foreman/factory-view";
import type { Camera } from "./camera.ts";
import { drawFloor } from "./draw.ts";
import { box, factory, pipeline, token } from "./fixture.ts";
import { floorOf } from "./floor-state.ts";

beforeEach(() => {
  vi.useFakeTimers();
  // happy-dom lays nothing out, so the pane says how large it is.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(4000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(4000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const floorWith = (...tokens: ReadonlyArray<FactoryToken>) => {
  const shop = box("shop", tokens);
  return floorOf(factory(shop), shop, pipeline("shop").drawing);
};

const open = () => {
  const running = new Set<string>();
  const picked: Array<string> = [];
  const started: Array<string> = [];
  let camera = Option.none<Camera>();
  const floor = drawFloor(document.body, {
    terminal: (address) => {
      running.add(address);
      started.push(address);
      return { element: document.createElement("div"), dispose: () => running.delete(address) };
    },
    pick: (project) => picked.push(project),
    camera: { read: () => camera, write: (next) => (camera = Option.some(next)) },
  });
  return { floor, running, started, picked, camera: () => camera };
};

test("a terminal runs through changes of the floor, and stops when its task leaves", () => {
  const { floor, running, started } = open();
  floor.floor(
    floorWith(token("a1", "author", "running", "t1"), token("l1", "land", "running", "t2")),
  );
  expect([...running]).toEqual(["t1", "t2"]);
  const card = document.querySelector(".floor-card");
  floor.floor(floorWith(token("a1", "land", "running", "t1"), token("q1", "queue")));
  expect([...running]).toEqual(["t1"]);
  expect(document.querySelector(".floor-card")).toBe(card);
  expect(started).toEqual(["t1", "t2"]);
  floor.dispose();
  expect(running.size).toBe(0);
  expect(document.body.childElementCount).toBe(0);
});

test("a terminal stops once the camera rests far off", () => {
  const { floor, running, camera } = open();
  floor.floor(floorWith(token("a1", "author", "running", "t1")));
  const out = document.querySelector<HTMLButtonElement>('button[title="Zoom out"]');
  for (let i = 0; i < 8; i++) out?.click();
  expect([...running]).toEqual(["t1"]);
  vi.advanceTimersByTime(1000);
  expect(running.size).toBe(0);
  expect(Option.exists(camera(), ({ zoom }) => zoom < 0.2)).toBe(true);
});

test("a click gives a terminal the keyboard, and a drag that starts on it does not", () => {
  const { floor, camera } = open();
  floor.floor(floorWith(token("a1", "author", "running", "t1")));
  const input = document.createElement("textarea");
  document.querySelector(".floor-screen > div")?.append(input);
  const press = (...moves: ReadonlyArray<number>) => {
    const fire = (name: string, x: number) => {
      const at = { bubbles: true, cancelable: true, clientX: x, clientY: 0, pointerId: 1 };
      input.dispatchEvent(new PointerEvent(`pointer${name}`, { ...at, pointerType: "mouse" }));
      input.dispatchEvent(new MouseEvent(`mouse${name}`, at));
    };
    fire("down", 0);
    for (const x of moves) fire("move", x);
    fire("up", moves.at(-1) ?? 0);
    input.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  };
  press(20, 40);
  expect(document.activeElement).not.toBe(input);
  expect(Option.isSome(camera())).toBe(true);
  press();
  expect(document.activeElement).toBe(input);
});

test("a click on a block lists all its tasks, and the list follows the floor", () => {
  const { floor } = open();
  const waiting = (count: number) =>
    floorWith(...Array.from({ length: count }, (_, i) => token(`q${i}`, "queue")));
  floor.floor(waiting(5));
  expect(document.querySelectorAll('[data-block="queue"] .floor-task').length).toBe(3);
  document.querySelector<HTMLButtonElement>('[data-block="queue"] .floor-roof')?.click();
  expect(document.querySelectorAll(".floor-list li").length).toBe(5);
  floor.floor(waiting(7));
  expect(document.querySelectorAll(".floor-list li").length).toBe(7);
});

test("the picker names the shown project first when foreman does not know it", () => {
  const { floor, picked } = open();
  floor.projects(["shop", "site"], "gone");
  const picker = document.querySelector<HTMLSelectElement>(".floor-picker");
  expect([...(picker?.options ?? [])].map(({ value }) => value)).toEqual(["gone", "shop", "site"]);
  if (picker !== null) picker.value = "site";
  picker?.dispatchEvent(new Event("change"));
  expect(picked).toEqual(["site"]);
});
