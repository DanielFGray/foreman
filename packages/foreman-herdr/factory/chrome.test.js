import { describe, expect, test } from "bun:test";
import {
  answersNeedsYou,
  clockText,
  fleetChip,
  needsYouChip,
  whereText,
  panelCommands,
  panelSync,
  panelToggles,
  showFloorCommands,
  slotsChip,
  updateReady,
  windowButtons,
} from "./chrome.js";

const HUD = {
  dispatcher: { state: "running" },
  running: 2,
  slots: 4,
  alerts: 1,
  taskTerminals: ["t7"],
  availableMemory: null,
  machine: null,
};

describe("fleetChip", () => {
  test("names the dispatcher's state", () => {
    expect(fleetChip(HUD, "live")).toMatchObject({ text: "running", tone: "working" });
    expect(fleetChip({ ...HUD, dispatcher: { state: "paused" } }, "live").text).toBe("paused");
    expect(fleetChip({ ...HUD, dispatcher: { state: "draining" } }, "live").text).toBe("draining");
  });

  test("a failed dispatcher shows its reason in the tooltip", () => {
    const chip = fleetChip({ ...HUD, dispatcher: { state: "failed", detail: "disk full" } }, "live");
    expect(chip).toMatchObject({ text: "failed", tone: "blocked" });
    expect(chip.tip).toContain("disk full");
  });

  test("no dispatcher, a lost server and no reading yet each say so, whatever the last value was", () => {
    expect(fleetChip({ ...HUD, dispatcher: null }, "live").text).toBe("no dispatcher");
    const lost = fleetChip(HUD, "lost: connection refused");
    expect(lost).toMatchObject({ text: "offline", tone: "blocked" });
    expect(lost.tip).toContain("connection refused");
    expect(fleetChip(HUD, "connecting").text).toBe("connecting");
    expect(fleetChip(null, "live").text).toBe("waiting");
  });
});

describe("needsYouChip", () => {
  test("adds foreman's alerts to the agents that wait, and says each in the tooltip", () => {
    const chip = needsYouChip(HUD, 2);
    expect(chip).toMatchObject({ count: 3, text: "3 need you" });
    expect(chip.tip).toBe("1 from foreman, 2 agents wait for an answer. Click to show them on the floor.");
  });

  test("with nothing waiting the tooltip says so", () => {
    expect(needsYouChip({ ...HUD, alerts: 0 }, 0)).toMatchObject({
      count: 0,
      tip: "Nothing waits on you.",
    });
  });
});

describe("slotsChip", () => {
  test("gives running agents against slots", () => {
    expect(slotsChip(HUD).text).toBe("2 running / 4 slots");
  });
});

describe("showFloorCommands", () => {
  const layout = (hidden) => ({
    id: "root",
    children: [
      { id: "bar", content: { mod: "factory", props: { part: "bar" } }, hidden: true },
      { id: "factory", content: { mod: "factory" }, hidden },
    ],
  });

  test("shows the floor's block while the layout hides it, and only then", () => {
    expect(showFloorCommands(layout(true))).toEqual([["layout.show", { id: "factory" }]]);
    expect(showFloorCommands(layout(false))).toEqual([]);
    expect(showFloorCommands({ id: "root", children: [] })).toEqual([]);
  });

  test("shows each hidden node above the floor too, outermost first", () => {
    const nested = {
      id: "root",
      children: [
        {
          id: "factory-split",
          hidden: true,
          children: [
            {
              id: "factory-row",
              children: [{ id: "factory", content: { mod: "factory" }, hidden: true }],
            },
          ],
        },
      ],
    };
    expect(showFloorCommands(nested)).toEqual([
      ["layout.show", { id: "factory-split" }],
      ["layout.show", { id: "factory" }],
    ]);
  });
});

describe("answersNeedsYou", () => {
  const now = 1_000_000;

  test("answers a fresh stamp once", () => {
    expect(answersNeedsYou(now - 2000, 0, now)).toBe(true);
    expect(answersNeedsYou(now - 2000, now - 2000, now)).toBe(false);
  });

  test("a floor the click first showed still answers it; a stamp kept from long ago is not answered", () => {
    expect(answersNeedsYou(now - 9000, 0, now)).toBe(true);
    expect(answersNeedsYou(now - 60_000, 0, now)).toBe(false);
    expect(answersNeedsYou(undefined, 0, now)).toBe(false);
  });
});

describe("windowButtons", () => {
  test("shows none where the system draws the window buttons", () => {
    expect(windowButtons({ buttons: false, maximized: false })).toEqual([]);
    expect(windowButtons(null)).toEqual([]);
  });

  test("shows minimize, maximize and close with their commands", () => {
    const buttons = windowButtons({ buttons: true, maximized: false });
    expect(buttons.map((b) => b.command)).toEqual([
      "window.minimize",
      "window.maximize",
      "window.close",
    ]);
    expect(buttons[1].tip).toBe("Maximize");
  });

  test("offers restore while maximized", () => {
    expect(windowButtons({ buttons: true, maximized: true })[1].tip).toBe("Restore");
  });
});

describe("panelToggles", () => {
  const root = (hidden, active) => ({
    id: "root",
    children: [{ id: "panel", hidden, children: [{ id: "panel-body", active }] }],
  });

  test("has none when the layout has no panel block", () => {
    expect(panelToggles({ id: "root", children: [] }, ["files", "changes"])).toEqual([]);
  });

  test("marks the shown panel and keeps only the enabled ones", () => {
    expect(panelToggles(root(false, "changes"), ["files", "changes"])).toEqual([
      { id: "files", label: "Files", on: false },
      { id: "changes", label: "Changes", on: true },
    ]);
    expect(panelToggles(root(false, "files"), ["files"])).toEqual([
      { id: "files", label: "Files", on: true },
    ]);
  });

  test("marks nothing while the panel is hidden", () => {
    expect(panelToggles(root(true, "files"), ["files"])[0].on).toBe(false);
  });
});

describe("panelCommands", () => {
  test("shows a panel by selecting it, hides with none", () => {
    expect(panelCommands("files")).toEqual([
      ["layout.select", { stack: "panel-body", child: "files" }],
      ["layout.show", { id: "panel" }],
    ]);
    expect(panelCommands(null)).toEqual([["layout.hide", { id: "panel" }]]);
  });
});

describe("panelSync", () => {
  const start = { space: undefined, pending: null };
  const on = ["files", "changes"];

  test("the first space only saves what the layout shows", () => {
    const step = panelSync(start, "s1", "files", undefined, on, 0);
    expect(step.apply).toBeUndefined();
    expect(step.save).toBe("files");
    expect(step.state.space).toBe("s1");
  });

  test("a switch applies the new space's saved panel and saves nothing until it shows", () => {
    const first = panelSync(start, "s1", "files", undefined, on, 0).state;
    const step = panelSync(first, "s2", "files", "changes", on, 10);
    expect(step.apply).toBe("changes");
    expect(step.save).toBeUndefined();
    const waiting = panelSync(step.state, "s2", "files", "changes", on, 500);
    expect(waiting.apply).toBeUndefined();
    expect(waiting.save).toBeUndefined();
    const done = panelSync(waiting.state, "s2", "changes", "changes", on, 600);
    expect(done.save).toBe("changes");
  });

  test("a switch to a space with nothing saved hides the panel", () => {
    const first = panelSync(start, "s1", "files", undefined, on, 0).state;
    expect(panelSync(first, "s2", "files", undefined, on, 1).apply).toBeNull();
  });

  test("a pending change that never shows stops holding saves after a second", () => {
    const first = panelSync(start, "s1", "files", undefined, on, 0).state;
    const step = panelSync(first, "s2", "files", "changes", on, 10);
    expect(panelSync(step.state, "s2", "files", "changes", on, 2000).save).toBe("files");
  });

  test("keeps a saved panel the layout cannot offer", () => {
    const first = panelSync(start, "s1", "files", undefined, on, 0).state;
    expect(panelSync(first, "s1", null, "git", on, 5).save).toBeUndefined();
  });
});

describe("updateReady", () => {
  const update = (extra) => ({
    app: { ready: null, available: null, downloading: false, ...extra },
    mode: "auto",
  });

  test("is true for a staged or a downloadable release", () => {
    expect(updateReady(update({ ready: "1.2" }))).toBe(true);
    expect(updateReady(update({ available: "1.2" }))).toBe(true);
  });

  test("is false while an automatic download runs, and with nothing", () => {
    expect(updateReady(update({ available: "1.2", downloading: true }))).toBe(false);
    expect(updateReady(update({}))).toBe(false);
  });
});

describe("whereText", () => {
  test("the machine, else this computer, then the branch when there is one", () => {
    expect(whereText({ machine: "build-box", branch: "main" })).toBe("build-box · main");
    expect(whereText({ branch: "develop" })).toBe("This computer · develop");
    expect(whereText(undefined)).toBe("This computer");
  });
});

describe("clockText", () => {
  test("gives hours and minutes with two digits", () => {
    expect(clockText(new Date(2026, 0, 2, 3, 4))).toBe("03:04");
  });
});
