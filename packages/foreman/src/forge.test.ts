import { describe, expect, test } from "@effect/vitest";
import { isPublicRemote } from "./forge.ts";

describe("isPublicRemote", () => {
  test.each([
    "https://github.com/owner/repo.git",
    "git@github.com:owner/repo.git",
    "ssh://git@gitlab.com/owner/repo.git",
    "https://user@codeberg.org:443/owner/repo.git",
    "https://git.bitbucket.org/owner/repo.git",
  ])("%s is public", (url) => {
    expect(isPublicRemote(url)).toBe(true);
  });

  test.each([
    "ssh://forge.example.net/srv/git/repo.git",
    "git@forge.example.net:owner/repo.git",
    "https://forge.example.net:3000/owner/repo.git",
    "/srv/git/repo.git",
    "../repo.git",
  ])("%s is not public", (url) => {
    expect(isPublicRemote(url)).toBe(false);
  });

  test("a host that only contains a public name is not public", () => {
    expect(isPublicRemote("https://notgithub.com.example.net/owner/repo.git")).toBe(false);
  });
});
