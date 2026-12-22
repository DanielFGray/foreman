import { vi } from "vitest";
import { dashboardAlerts } from "./dashboard-alerts.ts";
import { assert, describe, it } from "@effect/vitest";
import type { Published, PublishedPlacement, PublishedRow } from "foreman/published-schema";
import { bytesLabel, dashboardOf, STALE_MS } from "./dashboard.ts";
import { fixtureReading } from "./fixtures.ts";

const NOW = Date.parse("2026-11-13T12:00:00Z");

const row = (view: PublishedRow["view"], key: string): PublishedRow => ({
  view,
  key,
  label: key,
  detail: null,
  project: "amux",
  parent: null,
  epic: false,
  actions: [],
  queued: null,
  url: null,
  pr: null,
});

const placed = (key: string, column: PublishedPlacement["column"]): PublishedPlacement => ({
  key,
  label: key,
  project: "amux",
  parent: null,
  node: "author",
  stands: "author",
  via: null,
  state: "waiting",
  gates: [],
  column,
  stage: "author",
  handedBy: null,
  step: null,
  url: null,
  pr: null,
  terminal: null,
  startedAt: null,
  runs: [],
});

const reading = (over: Partial<Published>): Published => ({
  ...fixtureReading(),
  observedAt: new Date(NOW - 5_000).toISOString(),
  dispatcher: { state: "running" },
  ...over,
});

describe("dashboardOf", () => {
  it("puts each row in its view's section, needs-you first and quota last", () => {
    const shown = dashboardOf(
      reading({ rows: [row("working", "w"), row("attention", "a"), row("quota", "q")] }),
      NOW,
    );
    assert.deepStrictEqual(
      shown.sections.map((section) => [section.view, section.rows.map((one) => one.key)]),
      [
        ["attention", ["a"]],
        ["working", ["w"]],
        ["review", []],
        ["landed", []],
        ["quota", ["q"]],
      ],
    );
  });

  it("counts each project's placed tasks per board column, and names its problems and pause", () => {
    const base = reading({});
    const shown = dashboardOf(
      {
        ...base,
        placements: [placed("t1", "queue"), placed("t2", "queue"), placed("t3", "authoring")],
        stopped: [{ project: "amux", problems: ["no land block"] }],
        policy: { ...base.policy, projects: { amux: { paused: true } } },
      },
      NOW,
    );
    const amux = shown.projects.find((project) => project.name === "amux");
    assert.strictEqual(amux?.counts.queue, 2);
    assert.strictEqual(amux?.counts.authoring, 1);
    assert.strictEqual(amux?.counts.landed, 0);
    assert.isTrue(amux?.paused);
    assert.deepStrictEqual(amux?.problems, ["no land block"]);
    assert.isFalse(shown.projects.find((project) => project.name === "foreman")?.paused);
  });

  it("reads a running dispatcher as stale once its reading is STALE_MS old, and keeps a failure's detail", () => {
    assert.strictEqual(dashboardOf(reading({}), NOW).dispatcher.state, "running");
    const old = reading({ observedAt: new Date(NOW - STALE_MS).toISOString() });
    assert.strictEqual(dashboardOf(old, NOW).dispatcher.state, "stale");
    const failed = dashboardOf(reading({ dispatcher: { state: "failed", detail: "boom" } }), NOW);
    assert.deepStrictEqual(failed.dispatcher, { state: "failed", age: 5_000, detail: "boom" });
    assert.strictEqual(dashboardOf(reading({ dispatcher: null }), NOW).dispatcher.state, "none");
    assert.strictEqual(
      dashboardOf(reading({ observedAt: null }), NOW).dispatcher.state,
      "starting",
    );
  });

  it("sums the tasks' memory beside the free memory", () => {
    const task = (key: string): NonNullable<Published["power"]>["tasks"][number] => ({
      task: key,
      project: "amux",
      pss: 1024 ** 3,
      cpu: null,
    });
    const power: NonNullable<Published["power"]> = {
      machine: { total: 16 * 1024 ** 3, psi: null, load: null, cpu: null, cpuHistory: [] },
      terminals: [],
      projects: [],
      tasks: [task("a"), task("b")],
      leftovers: [],
      history: [],
      kills: null,
    };
    const shown = dashboardOf(reading({ availableMemory: 8 * 1024 ** 3, power }), NOW);
    assert.deepStrictEqual(shown.memory, { free: 8 * 1024 ** 3, agents: 2 * 1024 ** 3 });
    assert.strictEqual(dashboardOf(reading({ availableMemory: null }), NOW).memory, null);
    assert.strictEqual(bytesLabel(7.8 * 1024 ** 3), "7.8G");
    assert.strictEqual(bytesLabel(700 * 1024 ** 2), "700M");
  });
});

describe("Landed alerts", () => {
  it("baselines each connection after startup and consumes muted arrivals", () => {
    const posted: string[] = [];
    const connect = () =>
      dashboardAlerts((item, options) => posted.push(item.key + ":" + options.sounds));
    const frame = (keys: string[], notifications = true, sounds = false) => ({
      ...reading({ rows: keys.map((key) => row("landed", key)) }),
      alerts: { notifications, sounds },
    });
    const receive = connect();
    receive({ ...frame([]), observedAt: null });
    receive(frame(["a"]));
    receive(frame(["a", "b", "b"]));
    receive(frame(["b", "a"]));
    receive(frame(["a", "b", "c"], false));
    receive(frame(["a", "b", "c"]));
    const reconnect = connect();
    reconnect(frame(["a", "b", "c"]));
    reconnect(frame(["a", "b", "c", "d"], true, true));
    assert.deepStrictEqual(posted, ["b:false", "d:true"]);
  });
});

it("posts a silent notification and handles sound alone without permission", () => {
  const notices: Array<[string, NotificationOptions]> = [];
  let tones = 0;
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(title: string, options: NotificationOptions) {
        notices.push([title, options]);
      }
    },
  );
  vi.stubGlobal(
    "AudioContext",
    class {
      constructor() {
        tones++;
        throw new Error("audio unavailable");
      }
    },
  );
  try {
    const receive = dashboardAlerts();
    const frame = (key: string, notifications: boolean) => ({
      ...reading({ rows: [row("landed", key)] }),
      alerts: { notifications, sounds: !notifications },
    });
    receive(frame("old", true));
    receive(frame("sound", false));
    receive(frame("new", true));
    receive(frame("new", true));
    const idle = (reason: string, detail: string) => ({
      ...frame("new", true),
      rows: [row("landed", "new"), { ...row("attention", "idle"), label: reason, detail }],
    });
    receive(idle("fleet idle  queue empty", "queue work"));
    receive(idle("fleet idle  queue empty", "queue work · idle 11m"));
    receive(idle("fleet idle  nothing startable", "1 queued"));
    receive(frame("new", true));
    receive(idle("fleet idle  queue empty", "queue work"));
    assert.strictEqual(tones, 1);
    assert.deepStrictEqual(notices, [
      ["Landed new", { body: "new", tag: "foreman-landed-new", silent: true }],
      ["fleet idle  queue empty", { body: "queue work", tag: "foreman-idle", silent: true }],
      ["fleet idle  nothing startable", { body: "1 queued", tag: "foreman-idle", silent: true }],
      ["fleet idle  queue empty", { body: "queue work", tag: "foreman-idle", silent: true }],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
