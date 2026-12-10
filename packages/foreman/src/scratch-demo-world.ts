import { scratchWorld } from "./scratch-world.ts";

/**
 * A scratch world with one project, `demo`, made the moment this module is
 * imported. A test file imports it before every other foreman module: some
 * of them read `TASKS_DB` and the other paths when they load, so a world made
 * after the imports would leave them on the operator's own files.
 */
export const world = scratchWorld("demo");
