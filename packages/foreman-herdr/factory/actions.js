// The buttons a token or an alert offers, from the action names a reading
// gives it (`foreman <action> <key>`), each with the `RowAction` the
// contract's `TaskAction` takes. The intervention ways are the contract's
// `INTERVENTIONS`; an intervention here names no rung, so foreman picks it.

const INTERVENTIONS = ["continue", "diagnose", "review"];

// Actions that end or discard work ask for a second click.
const CONFIRMED = new Set(["cancel", "close", "kill", "complete", "release", "requeue-fresh"]);

export const choicesOf = (names, hold) =>
  names.flatMap((name) => {
    if (name === "approve" || name === "return") {
      return hold === undefined
        ? []
        : [{ label: name, action: { _tag: name, hold }, confirm: true }];
    }
    if (name === "intervene") {
      return INTERVENTIONS.map((how) => ({
        label: `intervene: ${how}`,
        action: { _tag: "intervene", how },
        confirm: false,
      }));
    }
    const tag = name.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    const action =
      tag === "complete"
        ? { _tag: "complete", reason: "marked done from the factory floor" }
        : { _tag: tag };
    return [{ label: name, action, confirm: CONFIRMED.has(name) }];
  });
