// The changes an operator makes to a pipeline, as data an editor can send, and
// the pure step that applies one. Every change itself is `pipeline-belt`'s;
// this module names each one, so the pane's editor and `foreman pipeline
// edit` decode the same changes.
import { Schema as S } from "effect";
import {
  AgentNode,
  type CompositeDefinition,
  type CompositeEntry,
  type Composites,
  type Drawing,
  Exit,
  LandNode,
  LANDINGS,
  ParamValue,
  Facing,
  Position,
  WireRef,
} from "./pipeline.ts";
import {
  addEntry,
  addExit,
  addParam,
  blockOf,
  addRoute,
  addSource,
  chargeExit,
  configure,
  INSERTABLE,
  insertOn,
  PLACEABLE,
  placeBlock,
  makeComposite,
  move,
  turn,
  rejoin,
  remove,
  removeEntry,
  removeExit,
  removeParam,
  removeRoute,
  renameCompositeExit,
  renameEntry,
  renameExit,
  setBlocked,
  setEmpty,
  setEntry,
  setParam,
  swapEnd,
  unpack,
} from "./pipeline-belt.ts";
import { STEPS } from "./pipeline.ts";
import { type CommandKinds } from "./command-kinds.ts";

/**
 * What a block does, as `configure` takes it, named by the kind of block it is
 * for. The kind lets a decoder say which setting failed and why, and lets
 * `applyChange` refuse a setting sent to another kind of block.
 */
export const BlockSetting = S.Union([
  S.Struct({ kind: S.Literal("source"), filter: S.String }),
  S.Struct({ kind: S.Literal("gate"), step: S.Literals(STEPS) }),
  S.Struct({
    kind: S.Literal("agent"),
    role: AgentNode.fields.role,
    model: S.String,
    slots: AgentNode.fields.slots,
    vars: AgentNode.fields.vars,
  }),
  S.Struct({ kind: S.Literal("router"), route: S.Int, when: S.String }),
  S.Struct({
    kind: S.Literal("command"),
    set: S.Record(S.String, ParamValue),
    /** Absent leaves the block's own setting as it is. */
    heavy: S.optional(S.Boolean),
  }),
  S.Struct({
    kind: S.Literal("land"),
    how: S.Literals(LANDINGS),
    onto: LandNode.fields.onto,
    /**
     * Whether the route goes on past the land, by its `landed` exit. Absent
     * leaves the block's own setting as it is.
     */
    goesOn: S.optional(S.Boolean),
  }),
]);
export type BlockSetting = typeof BlockSetting.Type;

/** One change to a pipeline. */
export const PipelineChange = S.Union([
  S.TaggedStruct("InsertOn", {
    wire: WireRef,
    kind: S.Literals(INSERTABLE),
    of: S.optional(S.String),
  }),
  /** A new block named `id`, wired to nothing (`placeBlock`), at `at` when the operator dragged it in. */
  S.TaggedStruct("Place", {
    kind: S.Literals(PLACEABLE),
    id: S.String,
    of: S.optional(S.String),
    at: S.optional(Position),
  }),
  /** Puts the block `id` where the operator dragged it. Routing stays as it is. */
  S.TaggedStruct("Move", { id: S.String, x: S.Finite, y: S.Finite }),
  /** Turns the block `id` so its exits leave from `facing`; with no `facing`, back to facing its wires. */
  S.TaggedStruct("Turn", { id: S.String, facing: S.optional(Facing) }),
  S.TaggedStruct("Remove", { id: S.String }),
  S.TaggedStruct("AddRoute", { router: S.String, when: S.String }),
  S.TaggedStruct("RemoveRoute", { router: S.String, index: S.Int }),
  S.TaggedStruct("Rejoin", { wire: WireRef, to: S.String }),
  S.TaggedStruct("AddSource", { filter: S.String }),
  S.TaggedStruct("SwapEnd", { id: S.String }),
  S.TaggedStruct("Configure", { id: S.String, setting: BlockSetting }),
  S.TaggedStruct("AddExit", { id: S.String, name: S.String }),
  S.TaggedStruct("RenameExit", { id: S.String, name: S.String, to: S.String }),
  S.TaggedStruct("RemoveExit", { id: S.String, name: S.String }),
  S.TaggedStruct("ChargeExit", { id: S.String, name: S.String, fails: Exit.fields.fails }),
  S.TaggedStruct("SetEmpty", { id: S.String, name: S.String, empty: Exit.fields.empty }),
  S.TaggedStruct("SetBlocked", { id: S.String, name: S.String, blocked: Exit.fields.blocked }),
  S.TaggedStruct("MakeComposite", { ids: S.Array(S.String), name: S.String }),
  S.TaggedStruct("Unpack", { id: S.String }),
  S.TaggedStruct("SetParam", { id: S.String, name: S.String, value: ParamValue }),
]);
export type PipelineChange = typeof PipelineChange.Type;

/** Definition-only verbs: parameters, exit names and entries (`docs/composite-blocks.md`). */
export const DefinitionChange = S.Union([
  S.TaggedStruct("AddParam", {
    name: S.String,
    default: S.optional(ParamValue),
    sets: S.Array(S.Struct({ block: S.String, field: S.String })),
  }),
  S.TaggedStruct("RemoveParam", { name: S.String }),
  S.TaggedStruct("RenameCompositeExit", { id: S.String, name: S.String }),
  S.TaggedStruct("AddEntry", { block: S.String, name: S.String }),
  S.TaggedStruct("RemoveEntry", { id: S.String }),
  S.TaggedStruct("RenameEntry", { id: S.String, name: S.String }),
  S.TaggedStruct("SetEntry", { id: S.String, block: S.String }),
]);
export type DefinitionChange = typeof DefinitionChange.Type;

/** A change to a composite definition draft: pipeline verbs on its blocks, or a definition verb. */
export const CompositeChange = S.Union([PipelineChange, DefinitionChange]);
export type CompositeChange = typeof CompositeChange.Type;

export type ApplyResult =
  | {
      readonly _tag: "Changed";
      readonly pipeline: Drawing;
      readonly added: string | undefined;
      /** Definitions the change created, for the draft to carry. Empty when it created none. */
      readonly composites: Composites;
    }
  | { readonly _tag: "Refused"; readonly reason: string };

export type ApplyDefinitionResult =
  | {
      readonly _tag: "Changed";
      readonly definition: CompositeDefinition;
      readonly added: string | undefined;
      readonly composites: Composites;
    }
  | { readonly _tag: "Refused"; readonly reason: string };

/**
 * The pipeline after `change`, and the id of the block an insert or a new source
 * added, which an editor selects. The id of a gate that a land's `how` brings
 * is not returned. A change the pipeline cannot take answers `refused`: a
 * rejoin that names a
 * block the pipeline lacks, a setting for another kind of block, a new exit
 * name the block already has, an exit added, renamed or removed on a command,
 * whose exits are its command's, a claim on a block that is no author, an
 * insert on a way out the pipeline lacks, a removal or a move of a block it
 * lacks, a position in the canvas's negative corner, or a placed block whose id is
 * taken or holds a `/`. Any other change that names a block, wire or exit the pipeline
 * lacks leaves it as it was.
 *
 * `composites` are the definitions the drawing may use: InsertOn of a
 * composite, Unpack and landing-gate placement read them; MakeComposite
 * refuses a name that is already among them and returns the new definition.
 * `kinds` are the command kinds a command block may name.
 *
 * `outs` are exit ids a definition draft may wire to as `out:<id>`.
 */
export const applyChange = (
  pipeline: Drawing,
  change: PipelineChange,
  composites: Composites,
  outs: ReadonlySet<string>,
  kinds: CommandKinds,
): ApplyResult => {
  const changed = (next: Drawing, added?: string, created: Composites = {}) =>
    ({
      _tag: "Changed",
      pipeline: next,
      added: added === "" ? undefined : added,
      composites: created,
    }) as const;
  switch (change._tag) {
    case "InsertOn": {
      const unknown = choiceProblem(change._tag, change.kind, change.of, composites, kinds);
      if (unknown !== undefined) return { _tag: "Refused", reason: unknown };
      const inserted = insertOn(pipeline, change.wire, change.kind, change.of, composites, kinds);
      return inserted === undefined
        ? {
            _tag: "Refused",
            reason: `${change.wire.from} has no way out ${change.wire.port}`,
          }
        : changed(inserted.pipeline, inserted.id);
    }
    case "Place": {
      const unknown = choiceProblem(change._tag, change.kind, change.of, composites, kinds);
      if (unknown !== undefined) return { _tag: "Refused", reason: unknown };
      if (change.id.trim() === "" || change.id.includes("/")) {
        return { _tag: "Refused", reason: `"${change.id}" is no block id: name it, with no "/"` };
      }
      if (pipeline.nodes.some((node) => node.id === change.id)) {
        return { _tag: "Refused", reason: `the pipeline already has a block ${change.id}` };
      }
      const placed = placeBlock(pipeline, change.kind, change.id, change.of, composites, kinds);
      if (placed === undefined) {
        return { _tag: "Refused", reason: `the block ${change.id} cannot be placed` };
      }
      if (change.at !== undefined) {
        const refusal = positionRefusal(change.at);
        if (refusal !== undefined) return { _tag: "Refused", reason: refusal };
        return changed(move(placed, change.id, change.at), change.id);
      }
      return changed(placed, change.id);
    }
    case "Move": {
      const refusal = positionRefusal(change);
      if (refusal !== undefined) return { _tag: "Refused", reason: refusal };
      return pipeline.nodes.some((node) => node.id === change.id)
        ? changed(move(pipeline, change.id, change))
        : { _tag: "Refused", reason: `the pipeline has no block ${change.id}` };
    }
    case "Turn":
      return pipeline.nodes.some((node) => node.id === change.id)
        ? changed(turn(pipeline, change.id, change.facing))
        : { _tag: "Refused", reason: `the pipeline has no block ${change.id}` };
    case "Remove":
      return pipeline.nodes.some((node) => node.id === change.id)
        ? changed(remove(pipeline, change.id))
        : { _tag: "Refused", reason: `the pipeline has no block ${change.id}` };
    case "AddRoute":
      return changed(addRoute(pipeline, change.router, change.when));
    case "RemoveRoute":
      return changed(removeRoute(pipeline, change.router, change.index));
    case "Rejoin": {
      const rejoined = rejoin(pipeline, change.wire, change.to, outs, composites);
      return rejoined._tag === "Some"
        ? changed(rejoined.value)
        : {
            _tag: "Refused",
            reason: `${change.wire.from} cannot lead to ${change.to}: one of them is not in the pipeline`,
          };
    }
    case "AddSource": {
      const added = addSource(pipeline, change.filter);
      return changed(added.pipeline, added.id);
    }
    case "SwapEnd":
      return changed(swapEnd(pipeline, change.id));
    case "Configure": {
      const node = pipeline.nodes.find((one) => one.id === change.id);
      return node !== undefined && node.kind !== change.setting.kind
        ? {
            _tag: "Refused",
            reason: `${change.id} is a ${node.kind}, so it takes no ${change.setting.kind} setting`,
          }
        : changed(configure(pipeline, change.id, change.setting, composites));
    }
    case "AddExit":
    case "RenameExit": {
      const name = change._tag === "AddExit" ? change.name : change.to;
      const refusal = exitRefusal(pipeline, change.id, name);
      if (refusal !== undefined) return { _tag: "Refused", reason: refusal };
      return changed(
        change._tag === "AddExit"
          ? addExit(pipeline, change.id, change.name)
          : renameExit(pipeline, change.id, change.name, change.to),
      );
    }
    case "RemoveExit": {
      const refusal = exitRefusal(pipeline, change.id, undefined);
      return refusal !== undefined
        ? { _tag: "Refused", reason: refusal }
        : changed(removeExit(pipeline, change.id, change.name));
    }
    case "ChargeExit":
      return pipeline.nodes.some((node) => node.id === change.id && node.kind === "land")
        ? { _tag: "Refused", reason: `${change.id} is a land, and a landing charges no one` }
        : changed(chargeExit(pipeline, change.id, change.name, change.fails));
    case "SetEmpty": {
      const node = pipeline.nodes.find((one) => one.id === change.id);
      return change.empty !== undefined && (node?.kind !== "agent" || node.role !== "author")
        ? { _tag: "Refused", reason: `${change.id} is no author, and only an author claims` }
        : changed(setEmpty(pipeline, change.id, change.name, change.empty));
    }
    case "SetBlocked": {
      const node = pipeline.nodes.find((one) => one.id === change.id);
      return change.blocked !== undefined && node?.kind !== "agent"
        ? { _tag: "Refused", reason: `${change.id} is no agent, and only an agent names a wall` }
        : changed(setBlocked(pipeline, change.id, change.name, change.blocked));
    }
    case "MakeComposite": {
      const made = madeComposite(pipeline, change, composites);
      return made._tag === "Refused" ? made : changed(made.pipeline, made.id, made.composites);
    }
    case "Unpack": {
      const unpacked = unpack(pipeline, change.id, composites);
      return unpacked._tag === "Refused" ? unpacked : changed(unpacked.pipeline);
    }
    case "SetParam": {
      const node = pipeline.nodes.find((one) => one.id === change.id);
      return node?.kind !== "composite"
        ? { _tag: "Refused", reason: `${change.id} is not a composite instance` }
        : changed(setParam(pipeline, change.id, change.name, change.value));
    }
  }
};

/**
 * The definition after `change`. Pipeline verbs act on its blocks, with each
 * of its exits valid as `out:<id>`. A definition holds no source.
 */
export const applyDefinitionChange = (
  definition: CompositeDefinition,
  change: CompositeChange,
  composites: Composites,
  kinds: CommandKinds,
): ApplyDefinitionResult => {
  // A definition draws its blocks by the belt layout and stores no positions;
  // a position is part of one project's drawing, not of the shared definition.
  if (
    change._tag === "Move" ||
    change._tag === "Turn" ||
    (change._tag === "Place" && change.at !== undefined)
  ) {
    return { _tag: "Refused", reason: "a composite definition has no drawing positions" };
  }
  // Removing a block an entry names would leave the entry at nothing, which no
  // later edit can repair without first pointing the entry elsewhere.
  if (change._tag === "Remove") {
    const entry = definition.entries.find((one) => blockOf(one.block) === change.id);
    if (entry !== undefined) {
      return {
        _tag: "Refused",
        reason: `${change.id} is the block of the entry ${entry.id}: point the entry at another block (SetEntry) or remove the entry first`,
      };
    }
  }
  switch (change._tag) {
    case "MakeComposite": {
      const made = madeComposite(
        { nodes: definition.blocks },
        change,
        composites,
        definition.entries,
      );
      if (made._tag === "Refused") return made;
      return {
        _tag: "Changed",
        definition: {
          ...definition,
          blocks: made.pipeline.nodes,
          entries: followed(definition.entries, made.reaches),
        },
        added: made.id,
        composites: made.composites,
      };
    }
    case "Unpack": {
      const unpacked = unpack({ nodes: definition.blocks }, change.id, composites);
      if (unpacked._tag === "Refused") return unpacked;
      return {
        _tag: "Changed",
        definition: {
          ...definition,
          blocks: unpacked.pipeline.nodes,
          entries: followed(definition.entries, unpacked.reaches),
        },
        added: undefined,
        composites: {},
      };
    }
    case "AddParam": {
      const added = addParam(definition, change);
      return added._tag === "Refused"
        ? added
        : { _tag: "Changed", definition: added.definition, added: undefined, composites: {} };
    }
    case "RemoveParam":
      return {
        _tag: "Changed",
        definition: removeParam(definition, change.name),
        added: undefined,
        composites: {},
      };
    case "RenameCompositeExit": {
      const renamed = renameCompositeExit(definition, change.id, change.name);
      return renamed._tag === "Refused"
        ? renamed
        : { _tag: "Changed", definition: renamed.definition, added: undefined, composites: {} };
    }
    case "AddEntry":
    case "RemoveEntry":
    case "RenameEntry":
    case "SetEntry": {
      const done =
        change._tag === "AddEntry"
          ? addEntry(definition, change.block, change.name)
          : change._tag === "RemoveEntry"
            ? removeEntry(definition, change.id)
            : change._tag === "RenameEntry"
              ? renameEntry(definition, change.id, change.name)
              : setEntry(definition, change.id, change.block);
      return done._tag === "Refused"
        ? done
        : { _tag: "Changed", definition: done.definition, added: undefined, composites: {} };
    }
    case "AddSource":
      return { _tag: "Refused", reason: "a composite definition holds no source" };
    default: {
      const outs = new Set(definition.exits.map((exit) => exit.id));
      const result = applyChange({ nodes: definition.blocks }, change, composites, outs, kinds);
      if (result._tag === "Refused") return result;
      return {
        _tag: "Changed",
        definition: { ...definition, blocks: result.pipeline.nodes },
        added: result.added,
        composites: result.composites,
      };
    }
  }
};

/**
 * Packs the selected blocks into a new definition named `change.name`. A
 * definition draft passes its entry, which no wire in the drawing names.
 */
const madeComposite = (
  pipeline: Drawing,
  change: { readonly ids: ReadonlyArray<string>; readonly name: string },
  composites: Composites,
  definitionEntries: ReadonlyArray<CompositeEntry> = [],
):
  | {
      readonly _tag: "Changed";
      readonly pipeline: Drawing;
      readonly id: string;
      readonly composites: Composites;
      readonly reaches: ReadonlyMap<string, string>;
    }
  | { readonly _tag: "Refused"; readonly reason: string } => {
  if (composites[change.name] !== undefined) {
    return { _tag: "Refused", reason: `a composite named ${change.name} already exists` };
  }
  const made = makeComposite(pipeline, change.ids, change.name, composites, definitionEntries);
  return made._tag === "Refused"
    ? made
    : {
        _tag: "Changed",
        pipeline: made.pipeline,
        id: made.id,
        composites: { [change.name]: made.definition },
        reaches: made.reaches,
      };
};

/** The entries after a change moved the wire targets they name: each target in `reaches` is replaced. */
const followed = (
  entries: ReadonlyArray<CompositeEntry>,
  reaches: ReadonlyMap<string, string>,
): ReadonlyArray<CompositeEntry> =>
  entries.map((entry) => ({ ...entry, block: reaches.get(entry.block) ?? entry.block }));

/** Why a drawing position cannot stand: the canvas has no negative coordinates. */
const positionRefusal = (at: { readonly x: number; readonly y: number }): string | undefined =>
  at.x < 0 || at.y < 0
    ? `(${at.x}, ${at.y}) is no drawing position: both are zero or more`
    : undefined;

/**
 * Why an exit cannot be added, renamed to `name`, or (with no name) removed on
 * block `id`: a command's exits are its command's, a legacy check's are fixed,
 * and two exits of one block may not share a name, since a port names its exit
 * by name.
 */
const exitRefusal = (pipeline: Drawing, id: string, name: string | undefined) => {
  const node = pipeline.nodes.find((one) => one.id === id);
  if (node?.kind === "command") {
    return `${id} is a command, and its exits are the command's`;
  }
  if (node?.kind === "check") {
    return `${id} is a check, which is deleted; draw a command block with of "check"`;
  }
  if (node?.kind === "land") {
    return `${id} is a land, whose one exit is landed; configure the land to go on past it`;
  }
  if (node?.kind === "agent" && node.exits.some((exit) => exit.name === name)) {
    return `${id} already has an exit named ${name}`;
  }
  return undefined;
};

/** Why a new block cannot be made: no definition or command named, or one that is unknown. */
const choiceProblem = (
  verb: "InsertOn" | "Place",
  kind: string,
  of: string | undefined,
  composites: Composites,
  kinds: CommandKinds,
): string | undefined => {
  if (kind === "composite") {
    if (of === undefined) return `${verb} of a composite needs of`;
    return composites[of] === undefined ? `the definition ${of} is unknown` : undefined;
  }
  if (kind === "command") {
    if (of === undefined) return `${verb} of a command needs of`;
    return kinds[of] === undefined ? `the command ${of} is unknown` : undefined;
  }
  return undefined;
};
