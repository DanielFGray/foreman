/**
 * What the open-terminal plugin asks of its machine: which programs it may
 * start, and how to start one as a plain hc terminal in a project's herdr-app
 * tab. Everything here is a plain terminal (`hc run`), not a foreman dispatch,
 * so it carries no `fm.*` label and no task.
 */
import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import { harnessProgram } from "foreman/harness";

/** One thing the operator may start: a label to show and the argv to run. Empty argv is the shell. */
export interface Program {
  readonly name: string;
  readonly argv: ReadonlyArray<string>;
}

export const SHELL: Program = { name: "shell", argv: [] };

/** The programs on offer: a shell, then one per harness kind foreman's ladder uses. */
export const programsOf = (kinds: ReadonlyArray<string>): ReadonlyArray<Program> => [
  SHELL,
  ...[...new Set(kinds)].map((kind) => ({ name: kind, argv: [harnessProgram(kind)] })),
];

const Ladder = Schema.Struct({ rungs: Schema.Array(Schema.Struct({ harness: Schema.String })) });

/**
 * The harness kinds foreman knows, as `foreman ladder --json` names them. A
 * foreman that cannot answer leaves the shell as the only program.
 */
export const readHarnesses = async (
  run: (argv: ReadonlyArray<string>) => Promise<string> = exec,
): Promise<ReadonlyArray<Program>> => {
  try {
    const ladder = Schema.decodeUnknownSync(Ladder)(
      JSON.parse(await run(["foreman", "ladder", "--json"])),
    );
    return programsOf(ladder.rungs.map((rung) => rung.harness));
  } catch {
    return [SHELL];
  }
};

const Listing = Schema.Struct({
  terminals: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      cwd: Schema.optional(Schema.String),
      where: Schema.optional(Schema.String),
    }),
  ),
});

const Described = Schema.Struct({
  labels: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

export interface Placement {
  readonly space: string;
  readonly tab: string | undefined;
}

/** True when a terminal listing entry belongs to `project`: its `where` names it, or its folder is under `directory`. */
export const belongsTo = (
  terminal: { readonly cwd?: string | undefined; readonly where?: string | undefined },
  project: string,
  directory: string,
): boolean => {
  if (terminal.where !== undefined) return terminal.where.split(" / ")[0] === project;
  const cwd = terminal.cwd ?? "";
  const root = directory.replace(/\/+$/, "");
  return cwd === root || cwd.startsWith(`${root}/`);
};

/**
 * The herdr-app space and tab of the project's first local terminal that has
 * a space, so a new terminal appears beside the project's others. None when
 * the project has no terminal in a herdr-app window.
 */
export const placementOf = async (
  project: string,
  directory: string,
  run: (argv: ReadonlyArray<string>) => Promise<string> = exec,
): Promise<Placement | undefined> => {
  const listing = Schema.decodeUnknownSync(Listing)(JSON.parse(await run(["hc", "ls", "--json"])));
  // Another machine's terminals ("machine/t7") are in another herdr-app window.
  const own = listing.terminals.filter(
    (terminal) => !terminal.address.includes("/") && belongsTo(terminal, project, directory),
  );
  for (const { address } of own) {
    const { labels } = Schema.decodeUnknownSync(Described)(
      JSON.parse(await run(["hc", "get", address, "--json"])),
    );
    const space = labels?.["herdr.space"];
    if (space !== undefined) return { space, tab: labels?.["herdr.tab"] };
  }
  return undefined;
};

/** A herdr-app id: its prefix and 32 hex digits. */
export const newId = (prefix: "sp" | "tb"): string => prefix + randomUUID().replaceAll("-", "");

/** The labels that put a terminal in `placement`, or in a space and tab of its own. */
export const labelsOf = (placement: Placement | undefined): ReadonlyArray<string> => {
  const space = placement?.space ?? newId("sp");
  // A space with no tab gets a tab from herdr-app, so the tab label is left out then.
  const tab = placement === undefined ? newId("tb") : placement.tab;
  return [`herdr.space=${space}`, ...(tab === undefined ? [] : [`herdr.tab=${tab}`])];
};

/** The `hc run` arguments that start `program` in `directory` with `labels`, detached from the caller. */
export const runArgv = (
  program: Program,
  directory: string,
  labels: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  "hc",
  "run",
  "--bg",
  "--json",
  // The plugin host is no terminal's parent: the terminal must outlive it.
  "--no-parent",
  "--cwd",
  directory,
  ...labels.flatMap((label) => ["--label", label]),
  ...(program.argv.length === 0 ? [] : ["--", ...program.argv]),
];

const Started = Schema.Struct({ address: Schema.String });

/** Start `program` in `project`'s herdr-app tab, or in a new one; returns the new terminal's address. */
export const openTerminal = async (
  request: { readonly project: string; readonly directory: string; readonly program: Program },
  run: (argv: ReadonlyArray<string>) => Promise<string> = exec,
): Promise<string> => {
  const placement = await placementOf(request.project, request.directory, run);
  const out = await run(runArgv(request.program, request.directory, labelsOf(placement)));
  return Schema.decodeUnknownSync(Started)(JSON.parse(out)).address;
};

/** Run a program to completion and return its standard output; a nonzero exit rejects with its standard error. */
export const exec = async (argv: ReadonlyArray<string>): Promise<string> => {
  const child = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${code}: ${err.trim()}`);
  return out;
};
