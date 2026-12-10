/**
 * The dispatcher's public surface.
 *
 * The service lives in `service.ts`; the pure model, the plan, the placement
 * rules and the fleet-state derivations are their own modules beside it. This
 * barrel is what the rest of foreman imports, so the module layout inside the
 * folder does not leak into every caller.
 */
export * from "./model.ts";
export * from "./fleet-state.ts";
export * from "./placement.ts";
export * from "./drain.ts";
export * from "./plan.ts";
export * from "./hold.ts";
export * from "./dispatch-plan.ts";
export * from "./service.ts";
