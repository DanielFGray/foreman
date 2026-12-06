/**
 * The ordered queue of pipeline requests for one project. It lives outside the
 * editor's React tree, so a Save or Discard the operator pressed still reaches
 * the server after the project route unmounts. The editor only mirrors the
 * queue's state and hears about the answers while it is mounted.
 */
import { Exit } from "effect";
import type { PipelineChange } from "foreman/pipeline-edit";
import type { Flow, PipelineEditView, ShownPipeline } from "foreman/pipeline-view";
import { reasonOf } from "./reason.ts";

/** A request the editor sends to the server. */
export type PipelineRequest =
  | { readonly _tag: "Edit"; readonly change: PipelineChange }
  | { readonly _tag: "Save" }
  | { readonly _tag: "Discard" };

/** A queued request, with the flow the edit was dropped in. */
export type QueuedRequest = {
  readonly id: number;
  readonly request: PipelineRequest;
  readonly flow: Flow;
};

/** How a request settled; the queue reads this, so it holds no Effect errors. */
export type PipelineOutcome<A> =
  | { readonly _tag: "Ok"; readonly value: A }
  | { readonly _tag: "Failed"; readonly reason: string };

/** Normalizes an RPC Exit into the queue's own outcome. */
export const outcomeOf = <A, E extends { readonly message: string }>(
  exit: Exit.Exit<A, E>,
): PipelineOutcome<A> =>
  Exit.isSuccess(exit)
    ? { _tag: "Ok", value: exit.value }
    : { _tag: "Failed", reason: reasonOf(exit.cause) };

/**
 * The RPC calls the queue makes. Installed once from a component above the
 * routes, so it outlives every editor.
 */
export type PipelineCalls = {
  readonly edit: (
    project: string,
    change: PipelineChange,
    flow: Flow,
  ) => Promise<PipelineOutcome<PipelineEditView>>;
  readonly save: (project: string) => Promise<PipelineOutcome<string>>;
  readonly discard: (project: string) => Promise<PipelineOutcome<string>>;
};

/** What the editor draws from the queue. */
export type QueueState = {
  readonly pending: ReadonlyArray<QueuedRequest>;
  readonly message: string | null;
  /** Identifies a fresh stream subscription after the queue drains. */
  readonly revision: number;
};

/**
 * What the queue tells a mounted editor after an answer. The id is the queued
 * request's, so an editor applies only the answers to requests it queued and a
 * later mount ignores an answer that was in flight when it mounted.
 */
export type QueueEvent = { readonly id: number } & (
  | { readonly _tag: "Edit answered"; readonly answer: ShownPipeline }
  | { readonly _tag: "Discarded" }
);

type Listener = () => void;
type EventListener = (event: QueueEvent) => void;

const EMPTY: ReadonlyArray<QueuedRequest> = [];

class ProjectQueue {
  private queue: ReadonlyArray<QueuedRequest> = EMPTY;
  private nextId = 0;
  private draining = false;
  private message: string | null = null;
  private revision = 0;
  private state: QueueState = {
    pending: this.queue,
    message: this.message,
    revision: this.revision,
  };
  private readonly listeners = new Set<Listener>();
  private readonly eventListeners = new Set<EventListener>();

  constructor(private readonly project: string) {}

  readonly snapshot = (): QueueState => this.state;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly onEvent = (listener: EventListener): (() => void) => {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  };

  /** Adds a request; the drain loop sends it after every request before it. */
  enqueue(request: PipelineRequest, flow: Flow): number {
    const id = this.nextId;
    this.queue = [...this.queue, { id, request, flow }];
    this.nextId += 1;
    this.message = null;
    this.emit();
    void this.drain();
    return id;
  }

  /** Starts the loop after the calls arrive, for requests queued before then. */
  kick(): void {
    void this.drain();
  }

  private emit(): void {
    this.state = { pending: this.queue, message: this.message, revision: this.revision };
    for (const listener of Array.from(this.listeners)) listener();
  }

  private emitEvent(event: QueueEvent): void {
    for (const listener of Array.from(this.eventListeners)) listener(event);
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        if (calls === undefined) return;
        const head = this.queue[0]!;
        switch (head.request._tag) {
          case "Edit": {
            const outcome = await calls.edit(this.project, head.request.change, head.flow);
            if (outcome._tag === "Ok") {
              this.queue = this.queue.slice(1);
              this.emitEvent({
                _tag: "Edit answered",
                answer: outcome.value,
                id: head.id,
              });
              this.emit();
            } else {
              // The edits after a refused one were drawn over it, so they go.
              // A Save would write that incomplete set, so it goes too; a
              // Discard does not depend on the drops and still runs.
              this.queue = this.queue.slice(1).filter(({ request }) => request._tag === "Discard");
              this.message = `Edit not saved: ${outcome.reason}`;
              this.emit();
            }
            break;
          }
          case "Save": {
            const outcome = await calls.save(this.project);
            this.queue = this.queue.slice(1);
            this.message = outcome._tag === "Ok" ? "Saved." : `Save not written: ${outcome.reason}`;
            this.emit();
            break;
          }
          case "Discard": {
            const outcome = await calls.discard(this.project);
            this.queue = this.queue.slice(1);
            this.message =
              outcome._tag === "Ok" ? "Discarded." : `Discard not done: ${outcome.reason}`;
            this.emit();
            if (outcome._tag === "Ok") this.emitEvent({ _tag: "Discarded", id: head.id });
            break;
          }
        }
      }
    } finally {
      this.draining = false;
      if (this.queue.length === 0) {
        this.revision += 1;
        this.emit();
      }
    }
  }
}

let calls: PipelineCalls | undefined;
const queues = new Map<string, ProjectQueue>();

/** Installs the queue's RPC calls; the caller must live above the routes. */
export const setPipelineCalls = (next: PipelineCalls): void => {
  calls = next;
  for (const queue of queues.values()) queue.kick();
};

/** The one queue for `project`, created on first use. */
export const pipelineQueue = (project: string): ProjectQueue => {
  const existing = queues.get(project);
  if (existing !== undefined) return existing;
  const queue = new ProjectQueue(project);
  queues.set(project, queue);
  return queue;
};
