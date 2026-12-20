import { Option, Schema } from "effect";
import type { Item } from "./records.ts";

const ProtectedHold = Schema.Struct({
  id: Schema.String,
  target: Schema.String,
  base: Schema.String,
  tip: Schema.String,
  patch: Schema.String,
});
const decodeHold = Schema.decodeUnknownOption(Schema.fromJsonString(ProtectedHold));
export type ProtectedHold = typeof ProtectedHold.Type;

const PREFIX = "protected\n";
export const parkForProtection = (hold: ProtectedHold): string => PREFIX + JSON.stringify(hold);

export const protectedHoldOf = (parked: string | undefined): ProtectedHold | undefined =>
  parked?.startsWith(PREFIX)
    ? Option.getOrUndefined(decodeHold(parked.slice(PREFIX.length)))
    : undefined;

export const protectedDetails = (hold: ProtectedHold): string =>
  `Protected changes at ${hold.tip} against ${hold.target} (${hold.base})\n` +
  `Hold ${hold.id}\n\n${hold.patch}`;

export const PROTECTION_VERDICT = "foreman:protected";
export type ProtectionDecision = "approve" | "return";

export const protectedFingerprint = (target: string, patch: string): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify([target, patch])).digest("hex");

export const protectionVerdictOf = (runs: Item["runs"]): string | undefined =>
  Option.getOrUndefined(
    runs.findLast((run) => Option.contains(run.node, PROTECTION_VERDICT))?.notes ?? Option.none(),
  );

export const RETURNED_PROTECTION = "returned";
