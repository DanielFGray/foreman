/**
 * Measures the web floor page against a fixture UI server: cold start to the
 * first drawn block, reload to the same (no plugin host: the HUD is not drawn), and frame times during a scripted
 * scroll sweep of the floor. Each figure comes with the 1-minute load average
 * and the CPU seconds (user + sys) of this process and its children.
 *
 * Run through `foreman heavy --label <name> -- bun bench/floor-sweep.ts`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { loadavg } from "node:os";
import { chromium } from "playwright";
import { startFixtureServer } from "../src/fixtures.ts";

const CLOCK_TICKS = 100; // sysconf(_SC_CLK_TCK) on Linux
const RUNS = Number(process.env["RUNS"] ?? 3);
const SWEEP_MS = Number(process.env["SWEEP_MS"] ?? 10_000);
const VIEWPORT_WIDTH = Number(process.env["VIEWPORT_WIDTH"] ?? 1600);

/** CPU seconds of a process and all its descendants, read from /proc. */
const treeCpu = (root: number): number => {
  const parents = new Map<number, { ppid: number; ticks: number }>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      parents.set(Number(entry), {
        ppid: Number(fields[1]),
        ticks: Number(fields[11]) + Number(fields[12]),
      });
    } catch {
      // The process exited while /proc was read.
    }
  }
  let total = 0;
  for (const [pid, info] of parents) {
    let cursor: number | undefined = pid;
    while (cursor !== undefined && cursor !== root) cursor = parents.get(cursor)?.ppid;
    if (cursor === root) total += info.ticks;
  }
  return total / CLOCK_TICKS;
};

/** A port nothing listens on now; the fixture server takes it next. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const server = await startFixtureServer({ port, page: true, trustedOrigins: [origin] });
const url = `${origin}/#floor?project=amux`;
const browser = await chromium.launch();
const results: Array<Record<string, number>> = [];

try {
  for (let run = 0; run < RUNS; run++) {
    const cpuStart = treeCpu(process.pid);
    const load = loadavg()[0] ?? 0;
    const context = await browser.newContext({ viewport: { width: VIEWPORT_WIDTH, height: 900 } });
    const page = await context.newPage();

    const coldStart = performance.now();
    await page.goto(url);
    await page.getByTestId("floor-block").first().waitFor({ timeout: 60_000 });
    const cold = (performance.now() - coldStart) / 1000;

    const reloadStart = performance.now();
    await page.reload();
    await page.getByTestId("floor-block").first().waitFor({ timeout: 60_000 });
    const reload = (performance.now() - reloadStart) / 1000;

    // Frame deltas over a scripted sweep: the floor's overflow in both axes,
    // from its start to its end and back, one step per frame. The floor only
    // overflows where its region is wider or taller than the box, so the
    // sweep reports the scroll it reached; a sweep that does not move fails.
    const sweep = await page.evaluate(
      (sweepMs: number) =>
        new Promise<{ deltas: number[]; travel: { x: number; y: number } }>((resolve, reject) => {
          const floor = document.querySelector<HTMLElement>(".floor");
          if (floor === null) return reject(new Error("no .floor on the page"));
          const maxX = floor.scrollWidth - floor.clientWidth;
          const maxY = floor.scrollHeight - floor.clientHeight;
          const out: number[] = [];
          const seen = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
          const started = performance.now();
          let last = started;
          const step = () => {
            const now = performance.now();
            out.push(now - last);
            last = now;
            const phase = ((now - started) % sweepMs) / sweepMs;
            const travel = phase < 0.5 ? phase * 2 : (1 - phase) * 2;
            floor.scrollLeft = travel * maxX;
            floor.scrollTop = travel * maxY;
            seen.minX = Math.min(seen.minX, floor.scrollLeft);
            seen.maxX = Math.max(seen.maxX, floor.scrollLeft);
            seen.minY = Math.min(seen.minY, floor.scrollTop);
            seen.maxY = Math.max(seen.maxY, floor.scrollTop);
            if (now - started < sweepMs) requestAnimationFrame(step);
            else
              resolve({
                deltas: out.slice(1),
                travel: { x: seen.maxX - seen.minX, y: seen.maxY - seen.minY },
              });
          };
          requestAnimationFrame(step);
        }),
      SWEEP_MS,
    );
    if (sweep.travel.x + sweep.travel.y === 0) {
      throw new Error("the sweep moved nothing: the floor does not overflow at this viewport");
    }
    const deltas = sweep.deltas;
    await context.close();

    const sorted = [...deltas].sort((a, b) => a - b);
    results.push({
      p50: percentile(sorted, 50),
      p99: percentile(sorted, 99),
      max: sorted.at(-1) ?? 0,
      frames: deltas.length,
      travelX: sweep.travel.x,
      travelY: sweep.travel.y,
      cold,
      reload,
      load,
      cpu: treeCpu(process.pid) - cpuStart,
    });
    console.log(JSON.stringify({ run: run + 1, ...results.at(-1) }));
  }
} finally {
  await browser.close();
  await server.interrupt();
}
