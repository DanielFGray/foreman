import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { Duration, Effect, Fiber, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { BunServices } from "@effect/platform-bun";
import { TestClock } from "effect/testing";
import { linearAuth, login, tokenPath, type LinearOAuth } from "./linear-auth.ts";
import { waitFor } from "./test-wait.ts";

/**
 * A local stand-in for Linear's token endpoint, which records every grant it
 * is sent. It stops when the test ends, or earlier through `stop`.
 */
const fakeTokenEndpoint = Effect.gen(function* () {
  const grants: Array<Record<string, string>> = [];
  let issued = 0;
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        fetch: async (request) => {
          const grant = Object.fromEntries(new URLSearchParams(await request.text()));
          grants.push(grant);
          if (grant["refresh_token"] === "revoked")
            return new Response("invalid_grant", { status: 400 });
          if (grant["refresh_token"] === "unavailable")
            return new Response("down", { status: 503 });
          if (grant["refresh_token"] === "silent") return new Promise<Response>(() => {});
          issued++;
          return Response.json({
            access_token: `access-${issued}`,
            refresh_token: `refresh-${issued}`,
            expires_in: 3600,
            token_type: "Bearer",
            scope: "read,write",
          });
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  );
  const oauth: LinearOAuth = {
    authorizeUrl: "https://linear.example/oauth/authorize",
    tokenUrl: `http://localhost:${server.port}/oauth/token`,
    callbackPort: 0,
  };
  return { grants, oauth, stop: Effect.promise(() => server.stop(true)) };
});

/** Collects what `console.log` prints until the test ends. */
const printedLines = Effect.gen(function* () {
  const printed: Array<string> = [];
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      vi
        .spyOn(console, "log")
        .mockImplementation((line: unknown) => void printed.push(String(line))),
    ),
    (log) => Effect.sync(() => log.mockRestore()),
  );
  return printed;
});

const platform = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer);

let config: string;
const saved = { ...process.env };

beforeEach(() => {
  config = mkdtempSync(`${tmpdir()}/foreman-linear-`);
  process.env["XDG_CONFIG_HOME"] = config;
  process.env["FOREMAN_LINEAR_CLIENT_ID"] = "client-1";
  delete process.env["LINEAR_API_KEY"];
});

afterEach(() => {
  process.env = { ...saved };
  rmSync(config, { recursive: true, force: true });
});

const writeStored = (expiresAt: number, refreshToken = "refresh-0") => {
  mkdirSync(`${config}/foreman`, { recursive: true });
  writeFileSync(tokenPath(), JSON.stringify({ accessToken: "access-0", refreshToken, expiresAt }));
};

describe("foreman linear login", () => {
  it.live(
    "runs PKCE: the callback's code and the verifier of the printed challenge buy a 0600 token file",
    () =>
      Effect.gen(function* () {
        const endpoint = yield* fakeTokenEndpoint;
        const printed = yield* printedLines;
        const run = yield* Effect.forkChild(login(endpoint.oauth).pipe(Effect.provide(platform)));
        yield* waitFor(
          Effect.sync(() => printed.some((line) => line.includes("oauth/authorize"))),
          "the authorize URL",
        );
        const authorize = new URL(
          printed
            .join("\n")
            .split("\n")
            .find((line) => line.startsWith("https://"))!,
        );
        expect(authorize.searchParams.get("client_id")).toBe("client-1");
        expect(authorize.searchParams.get("scope")).toBe("read,write");
        expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
        const redirect = authorize.searchParams.get("redirect_uri")!;
        expect((yield* Effect.promise(() => fetch(`${redirect}?code=the-code`))).ok).toBe(true);
        yield* Fiber.join(run);

        const [grant] = endpoint.grants;
        expect(grant).toMatchObject({
          grant_type: "authorization_code",
          code: "the-code",
          client_id: "client-1",
          redirect_uri: redirect,
        });
        const challenge = new Bun.CryptoHasher("sha256")
          .update(grant!["code_verifier"]!)
          .digest("base64url");
        expect(challenge).toBe(authorize.searchParams.get("code_challenge")!);
        expect(statSync(tokenPath()).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(tokenPath(), "utf8"))).toMatchObject({
          accessToken: "access-1",
          refreshToken: "refresh-1",
        });
      }),
  );

  it.live("with LINEAR_API_KEY set, starts no flow and writes no file", () =>
    Effect.gen(function* () {
      process.env["LINEAR_API_KEY"] = "lin_api_key";
      const endpoint = yield* fakeTokenEndpoint;
      yield* printedLines;
      yield* login(endpoint.oauth).pipe(Effect.provide(platform));
      expect(endpoint.grants).toEqual([]);
      expect(existsSync(tokenPath())).toBe(false);
    }),
  );

  it.live("with no client id and no key, says how to register the app and its callback URL", () =>
    Effect.gen(function* () {
      delete process.env["FOREMAN_LINEAR_CLIENT_ID"];
      const endpoint = yield* fakeTokenEndpoint;
      const error = yield* login({ ...endpoint.oauth, callbackPort: 34338 }).pipe(
        Effect.flip,
        Effect.provide(platform),
      );
      expect(error.detail).toContain("http://localhost:34338/callback");
      expect(error.detail).toContain("FOREMAN_LINEAR_CLIENT_ID");
    }),
  );
});

describe("LinearAuth.token", () => {
  it.live("LINEAR_API_KEY is the token, with no file and no request", () =>
    Effect.gen(function* () {
      process.env["LINEAR_API_KEY"] = "lin_api_key";
      const endpoint = yield* fakeTokenEndpoint;
      const token = yield* Effect.flatMap(linearAuth(endpoint.oauth), (auth) => auth.token).pipe(
        Effect.provide(platform),
      );
      expect(token).toBe("lin_api_key");
      expect(endpoint.grants).toEqual([]);
    }),
  );

  it.live("with no token, fails with the login reason and starts no browser flow", () =>
    Effect.gen(function* () {
      const endpoint = yield* fakeTokenEndpoint;
      const error = yield* Effect.flatMap(linearAuth(endpoint.oauth), (auth) =>
        Effect.flip(auth.token),
      ).pipe(Effect.provide(platform));
      expect(error.detail).toContain("run `foreman linear login`");
      expect(endpoint.grants).toEqual([]);
    }),
  );

  it.effect(
    "refreshes 30 minutes early, once for two calls in one tick, and keeps the file 0600",
    () =>
      Effect.gen(function* () {
        const endpoint = yield* fakeTokenEndpoint;
        writeStored(Duration.toMillis(Duration.hours(1)));
        const auth = yield* linearAuth(endpoint.oauth).pipe(Effect.provide(platform));
        expect(yield* auth.token).toBe("access-0");
        yield* TestClock.adjust(Duration.minutes(29));
        expect(yield* auth.token).toBe("access-0");
        expect(endpoint.grants).toEqual([]);

        yield* TestClock.adjust(Duration.minutes(2));
        const both = yield* Effect.all([auth.token, auth.token], { concurrency: 2 });
        expect(both).toEqual(["access-1", "access-1"]);
        expect(endpoint.grants).toEqual([
          { grant_type: "refresh_token", refresh_token: "refresh-0", client_id: "client-1" },
        ]);
        expect(statSync(tokenPath()).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(tokenPath(), "utf8")).refreshToken).toBe("refresh-1");
      }),
  );

  /** The failure of a token read whose refresh fails, after `during` runs beside it. */
  const refreshFailure = (oauth: LinearOAuth, during: Effect.Effect<void> = Effect.void) =>
    Effect.gen(function* () {
      const auth = yield* linearAuth(oauth);
      const fiber = yield* Effect.forkChild(Effect.flip(auth.token));
      yield* during;
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(platform));

  it.effect("Linear refusing the refresh token (4xx) removes the token file", () =>
    Effect.gen(function* () {
      const endpoint = yield* fakeTokenEndpoint;
      writeStored(0, "revoked");
      const error = yield* refreshFailure(endpoint.oauth);
      expect(error.detail).toContain("Linear refused the refresh token");
      expect(existsSync(tokenPath())).toBe(false);
    }),
  );

  it.effect("a 5xx answer keeps the token file and fails this read", () =>
    Effect.gen(function* () {
      const endpoint = yield* fakeTokenEndpoint;
      writeStored(0, "unavailable");
      const error = yield* refreshFailure(endpoint.oauth);
      expect(error.detail).toContain("HTTP 503");
      expect(existsSync(tokenPath())).toBe(true);
    }),
  );

  it.effect("a network error keeps the token file and fails this read", () =>
    Effect.gen(function* () {
      const endpoint = yield* fakeTokenEndpoint;
      yield* endpoint.stop;
      writeStored(0);
      const error = yield* refreshFailure(endpoint.oauth);
      expect(error.detail).toContain("Linear token request failed");
      expect(existsSync(tokenPath())).toBe(true);
    }),
  );

  it.effect("a refresh with no answer times out at 30 seconds and keeps the token file", () =>
    Effect.gen(function* () {
      const endpoint = yield* fakeTokenEndpoint;
      writeStored(0, "silent");
      const error = yield* refreshFailure(
        endpoint.oauth,
        Effect.gen(function* () {
          yield* waitFor(
            Effect.sync(() => endpoint.grants.length > 0),
            "the token request",
          );
          yield* TestClock.adjust(Duration.seconds(30));
        }),
      );
      expect(error.detail).toContain("Linear token request failed");
      expect(existsSync(tokenPath())).toBe(true);
    }),
  );
});
