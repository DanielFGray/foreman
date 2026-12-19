// What a project's summary card says. Pure, so `bun test` runs it;
// `card-view.js` draws it.
import { blockStatsOf, isIdle, tokensByBlock } from "./floor.js";
import { BOTTLENECK_MIN_WAITING, clearsInHours, findingText } from "./findings.js";
import { formatBytes } from "./power.js";

// Only these blocks are steps on a card's belt; the rest (sources, routers,
// workspace blocks) hold a task for no time worth a count.
const STEP_KINDS = new Set(["agent", "check", "gate", "land", "composite"]);
// The findings a card names, most useful first.
const CARD_FINDINGS = ["bottleneck", "hog", "slow-check"];

// One row of counts, in route order: tasks waiting for other tasks to finish
// ("blocked"), tasks not yet at a step ("queued"), then each step with its
// tasks by state. `drawing` is null until it loads; the steps are then the
// task's step names in the order first seen. Landed tasks are not on the belt.
// Each step has `tip`, its tooltip, and `first`, the key of its first task.
export const beltOf = (tokens, drawing, focusedTask = null) => {
  const open = tokens.filter((token) => token.lane !== "blocked" && token.lane !== "landed");
  const steps = [["queued", []]];
  if (drawing?.blocks === undefined) {
    const byName = new Map(steps);
    for (const token of open) {
      const name = token.node ?? "queued";
      if (!byName.has(name)) {
        byName.set(name, []);
        steps.push([name, byName.get(name)]);
      }
      byName.get(name).push(token);
    }
    if (steps[0][1].length === 0) steps.shift();
  } else {
    const byBlock = tokensByBlock(drawing, open);
    const placed = new Set();
    for (const block of drawing.blocks.filter((one) => STEP_KINDS.has(one.kind))) {
      const here = byBlock.get(block.id) ?? [];
      here.forEach((token) => placed.add(token));
      steps.push([block.id, here]);
    }
    steps[0][1] = open.filter((token) => !placed.has(token));
  }
  steps.unshift(["blocked", tokens.filter((token) => token.lane === "blocked")]);
  return steps.map(([id, here]) => {
    const states = {};
    for (const token of here) states[token.state] = (states[token.state] ?? 0) + 1;
    return {
      id,
      count: here.length,
      states,
      hot: (states.waiting ?? 0) >= BOTTLENECK_MIN_WAITING,
      tip: tipOf(id, here, states),
      first: here[0]?.key ?? null,
      ...(here.some((token) => token.key === focusedTask) ? { focused: focusedTask } : {}),
    };
  });
};

// A blocked task's tooltip line names what it waits for, which is why it is
// blocked; every other step's tooltip counts its tasks by state.
const tipOf = (id, here, states) =>
  id === "blocked"
    ? here.map(waitText).join("\n")
    : `${id}: ${Object.entries(states)
        .map(([state, n]) => `${n} ${state}`)
        .join(", ")}`;

// "ts-a fix x: waits for ts-b (open)".
const waitText = (token) =>
  `${token.key} ${token.label}: waits for ${
    token.waitsFor.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ") ||
    "another task"
  }`;

// The card's data. `drawing` is `desk.drawingOf` (undefined or null before it
// loads, `{ failed }` when it failed); `findings` is `findingsOf`'s list.
//
// Every project gets the same card. Whatever is zero is left out rather than
// shown as a zero: the steps with no task, a flow that landed nothing, an
// empty attention list.
export const cardOf = (box, production, power, findings, drawing = null, focusedTask = null) => {
  const loaded = drawing?.blocks !== undefined;
  const land = loaded ? drawing.blocks.find((block) => block.kind === "land") : undefined;
  let flow = null;
  if (!isIdle(box) && land !== undefined && production !== null) {
    const stats = blockStatsOf(
      drawing,
      box.tokens,
      production.blocks.filter((stat) => stat.project === box.project),
    );
    const perHour = stats.get(land.id).perHour;
    const waiting = box.tokens.filter((token) => token.state === "waiting").length;
    if (perHour > 0) flow = { perHour, clearsInHours: waiting === 0 ? 0 : clearsInHours(waiting, perHour) };
  }
  const mine = findings.filter((finding) => finding.project === box.project);
  const top = CARD_FINDINGS.map((kind) => mine.find((finding) => finding.kind === kind)).find(
    (finding) => finding !== undefined,
  );
  const ram = power?.projects.find((line) => line.project === box.project);
  const lane = (name) => box.tokens.filter((token) => token.lane === name).length;
  const needsYou = lane("needs-you");
  const stuck = box.stopped.length + (box.unreachable === null ? 0 : 1);
  return {
    project: box.project,
    light: lightOf(box.tokens, needsYou + stuck, loaded && drawing.blocks.length === 0),
    tasks: box.tokens.length,
    steps: beltOf(box.tokens, drawing, focusedTask).filter((step) => step.count > 0),
    flow,
    stalls: stallLines(box.stalls),
    attention: {
      needsYou,
      stuck,
      finding: top === undefined ? null : findingText(top),
    },
    power:
      ram === undefined
        ? null
        : {
            pss: ram.pss,
            text: formatBytes(ram.pss),
            cpu: ram.cpu === null ? null : Math.round(ram.cpu),
          },
  };
};

// What a stalled stage says, as one line each: "author: no power, acct-a back
// 03:00". Only a stage that holds work back is listed (no power, or output
// full); an idle stage ("no input") and a working one say nothing on a card.
// The web floor shows every stage's reason.
export const stallLines = (stalls) =>
  Object.entries(stalls ?? {}).flatMap(([stage, stall]) => {
    if (stall._tag === "no-power") {
      const back = stall.freeAt === null ? "return unknown" : `back ${clockOf(stall.freeAt)}`;
      return [`${stage}: no power, ${stall.accounts.join(", ")} ${back}`];
    }
    return stall._tag === "output-full" ? [`${stage}: output full, waits on ${stall.waitsOn}`] : [];
  });

const clockOf = (iso) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// The card's status light, as a machine on a factory floor shows one: `alert`
// when something waits on the operator, `unbuilt` when the project has no
// pipeline (it takes no task until one is drawn), `working` while an agent
// runs, `waiting` when tasks wait and none runs (out of slots, held, or
// between steps), else `idle`.
export const lightOf = (tokens, alerts, unbuilt = false) => {
  if (alerts > 0) return "alert";
  if (unbuilt) return "unbuilt";
  if (tokens.some((token) => token.state === "running")) return "working";
  if (tokens.some((token) => token.state === "waiting")) return "waiting";
  return "idle";
};
