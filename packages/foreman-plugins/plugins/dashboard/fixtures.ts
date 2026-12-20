import { Effect, Stream, SubscriptionRef } from "effect";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin, type PluginHost } from "../../src/plugin-host.ts";
import type { FactoryToken, FactoryView } from "foreman/factory-view";
import { HANG_GUARD } from "foreman/test-wait";

export const token = (over: Partial<FactoryToken> = {}): FactoryToken => ({
  key: "ts-1",
  label: "Fix the belt",
  project: "demo",
  parent: null,
  lane: "queue",
  state: "waiting",
  node: null,
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal: null,
  startedAt: null,
  changes: null,
  ...over,
});

export const boxOf = (project: string, tokens: ReadonlyArray<FactoryToken>) => ({
  project,
  column: 0,
  row: 0,
  directory: `/work/${project}`,
  stopped: [],
  unreachable: null,
  tokens: [...tokens],
  stalls: {
    queue: IDLE_STALL,
    author: IDLE_STALL,
    review: IDLE_STALL,
    proof: IDLE_STALL,
    landing: IDLE_STALL,
  },
});

export const reading = (boxes: ReadonlyArray<ReturnType<typeof boxOf>>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  mode: "running",
  slots: 1,
  slotStalls: [],
  running: 0,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes: [...boxes],
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

/** Connect a factory and wait until the dashboard registers its project card. */
export const connectFactory = (host: PluginHost) =>
  Effect.gen(function* () {
    const factory = Stream.make(reading([boxOf("demo", [token({})])]));
    const provider = definePlugin({
      id: "provider",
      provide: [Factory],
      activate: (context) => context.provide(Factory, factory),
    });
    const before = yield* SubscriptionRef.get(host.views);
    yield* host.load(provider);
    yield* SubscriptionRef.changes(host.views).pipe(
      Stream.filter((views) => views.length > before.length),
      Stream.runHead,
      Effect.timeout(HANG_GUARD),
    );
    return provider.id;
  });

const IDLE_STALL = { _tag: "no-input", waiting: 0, why: null } as const;
