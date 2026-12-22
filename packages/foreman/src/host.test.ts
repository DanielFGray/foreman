import { expect, layer } from "@effect/vitest";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Schedule, Schema as S } from "effect";
import { git } from "./git-fixture.ts";
import { Published } from "./published-schema.ts";
import { HANG_GUARD_MILLIS } from "./test-wait.ts";

layer(BunServices.layer, { excludeTestServices: true })("foreman serve's host restart", (it) => {
  it.effect(
    "keeps serving through a mod-only commit, publishes setup failure, retries, and exits after setup passes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-host-process-" });
        const sourcePackage = join(import.meta.dirname, "..");
        const packageDirectory = join(root, "packages", "foreman");
        const configDirectory = join(root, "config");
        const stateDirectory = join(root, "state");
        const fakeBin = join(root, "bin");
        const configFile = join(configDirectory, "config.jsonc");
        const database = join(root, "tasks.db");
        const stateFile = join(stateDirectory, "serve.json");
        const setupAttempts = join(root, "setup-attempts.txt");
        const stdoutFile = join(root, "serve.stdout");
        const stderrFile = join(root, "serve.stderr");

        yield* fs.makeDirectory(join(root, "packages"), { recursive: true });
        yield* Effect.promise(() =>
          cp(sourcePackage, packageDirectory, {
            recursive: true,
            filter: (source) => !source.split("/").includes("node_modules"),
          }),
        );
        yield* fs.symlink(
          join(sourcePackage, "node_modules"),
          join(packageDirectory, "node_modules"),
        );
        yield* fs.writeFileString(join(root, ".gitignore"), "node_modules\n");
        yield* fs.makeDirectory(configDirectory, { recursive: true });
        yield* fs.makeDirectory(stateDirectory, { recursive: true });
        yield* fs.makeDirectory(fakeBin, { recursive: true });
        yield* fs.writeFileString(
          configFile,
          '{"pollSeconds":1,"otlpEndpoint":"http://127.0.0.1:9"}\n',
        );

        // Both read methods decode their own field and ignore the other field.
        yield* fs.writeFileString(
          join(fakeBin, "hc"),
          `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"terminals":[],"value":null}}'
`,
          { mode: 0o755 },
        );

        // The rig's seats run on opencode, so each tick reads opencode's login. The
        // machine's own opencode, under this empty HOME, takes longer to fail than
        // the wait below allows; serve reads no connection either way.
        yield* fs.writeFileString(join(fakeBin, "opencode"), "#!/bin/sh\nprintf '[]\\n'\n", {
          mode: 0o755,
        });

        const environment = {
          ...process.env,
          HOME: root,
          TASKS_DB: database,
          XDG_CONFIG_HOME: join(root, "config-home"),
          XDG_STATE_HOME: stateDirectory,
          XDG_DATA_HOME: join(root, "data"),
          FOREMAN_CONFIG: configFile,
          FOREMAN_STATE: stateFile,
          SETUP_ATTEMPTS: setupAttempts,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        };

        const [initializeCode, initializeOut, initializeErr] = yield* Effect.promise(() => {
          const initialize = Bun.spawn([process.execPath, "src/main.ts", "ladder", "list"], {
            cwd: packageDirectory,
            env: environment,
            stdout: "pipe",
            stderr: "pipe",
          });
          return Promise.all([
            initialize.exited,
            new Response(initialize.stdout).text(),
            new Response(initialize.stderr).text(),
          ]);
        });
        expect(initializeCode, `${initializeOut}\n${initializeErr}`).toBe(0);

        yield* Effect.promise(() =>
          Bun.$`sqlite3 ${database} < ${join(sourcePackage, "e2e", "registry.sql")}`.quiet(),
        );
        yield* fs.makeDirectory(join(root, "scripts"), { recursive: true });
        yield* fs.writeFileString(join(root, "scripts", "worktree-setup"), "#!/bin/sh\nexit 0\n", {
          mode: 0o755,
        });
        yield* fs.writeFileString(join(root, "version.txt"), "loaded\n");

        yield* git(root, "init", "-q", "-b", "trunk");
        yield* git(root, "add", "-A");
        yield* git(root, "commit", "-qm", "loaded code");
        const loadedCommit = yield* git(root, "rev-parse", "HEAD");

        const serve = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn([process.execPath, "src/main.ts", "serve"], {
              cwd: packageDirectory,
              env: environment,
              stdout: Bun.file(stdoutFile),
              stderr: Bun.file(stderrFile),
            }),
          ),
          (serve) =>
            serve.exitCode === null
              ? Effect.promise(() => {
                  serve.kill();
                  return serve.exited;
                })
              : Effect.void,
        );

        const readOr = (path: string) =>
          fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
        const output = Effect.all([readOr(stdoutFile), readOr(stderrFile)]).pipe(
          Effect.map(([out, err]) => `${out}\n${err}`),
        );
        const published = Effect.gen(function* () {
          if (!(yield* fs.exists(stateFile))) return undefined;
          return S.decodeUnknownSync(S.fromJsonString(Published))(
            yield* fs.readFileString(stateFile),
          );
        });
        const dieWithOutput = (reason: string) =>
          Effect.flatMap(output, (text) => Effect.die(new Error(`${reason}: ${text}`)));
        const waitForPublished = (predicate: (value: S.Schema.Type<typeof Published>) => boolean) =>
          Effect.gen(function* () {
            const value = yield* published;
            if (value !== undefined && predicate(value)) return value;
            if (serve.exitCode !== null) return yield* dieWithOutput("serve exited early");
            return yield* Effect.fail("not yet published" as const);
          }).pipe(
            // fixed wait: the poll cadence of the state file.
            Effect.retry(Schedule.spaced("50 millis")),
            Effect.timeoutOrElse({
              duration: HANG_GUARD_MILLIS,
              orElse: () => dieWithOutput("serve did not publish the expected state"),
            }),
          );

        const initial = yield* waitForPublished((value) => value.dispatcher?.state === "running");
        expect(initial.dispatcher?.state).toBe("running");
        expect(yield* fs.exists(setupAttempts)).toBe(false);

        // A commit to a herdr mod alone is not code serve runs: it keeps serving.
        yield* fs.makeDirectory(join(root, "packages", "foreman-herdr", "factory"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          join(root, "packages", "foreman-herdr", "factory", "mod-only.js"),
          "// mod\n",
        );
        yield* git(root, "add", "packages/foreman-herdr/factory/mod-only.js");
        yield* git(root, "commit", "-qm", "mod only");
        // fixed wait: a stretch in which serve must do nothing.
        yield* Effect.sleep("3 seconds");
        expect(serve.exitCode, yield* output).toBeNull();
        expect(yield* fs.exists(setupAttempts)).toBe(false);

        yield* fs.writeFileString(
          join(root, "scripts", "worktree-setup"),
          `#!/bin/sh
count=0
if [ -f "$SETUP_ATTEMPTS" ]; then count=$(cat "$SETUP_ATTEMPTS"); fi
count=$((count + 1))
printf '%s\\n' "$count" > "$SETUP_ATTEMPTS"
if [ "$count" -eq 1 ]; then echo 'install broke' >&2; exit 1; fi
`,
          { mode: 0o755 },
        );
        yield* fs.writeFileString(join(root, "version.txt"), "landed\n");
        yield* git(root, "add", "scripts/worktree-setup", "version.txt");
        yield* git(root, "commit", "-qm", "landed code");

        const failed = yield* waitForPublished((value) => value.dispatcher?.state === "failed");
        expect(failed.dispatcher).toMatchObject({
          state: "failed",
          detail: expect.stringContaining("checkout setup failed"),
        });
        expect(serve.exitCode).toBeNull();
        expect(yield* fs.readFileString(setupAttempts)).toBe("1\n");

        const exitCode = yield* Effect.promise(() => serve.exited).pipe(
          Effect.timeoutOrElse({
            duration: HANG_GUARD_MILLIS,
            orElse: () => dieWithOutput("serve did not restart after setup passed"),
          }),
        );
        expect(exitCode, yield* output).toBe(0);
        expect(yield* fs.readFileString(setupAttempts)).toBe("2\n");
        expect(yield* git(root, "rev-parse", "HEAD")).not.toBe(loadedCommit);
        expect((yield* published)?.dispatcher).toMatchObject({
          state: "failed",
          detail: expect.stringContaining("checkout setup failed"),
        });
      }),
  );
});
