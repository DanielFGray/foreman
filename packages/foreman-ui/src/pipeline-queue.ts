/**
 * The ordered queue of pipeline requests for one project, and the server view
 * its waiting edits replay over. It lives outside the editor's React tree, so a
 * Save or Discard the operator pressed still reaches the server after the
 * project route unmounts, and an editor that mounts while requests wait draws
 * the same view the earlier mount drew. The editor only mirrors this state.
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
  /**
   * The newest server view the pending edits replay over: the last answer
   * while requests wait, else the last stream frame. It holds none of the
   * pending edits, because only an answer moves it past one. An idle queue
   * with no editor watching keeps none, since no stream frame keeps it current.
   */
  readonly base: ShownPipeline | null;
  readonly message: string | null;
  /** Identifies a fresh stream subscription after the queue drains. */
  readonly revision: number;
};

type Listener = () => void;

const EMPTY: ReadonlyArray<QueuedRequest> = [];

class ProjectQueue {
  private queue: ReadonlyArray<QueuedRequest> = EMPTY;
  private draining = false;
  private message: string | null = null;
  private revision = 0;
  private base: ShownPipeline | null = null;
  private state: QueueState = {
    pending: this.queue,
    base: this.base,
    message: this.message,
    revision: this.revision,
  };
  private readonly listeners = new Set<Listener>();

  constructor(private readonly project: string) {}

  readonly snapshot = (): QueueState => this.state;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.forgetUnwatched();
    };
  };

  /**
   * Takes a Pipeline stream frame from the subscription `revision` names. A
   * frame may be read before or after a pending edit was applied, so while
   * requests wait only their answers move the base. A frame from an earlier
   * subscription may predate the last answer, so it is ignored too.
   */
  observe(revision: number, view: ShownPipeline): void {
    if (this.queue.length > 0 || revision !== this.revision) return;
    this.base = view;
    this.emit();
  }

  /** Adds a request; the drain loop sends it after every request before it. */
  enqueue(request: PipelineRequest, flow: Flow): void {
    this.queue = [...this.queue, { request, flow }];
    this.message = null;
    this.emit();
    void this.drain();
  }

  /** Starts the loop after the calls arrive, for requests queued before then. */
  kick(): void {
    void this.drain();
  }

  private emit(): void {
    this.state = {
      pending: this.queue,
      base: this.base,
      message: this.message,
      revision: this.revision,
    };
    for (const listener of Array.from(this.listeners)) listener();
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
              this.base = outcome.value;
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
            // Edits queued after the discard apply to the saved pipeline, so
            // they replay over the base without its draft.
            if (outcome._tag === "Ok" && this.base !== null)
              this.base = { ...this.base, draft: null };
            this.emit();
            break;
          }
        }
      }
    } finally {
      this.draining = false;
      if (this.queue.length === 0) {
        this.revision += 1;
        this.forgetUnwatched();
        this.emit();
      }
    }
  }

  /**
   * Drops the view when no request waits and no editor watches. The revision
   * moves too, since the stream atom of the old one may still hold its last
   * frame when the next editor mounts.
   */
  private forgetUnwatched(): void {
    if (this.queue.length > 0 || this.listeners.size > 0 || this.base === null) return;
    this.base = null;
    this.revision += 1;
    this.emit();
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
