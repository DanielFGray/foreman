import { describe, expect, test } from "@effect/vitest";
import { Schema as S } from "effect";
import { POWER } from "foreman-herdr/power-fixture";
import { Power } from "./power-view.ts";

describe("the mod's power fixture", () => {
  const power = S.decodeUnknownSync(Power)(POWER);
  const sum = (rows: ReadonlyArray<{ readonly pss: number }>) =>
    rows.reduce((total, row) => total + row.pss, 0);

  test("decodes, and each line and task holds its terminals plus its leftovers", () => {
    for (const line of power.projects) {
      const held = [
        ...power.terminals.filter((terminal) => terminal.project === line.project),
        ...power.leftovers.filter((leftover) => leftover.project === line.project),
      ];
      expect(line.pss).toBe(sum(held));
    }
    for (const task of power.tasks) {
      const held = [
        ...power.terminals.filter((terminal) => terminal.task === task.task),
        ...power.leftovers.filter((leftover) => leftover.task === task.task),
      ];
      expect(task.pss).toBe(sum(held));
    }
  });

  test("a terminal holds at least its top processes, and the machine holds everything counted", () => {
    for (const terminal of power.terminals) {
      expect(terminal.pss).toBeGreaterThanOrEqual(sum(terminal.top));
      expect(terminal.processes).toBeGreaterThanOrEqual(terminal.top.length);
    }
    expect(sum(power.terminals) + sum(power.leftovers)).toBeLessThan(power.machine.total);
  });
});
