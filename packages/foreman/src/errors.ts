/**
 * The tagged errors a verb can fail with. The UI contract sends them to the
 * page as they are, so this module holds only Schemas and no I/O.
 */
import { Schema as S } from "effect";

/** A refused pipeline or composite command: the detail is what the operator reads. */
export class PipelineError extends S.TaggedError<PipelineError>()("PipelineError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** The heavy queue could not take a lock, make its folder or start the command. */
export class HeavyError extends S.TaggedError<HeavyError>()("HeavyError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class PathsError extends S.TaggedError<PathsError>()("PathsError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class PromptError extends S.TaggedError<PromptError>()("PromptError", {
  template: S.String,
  detail: S.String,
}) {
  override get message() {
    return `${this.template}: ${this.detail}`;
  }
}

export class RegistryError extends S.TaggedError<RegistryError>()("RegistryError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class RewriteError extends S.TaggedError<RewriteError>()("RewriteError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class RecordsError extends S.TaggedError<RecordsError>()("RecordsError", {
  command: S.String,
  detail: S.String,
}) {
  override get message() {
    return `${this.command}: ${this.detail}`;
  }
}

export class TrackerError extends S.TaggedError<TrackerError>()("TrackerError", {
  command: S.String,
  detail: S.String,
}) {
  override get message() {
    return `${this.command}: ${this.detail}`;
  }
}

export class FleetError extends S.TaggedError<FleetError>()("FleetError", {
  operation: S.String,
  detail: S.String,
}) {
  override get message() {
    return `${this.operation}: ${this.detail}`;
  }
}

/** Bun.build of the page failed; the UI server Layer stops, the dispatcher does not. */
export class PageBuildError extends S.TaggedError<PageBuildError>()("PageBuildError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** A policy file that could not be rewritten: the detail is what the operator reads. */
export class PolicyError extends S.TaggedError<PolicyError>()("PolicyError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** The models.dev catalog could not be fetched, read or decoded. */
export class CatalogError extends S.TaggedError<CatalogError>()("CatalogError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** A command that does not apply to what it was pointed at, and why. */
export class Refused extends S.TaggedError<Refused>()("Refused", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** A project cannot be registered: no tracker was named, kept or inferable from a GitHub remote. */
export class NoTracker extends S.TaggedError<NoTracker>()("NoTracker", {
  project: S.String,
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** A project cannot be removed now: tasks or workers are still in it. */
export class WorkUnderWay extends S.TaggedError<WorkUnderWay>()("WorkUnderWay", {
  project: S.String,
  tasks: S.Array(S.String),
  directories: S.Array(S.String),
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** A git command that failed in a checkout. */
export class RepositoryError extends S.TaggedError<RepositoryError>()("RepositoryError", {
  directory: S.String,
  detail: S.String,
}) {
  override get message() {
    return `${this.directory}: ${this.detail}`;
  }
}
