/**
 * The session errors opencode raises when an account has no allowance left
 * (`toSessionError` in opencode's core). `provider.rate-limit` is left out: it
 * is a throttle that opencode retries by itself.
 */
export const USAGE_WALLS: ReadonlySet<string> = new Set([
  "provider.free-limit",
  "provider.go-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.quota",
  "provider.chatgpt-limit",
]);

/**
 * The wall a failed execution's payload reports, as `<type>: <message>`, or
 * undefined when it failed for any other reason. The payload is read
 * structurally, because it comes from another program.
 */
export const wallOf = (payload: unknown): string | undefined => {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) return undefined;
  const { error } = payload;
  if (typeof error !== "object" || error === null || !("type" in error)) return undefined;
  const { type } = error;
  if (typeof type !== "string" || !USAGE_WALLS.has(type)) return undefined;
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  return message === "" ? type : `${type}: ${message}`;
};
