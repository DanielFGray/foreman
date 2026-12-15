/**
 * Code hosts whose remotes are public. foreman never pushes a landed target to
 * one: a project's `forge` names a remote the operator keeps private, and this
 * list is the check that the name was not pointed at a public host instead.
 */
const PUBLIC_HOSTS = ["github.com", "gitlab.com", "codeberg.org", "bitbucket.org"];

/**
 * The host a git remote URL names, or undefined for a local path. Covers the
 * URL form (`https://user@host:443/path`, `ssh://host/path`) and the scp form
 * (`user@host:path`).
 */
const hostOf = (url: string): string | undefined => {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(url);
  if (scheme !== null) return scheme[1]?.toLowerCase();
  const scp = /^(?:[^@/]*@)?([^:/]+):/.exec(url);
  return scp?.[1]?.toLowerCase();
};

/**
 * Whether a remote URL is on a public code host. A local path is not: it is a
 * repository on this machine, which is what a private forge can be too.
 */
export const isPublicRemote = (url: string): boolean => {
  const host = hostOf(url);
  return (
    host !== undefined && PUBLIC_HOSTS.some((name) => host === name || host.endsWith(`.${name}`))
  );
};
