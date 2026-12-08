// What the production numbers say, as data and then as sentences. The rules
// (`findingsOf`) decide what is true; the phrasing (`findingText`) only says
// it, so a rule changes without touching the words and the reverse. Pure, so
// `bun test` runs it.
import { blockStatsOf } from "./floor.js";
import { HOG_SHARE, bigLeftovers, formatBytes, gridState } from "./power.js";

// A check whose median run is this long is worth naming: shorter ones finish
// before the operator looks away, longer ones are time the pipeline waits.
export const SLOW_CHECK_MINUTES = 5;
// One waiting task is ordinary flow; a queue of this many is a backlog.
export const BOTTLENECK_MIN_WAITING = 2;
// A rung needs this many ended runs before its failure rate says anything,
// and counts as waste when this share of them failed.
export const WASTE_MIN_ENDED = 5;
export const WASTE_MIN_FAILED_SHARE = 0.25;

// `production` is the last `Production` answer (or null); `lines` are the
// floor's lines as `{ project, drawing, tokens }`, the live queue per block
// coming from the tokens as the block labels count it. A line with no drawing
// yet adds nothing. `power` is the last `Power` (or null).
export const findingsOf = (production, lines, power = null) => [
  ...productionFindings(production, lines),
  ...(power === null ? [] : powerFindings(power)),
];

// Hours to work off `waiting` tasks at `perHour`; null when nothing finishes.
export const clearsInHours = (waiting, perHour) => (perHour > 0 ? waiting / perHour : null);

const productionFindings =(production, lines) => {
  if (production === null) return [];
  const found = [];
  for (const { project, drawing, tokens } of lines) {
    if (drawing === undefined || drawing.blocks === undefined) continue;
    const blocks = production.blocks.filter((stat) => stat.project === project);
    const stats = blockStatsOf(drawing, tokens, blocks);
    for (const block of drawing.blocks) {
      const stat = stats.get(block.id);
      const time = blocks.find((one) => one.node === block.id)?.time ?? null;
      if (block.kind === "check" && time !== null && time.p50 >= SLOW_CHECK_MINUTES) {
        found.push({
          kind: "slow-check",
          project,
          block: block.id,
          p50: time.p50,
          p90: time.p90,
          total: time.total,
          runs: time.coverage.covered,
          waiting: stat.waiting,
        });
      }
      if (stat.bottleneck && stat.waiting >= BOTTLENECK_MIN_WAITING) {
        found.push({
          kind: "bottleneck",
          project,
          block: block.id,
          waiting: stat.waiting,
          perHour: stat.perHour,
          clearsInHours: clearsInHours(stat.waiting, stat.perHour),
        });
      }
    }
  }
  for (const { rung, ended, failed } of production.waste.byRung) {
    if (ended >= WASTE_MIN_ENDED && failed / ended >= WASTE_MIN_FAILED_SHARE) {
      found.push({ kind: "waste", rung, ended, failed });
    }
  }
  return found;
};

// A hog is one task or line holding `HOG_SHARE` of the machine; a line whose
// hog task is already named is not named again. Under pressure with no hog,
// the top consumer is named, because something must be the one to ask about.
// A leftover over the minimum is work nothing feeds.
const powerFindings = (power) => {
  const total = power.machine.total;
  const brownout = gridState(power.machine.psi) !== "ok";
  const hog = (scope, name, project, pss) => ({
    kind: "hog",
    scope,
    name,
    project,
    pss,
    share: total > 0 ? pss / total : 0,
    brownout,
  });
  const over = (pss) => total > 0 && pss / total >= HOG_SHARE;
  const tasks = power.tasks.filter((one) => over(one.pss));
  const lines = power.projects.filter(
    (one) => over(one.pss) && !tasks.some((task) => task.project === one.project),
  );
  const hogs = [
    ...tasks.map((one) => hog("task", one.task, one.project, one.pss)),
    ...lines.map((one) => hog("line", one.project, one.project, one.pss)),
  ];
  if (hogs.length === 0 && brownout) {
    const top = [...power.tasks].sort((a, b) => b.pss - a.pss)[0];
    const line = [...power.projects].sort((a, b) => b.pss - a.pss)[0];
    if (top !== undefined) hogs.push(hog("task", top.task, top.project, top.pss));
    else if (line !== undefined) hogs.push(hog("line", line.project, line.project, line.pss));
  }
  return [...hogs, ...bigLeftovers(power).map((one) => ({ kind: "leftover", ...one }))];
};

export const findingText = (finding) => {
  switch (finding.kind) {
    case "slow-check": {
      const runs = finding.runs === 1 ? "1 run" : `${finding.runs} runs`;
      const head = `${finding.block} in ${finding.project} takes ${minutes(finding.p50)} (p90 ${minutes(finding.p90)}): ${span(finding.total)} over ${runs}`;
      return finding.waiting === 0 ? head : `${head}; ${tasks(finding.waiting)}`;
    }
    case "bottleneck": {
      const head = `${finding.block} in ${finding.project} is the bottleneck: ${tasks(finding.waiting)}`;
      return finding.clearsInHours === null
        ? `${head} and nothing has finished in this range`
        : `${head}, about ${Number(finding.clearsInHours.toFixed(1))} h to clear`;
    }
    case "waste":
      return `rung ${finding.rung} failed ${finding.failed} of ${finding.ended} runs`;
    case "hog": {
      const who =
        finding.scope === "line" ? `line ${finding.name}` : finding.project === null ? finding.name : `${finding.name} in ${finding.project}`;
      const head = `${who} holds ${formatBytes(finding.pss)}, ${Math.round(finding.share * 100)}% of the machine`;
      return finding.brownout ? `${head}, while memory is under pressure` : head;
    }
    case "leftover":
      return `${finding.name} (${formatBytes(finding.pss)}) still runs in ${finding.task ?? finding.project ?? finding.cwd} after its terminal ended`;
  }
};

const minutes = (value) => `${Math.round(value)} min`;
// A total reads in hours once it passes one.
const span = (value) => (value < 60 ? minutes(value) : `${Number((value / 60).toFixed(1))} h`);
const tasks = (n) => (n === 1 ? "1 task waits" : `${n} tasks wait`);
