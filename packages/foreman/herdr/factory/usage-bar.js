// Plan usage on the floor, adapted from herdr-app's `usage` mod (Apache-2.0,
// see usage/NOTICE): the same probes (`usage/providers.js`), service and
// formatting, unchanged. The floor reads every signed-in agent service
// itself, apart from foreman's quota reading, so the popup shows everything
// the service reports: windows with pace, balances and sections.
//
// Only the window bar's copy (`chrome-bar.js`) reads the services
// (`startUsage`) and publishes the snapshot through shared(USAGE). A segment's click opens the popup, another
// copy of this mod with `part: "usage"`, which renders what the bar
// publishes and asks it to read again with the `factory.refresh` command.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, closeOverlay, exec, home, nextCommand, openOverlay, props, readTextFile, run, setShared, shared } from "herdr";
import { UsageService } from "./usage/service.js";
import { ago, describePace, pace, resetIn, severityColor, tightest } from "./usage/format.js";

const USAGE = "factory.usage";
const REFRESH = "factory.usage.refresh";
const STORAGE_KEY = "usage.v1";
const ICONS = "mods/factory/usage";
const METER_WIDTH = 40;
const PANEL_WIDTH = 340;
const FONT = 12;
const SMALL = FONT * 0.9;

/** Reads the services now and every 30 seconds, and answers the popup's refresh. */
export const startUsage = (cx) =>
  cx.spawn(async (cx) => {
    const config = (await readConfig()) ?? {};
    const service = new UsageService(await herdrIo(), { providers: config.providers, saved: load() });
    const publish = (cx) => {
      const snapshot = service.snapshot();
      save(snapshot);
      setShared(USAGE, snapshot);
      cx.notify();
    };
    publish(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) !== "refresh") continue;
        const only = shared(REFRESH)?.id ?? null;
        service.refresh({ manual: true, only, onProgress: () => publish(cx) });
      }
    });
    // Reads are rare, so the clock ticks only to re-time "resets in" and
    // to start whichever reads have come due.
    cx.timer.every(30e3, (cx) => {
      service.refresh({ onProgress: () => publish(cx) });
      cx.notify();
    });
    await service.refresh({ onProgress: () => publish(cx) });
  });

/** The top bar's segments, closest to a limit first, then the refresh button. */
export const usageSegments = (t) => {
  const data = shared(USAGE) ?? { readings: [], busy: false };
  // Only services with numbers, closest to a limit first (a stable sort keeps
  // equals in registry order). The rest wait in the popup.
  const shown = data.readings.filter(hasNumbers).sort((a, b) => urgency(b) - urgency(a));
  return h_flex()
    .flex_none()
    .gap(4)
    .items_center()
    .children(shown.map((r) => segment(t, r)))
    .child(
      div()
        .id("usage-refresh")
        .size(18)
        .flex()
        .items_center()
        .justify_center()
        .rounded(4)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .on_click(() => requestRefresh(null))
        .child(svg(`${ICONS}/refresh.svg`).size(11).text_color(t.muted).when(data.busy, (e) => e.spin(1000))),
    );
};

/** The popup for `props().panel`: header, errors, then windows, balances and sections ruled off from each other, then the actions. */
export const usagePanel = (t) => {
  const data = shared(USAGE) ?? { readings: [], busy: false };
  const id = props()?.panel;
  const reading = data.readings.find((r) => r.id === id);
  const refreshing = data.pending?.includes(id);
  const frame = v_flex().w(PANEL_WIDTH).p(4).bg(t.popover).text_size(FONT).text_color(t.foreground);
  if (!reading) return frame.child(block().text_color(t.muted).child("Not updated yet"));
  const report = reading.report;
  const groups = report
    ? [
        ...(report.windows.length ? [block().children(report.windows.map((w) => limit(t, w)))] : []),
        ...(report.balances.length ? [balances(t, report.balances)] : []),
        ...report.sections.map((s) => section(t, s)),
      ]
    : [];
  const updated = reading.updated ? `Updated ${ago(reading.updated)} ago` : refreshing ? "Updating…" : "Not updated yet";
  return frame
    .child(
      h_flex()
        .px(8)
        .py(6)
        .gap(12)
        .justify_between()
        .child(v_flex().flex_1().min_w(0).child(div().text_size(FONT * 1.25).font_semibold().child(reading.name)).child(div().truncate().text_size(SMALL).text_color(t.muted).child(updated)))
        .child(
          v_flex()
            .flex_none()
            .max_w(PANEL_WIDTH * 0.6)
            .items_end()
            .text_color(t.muted)
            .when(report?.email, (el) => el.child(div().max_w_full().truncate().child(report.email)))
            .when(report?.plan, (el) => el.child(div().text_size(SMALL).child(report.plan))),
        ),
    )
    .when(reading.error, (el) => el.child(div().px(8).pb(4).text_size(SMALL).text_color(t.ansi3).child(reading.error)))
    .children(groups.flatMap((g) => [rule(t), g]))
    .child(rule(t))
    .child(action(t, "usage-refresh-one", "refresh", refreshing ? "Refreshing…" : "Refresh", () => !refreshing && requestRefresh(reading.id), refreshing))
    .child(
      action(t, "usage-open", "chart", "Usage Dashboard", () => {
        exec(home().startsWith("/Users") ? "open" : "xdg-open", [reading.dashboard]);
        closeOverlay(props().overlay);
      }),
    );
};

/** A bar segment: name, a meter of the tightest window, "!" when the last read failed. */
function segment(t, reading) {
  const report = reading.report;
  const worst = tightest(report.windows);
  const balance = !worst && report.balances[0];
  return h_flex()
    .id(`usage-${reading.id}`)
    .flex_none()
    .gap(6)
    .px(6)
    .items_center()
    .rounded(4)
    .hover((s) => s.bg(t.hover))
    // The window bar drags the window on a press it does not stop.
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
    .on_click(() => openOverlay({ mod: "factory", kind: "popup", props: { part: "usage", panel: reading.id }, width: PANEL_WIDTH }))
    .tooltip(segmentTip(reading, worst))
    .child(div().text_color(t.foreground).child(reading.name))
    .when(worst, (el) =>
      el
        .child(meter(t, worst.used))
        .child(div().text_color(t.muted).child(`${100 - Math.round(worst.used)}%`)),
    )
    // A service that meters money rather than a window shows what is left or spent.
    .when(balance, (el) => el.child(money(balance.amount)))
    // The numbers are the last good ones; the popup says why.
    .when(reading.error, (el) => el.child(div().flex_none().text_color(t.ansi3).child("!")));
}

/** The tightest window in words, for the segment's tooltip. */
const segmentTip = (reading, worst) =>
  worst
    ? `${reading.name}: ${worst.label} ${100 - Math.round(worst.used)}% left${
        worst.resetsAt == null ? "" : `, resets in ${resetIn(worst.resetsAt)}`
      }. Click for every window.`
    : `${reading.name}: click for details.`;

/** "Weekly 89% left", its reset, a bar of what is left with a tick where an even spend would have left it, and whether the rest lasts. */
function limit(t, w) {
  const p = pace(w);
  return v_flex()
    .gap(4)
    .child(
      h_flex()
        .justify_between()
        .gap(8)
        .child(div().font_semibold().child(`${w.label} ${100 - Math.round(w.used)}% left`))
        .when(w.resetsAt != null, (el) => el.child(div().flex_none().text_size(SMALL).text_color(t.muted).child(`Resets in ${resetIn(w.resetsAt)}`))),
    )
    .child(bar(t, 100 - w.used, w.used, p))
    .when(p, (el) => el.child(div().text_size(SMALL).text_color(t.muted).child(describePace(p, w.used))));
}

/** One row per balance; one with a total gets a bar of what is left. */
function balances(t, list) {
  return block().children(
    list.map((b) => {
      const row = h_flex()
        .justify_between()
        .gap(8)
        .child(div().text_color(t.muted).child(b.label))
        .child(div().font_semibold().child(b.total != null ? `${money(b.amount)} of ${money(b.total)}` : money(b.amount)));
      if (!(b.total > 0)) return row;
      const left = Math.min(100, Math.max(0, (b.amount / b.total) * 100));
      return v_flex().gap(4).child(row).child(bar(t, left, 100 - left, null));
    }),
  );
}

function section(t, s) {
  return block()
    .child(div().font_semibold().child(s.title))
    .children((s.windows ?? []).map((w) => limit(t, w)))
    .children((s.facts ?? []).map(([k, v]) => h_flex().justify_between().gap(8).text_size(SMALL).child(div().text_color(t.muted).child(k)).child(div().child(v))));
}

/** Padding every panel group shares, so they line up. */
function block() {
  return v_flex().px(8).py(6).gap(4);
}

function rule(t) {
  return div().h(1).my(6).bg(t.hover);
}

function action(t, id, icon, label, onClick, disabled = false) {
  return h_flex()
    .id(id)
    .px(8)
    .py(6)
    .gap(8)
    .items_center()
    .rounded(4)
    .text_color(disabled ? t.muted : t.foreground)
    .hover((s) => s.bg(t.hover))
    .on_click(onClick)
    .child(svg(`${ICONS}/${icon}.svg`).size(14).flex_none())
    .child(label);
}

/** The panel's full-width bar, filled to `fill` percent and coloured by how much is `used`; the tick marks where an even spend would have left it. */
function bar(t, fill, used, p) {
  return div()
    .relative()
    .w_full()
    .h(6)
    .rounded_full()
    .bg(t.hover)
    .child(div().h_full().w(`${Math.min(100, Math.max(0, fill))}%`).rounded_full().bg(severityColor(used, t, t.accent)))
    .when(p, (el) => el.child(div().absolute().top(-2).h(10).w(2).left(`${Math.min(100, Math.max(0, 100 - p.expected))}%`).bg(t.foreground)));
}

/** The top bar's small meter of what is used. */
function meter(t, used) {
  return div()
    .w(METER_WIDTH)
    .h(5)
    .flex_none()
    .rounded_full()
    .overflow_hidden()
    .bg(t.hover)
    .child(div().h_full().w((METER_WIDTH * used) / 100).rounded_full().bg(severityColor(used, t, t.muted)));
}

const money = (amount) => `$${amount.toFixed(2)}`;
const hasNumbers = (r) => r.report && (r.report.windows.length > 0 || r.report.balances.length > 0);
const urgency = (r) => tightest(r.report?.windows ?? [])?.used ?? 0;

/** Asks the floor copy to read one provider, or all with `id` null, now. */
function requestRefresh(id) {
  setShared(REFRESH, { id, at: Date.now() });
  run("factory.refresh");
}

async function herdrIo() {
  const names = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME", "ANTHROPIC_BASE_URL", "OPENCODE_API_KEY"];
  const r = await exec("sh", ["-c", names.map((n) => `printf '%s\\n' "\${${n}}"`).join(";")]);
  const env = Object.fromEntries(r.stdout.split("\n").map((v, i) => [names[i], v]).filter(([, v]) => v));
  return {
    home: home(),
    env,
    now: () => Date.now(),
    readText: (path) => readTextFile(path),
    exec: async (cmd, args) => {
      const out = await exec(cmd, args);
      return { code: out.code, stdout: out.stdout };
    },
    fetch: async (url, options) => {
      const response = await fetch(url, options);
      return { status: response.status, text: await response.text() };
    },
  };
}

/** Optional `usage.json` in the app folder: { "providers": ["claude", ...] }, shared with herdr-app's usage mod. */
async function readConfig() {
  try {
    const text = await readTextFile(`${appHome()}/usage.json`);
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function load() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function save(snapshot) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(snapshot.readings.map((r) => [r.id, { report: r.report, updated: r.updated }]))));
  } catch {
    // Storage can be unavailable; the bar works without it.
  }
}
