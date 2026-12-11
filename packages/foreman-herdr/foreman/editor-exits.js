// The exits of an agent or a command as the inspector lists them, and what each
// may be changed to. This module uses no herdr-app globals, so `bun test` runs it.

// The `to` of an exit that returns the task to the queue, as foreman's
// pipeline names it.
export const QUEUE = "queue";

// Each exit of `node`: its name, where it leads (or that it returns the task to
// the queue), the rung it charges and the charges it may take, what an empty
// branch on it means and the meanings it may take, and whether its name is
// fixed. Only an author's exit may charge `self`: a reviewer and a command have
// no rung. Only an author's branch can be empty of its own
// work, so only an author's exit may be the claim that trunk already does the
// task. A command's exits are its command's.
export const exitRows = (node) => {
  const author = node.kind === "agent" && node.role === "author";
  const charges = author ? ["none", "author", "self"] : ["none", "author"];
  return node.exits.map((exit) => ({
    name: exit.name,
    to: exit.to,
    returns: exit.to === QUEUE,
    fails: exit.fails ?? "none",
    charges,
    empty: exit.empty ?? "unfinished",
    empties: author ? ["unfinished", "claim"] : [],
    fixed: node.kind === "command" || node.kind === "check",
  }));
};

// The `ChargeExit` change a charge choice sends: "none" clears the charge.
export const chargeChange = (node, name, choice) => ({
  _tag: "ChargeExit",
  id: node.id,
  name,
  ...(choice === "none" ? {} : { fails: choice }),
});

// The `SetEmpty` change an empty-branch choice sends: "unfinished" clears the claim.
export const emptyChange = (node, name, choice) => ({
  _tag: "SetEmpty",
  id: node.id,
  name,
  ...(choice === "claim" ? { empty: "claim" } : {}),
});

// Each exit of a composite instance's block, by the definition's name for it.
// The drawing has no wire for an exit that returns to the queue, so these rows
// come from the block's own exits. `port` is the one a `Rejoin` names.
export const instanceExitRows = (block) =>
  (block?.exits ?? []).map((exit) => ({
    name: exit.name,
    to: exit.to,
    returns: exit.to === QUEUE,
    port: `exit:${exit.id}`,
  }));

// The `Rejoin` change that returns an instance's exit to the queue.
export const returnChange = (node, port) => ({
  _tag: "Rejoin",
  wire: { from: node.id, port },
  to: QUEUE,
});

// Each way into a composite instance's block: the entry's name, the wire
// target that reaches it, and the blocks whose wires enter by it. A wire into
// the default (first) entry may name no entry.
export const entryRows = (block, wires) => {
  const entries = block?.entries ?? [];
  return entries.map((entry) => ({
    name: entry.name,
    target: entry.target,
    from: wires
      .filter((wire) => wire.to === block.id && (wire.entry ?? entries[0].id) === entry.id)
      .map((wire) => wire.from),
  }));
};

// A block's summary line. An instance with several ways in names each, since
// the drawing ends every wire into it on the one box.
export const entrySummary = (block) =>
  (block.entries?.length ?? 0) > 1
    ? `${block.summary} · in: ${block.entries.map((entry) => entry.name).join(", ")}`
    : block.summary;
