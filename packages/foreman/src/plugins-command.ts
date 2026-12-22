import { Command, Flag } from "effect/cli";
import { Console, Effect, FileSystem } from "effect";

const skill = Flag.Boolean("skill").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Print how to write a plugin, then exit"),
);

/**
 * `foreman plugins --skill` prints `src/plugins-skill.md`: what an agent that
 * writes a panel needs (`docs/design/plugins.md`). Read at runtime, like
 * `foreman --skill`.
 */
export const pluginsCommand = Command.make("plugins", { skill }, ({ skill }) =>
  skill ? printSkill : Console.log("usage: foreman plugins --skill"),
).pipe(Command.withDescription("How to write a plugin that shows a panel of foreman"));

const printSkill = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.readFileString(`${import.meta.dirname}/plugins-skill.md`)),
  Effect.flatMap(Console.log),
);
