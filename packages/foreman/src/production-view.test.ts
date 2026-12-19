import { describe, expect, test } from "@effect/vitest";
import { Schema as S } from "effect";
import { PRODUCTION } from "foreman-herdr/production-fixture";
import { BUCKETS, ProductionView } from "./production-view.ts";

describe("ProductionView", () => {
  test("the mod's fixture decodes, with every series BUCKETS long", () => {
    const view = S.decodeUnknownSync(ProductionView)(PRODUCTION);
    const series = [
      ...view.steps.map((row) => row.series),
      ...view.models.flatMap((row) => [row.costUsd.series, row.tokens.series, row.minutes.series]),
      view.waste.series,
      ...Object.values(view.throughput).map((rate) => rate.series),
    ];
    expect(series.every((each) => each.length === BUCKETS)).toBe(true);
  });
});
