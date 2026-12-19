import { describe, expect, test } from "bun:test";
import { PROVIDERS, parseGoogle, SESSION, WEEK } from "./providers.js";

const SAMPLE = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.98,
              reset_time: "2026-12-26T15:49:44Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.93,
              reset_time: "2026-12-19T20:49:44Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

const googleProvider = () => PROVIDERS.find((p) => p.id === "google");

describe("Google usage provider", () => {
  test("parses Gemini Models as primary windows and Claude/GPT as a section, handling missing reset_time", () => {
    const report = parseGoogle(SAMPLE);
    expect(report.windows).toHaveLength(2);
    expect(report.windows[0].label).toBe("Session");
    expect(report.windows[0].used).toBeCloseTo(7, 5);
    expect(report.windows[0].length).toBe(SESSION);
    expect(report.windows[0].resetsAt).toBe(Date.parse("2026-12-19T20:49:44Z"));

    expect(report.windows[1].label).toBe("Weekly");
    expect(report.windows[1].used).toBeCloseTo(2, 5);
    expect(report.windows[1].length).toBe(WEEK);
    expect(report.windows[1].resetsAt).toBe(Date.parse("2026-12-26T15:49:44Z"));

    expect(report.sections).toEqual([
      {
        title: "Claude and GPT models",
        windows: [
          { label: "Session", used: 0, resetsAt: null, length: SESSION },
          { label: "Weekly", used: 0, resetsAt: null, length: WEEK },
        ],
      },
    ]);
  });

  test("returns null when agy is missing or signed out", async () => {
    const provider = googleProvider();
    expect(provider).toBeDefined();

    const missing = await provider.fetch({
      exec: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(missing).toBeNull();

    const signedOut = await provider.fetch({
      exec: async () => ({ code: 1, stdout: "", stderr: "Error: not signed in" }),
    });
    expect(signedOut).toBeNull();
  });

  test("fetches via agy usage --json when signed in", async () => {
    const calls = [];
    const report = await googleProvider().fetch({
      exec: async (cmd, args) => {
        calls.push([cmd, args]);
        return { code: 0, stdout: SAMPLE, stderr: "" };
      },
    });
    expect(calls).toEqual([["agy", ["usage", "--json"]]]);
    expect(report.windows[0].label).toBe("Session");
    expect(report.sections[0].title).toBe("Claude and GPT models");
  });
});
