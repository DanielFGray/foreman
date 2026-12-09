# Example blueprints

Foreman draws no pipeline for you. A new project has an empty drawing and takes
no task until you draw one. These files are drawings you can copy as a start.
Each one is a `Drawing` exactly as `pipelines.json` stores it.

| File            | Where agents work                       | How it ends                        |
| --------------- | --------------------------------------- | ---------------------------------- |
| `worktree.json` | a separate worktree on the task branch  | land: merge onto the checkout      |
| `checkout.json` | the project checkout on the task branch | land: merge onto the checkout      |
| `direct.json`   | the project checkout, your own branch   | `done`: there is no branch to land |

Each runs author, then review, then its last block. A returned review goes back
to the author. See `docs/pipeline-engine.md` and `docs/workspace-blocks.md`.

## Copy one

1. Find the pipelines file: `$FOREMAN_PIPELINES`, else `pipelines.json` in
   foreman's config directory (`src/paths.ts`).
2. Paste the example's JSON into the `pipelines` map of that file, under the
   project's name. If the file does not exist, create it as
   `{"pipelines": {"<project>": <the example's JSON>}}`.
3. Run `foreman pipeline show <project>` to read it back. It lists any problem
   the drawing has. To check a file before you paste it, run
   `foreman pipeline check <file>`.

Or draw a project from nothing in the factory window: `+ source`, then place
blocks. The examples are one way to arrive at the same drawing.
