import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { POWER as FIXTURE } from "foreman-herdr/power-fixture";
import { Power } from "foreman/power-view";
import { GRAPH_H, GRAPH_W, ROWS, cardFigures, graphShapes, meterText, panelRows } from "./state.ts";

const GiB = 1024 ** 3;
const POWER = Schema.decodeUnknownSync(Power)(FIXTURE);

describe("cardFigures", () => {
  test("a terminal holding more than a quarter of the machine is hot, a tenth warm, the rest quiet", () => {
    const roles = Object.fromEntries(
      cardFigures(POWER).map((figure) => [figure.address, figure.role]),
    );
    const total = POWER.machine.total;
    for (const terminal of POWER.terminals) {
      const share = terminal.pss / total;
      expect(roles[terminal.address]).toBe(
        share >= 0.25 ? "status_blocked" : share >= 0.1 ? "status_idle" : "muted",
      );
    }
  });

  test("no reading gives no figures", () => {
    expect(cardFigures(null)).toEqual([]);
  });
});

describe("meterText", () => {
  test("is null until both the machine and the free memory are read", () => {
    expect(meterText(null, 1)).toBeNull();
    expect(meterText(POWER, null)).toBeNull();
  });

  test("names the pressure state when it is not steady", () => {
    expect(meterText(POWER, 2 * GiB)?.state).toBe("blackout");
    const calm = { ...POWER, machine: { ...POWER.machine, psi: { some: 0, full: 0 } } };
    expect(meterText(calm, 2 * GiB)?.line).not.toContain("no power");
  });
});

describe("graphShapes", () => {
  test("draws the used memory and the pressure inside the graph's box", () => {
    const [base, used, pressure] = graphShapes(POWER, 0);
    expect(base?._tag).toBe("Rect");
    for (const line of [used, pressure]) {
      expect(line?._tag).toBe("Polyline");
      if (line?._tag !== "Polyline") continue;
      expect(line.points).toHaveLength(60);
      for (const [x, y] of line.points) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(GRAPH_W);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThanOrEqual(GRAPH_H);
      }
    }
  });

  test("a level the reading lacks draws empty lines", () => {
    const shapes = graphShapes(POWER, 99);
    expect(shapes.flatMap((shape) => (shape._tag === "Polyline" ? [shape.points] : []))).toEqual([
      [],
      [],
    ]);
  });
});

describe("panelRows", () => {
  test("caps each section and counts what it left out", () => {
    const many = {
      ...POWER,
      projects: Array.from({ length: ROWS + 3 }, (_, i) => ({
        project: `p${i}`,
        pss: 1e6 * (i + 1),
        cpu: null,
      })),
    };
    const rows = panelRows(many, 0);
    expect(rows.lines.rows).toHaveLength(ROWS);
    expect(rows.lines.more).toBe(3);
    // Biggest first.
    expect(rows.lines.rows[0]?.name).toBe(`p${ROWS + 2}`);
  });
});
