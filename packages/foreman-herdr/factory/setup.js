// The "Getting started" card's content, from foreman's `Doctor` checks
// (`packages/foreman/src/doctor.ts`). Only fleet-level checks count: a check about one project
// (it names its `project`) is left to that project's card, whose hollow light
// says it has no pipeline.

// The failing fleet-level checks as lines to draw, or null when there are none
// (the card is then not drawn at all). `button` is what the floor can do for a
// line itself, or null.
export const setupOf = (checks) => {
  const lines = checks
    .filter((check) => !check.ok && check.project === undefined)
    .map((check) => ({
      name: check.name,
      detail: check.detail,
      fix: check.fix ?? null,
      button: check.act === "resume" ? { label: "resume", call: "PolicyResume" } : null,
    }));
  return lines.length === 0 ? null : { lines };
};
