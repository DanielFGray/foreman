// The ordered requests the editor sends about one draft (a project's
// pipeline, or a composite definition), and the reading they act on.
//
// Requests go one at a time, in the order the operator made them, so each
// edit acts on the drawing the one before it left. While any request waits,
// only its answers move the reading: a stream frame may have been read before
// or after a waiting edit was applied, so it cannot say which. A refused edit
// drops the edits and saves queued after it, which were made on top of it; a
// discard does not depend on them and still runs. While a discard waits, a new
// edit is refused, since the discard will throw it away.
//
// A save or discard answers with no reading, so once the queue empties after
// one, `refresh` reads the draft again.

export class Requests {
  // `send(request)` answers `{ ok: true, value }` or `{ ok: false, reason }`:
  // an edit's value is the new reading, with `added`, the block it added.
  // `refresh()` answers the same for a fresh reading. `changed(added)` runs
  // after every change of state; `added` is set when an edit added a block.
  constructor({ send, refresh, changed }) {
    this.send = send;
    this.refresh = refresh;
    this.changed = changed;
    this.base = null;
    this.pending = [];
    this.message = null;
    this.draining = false;
  }

  // A reading from a stream or a fresh read.
  observe(reading) {
    if (this.pending.length > 0) return;
    this.base = reading;
    this.changed(null);
  }

  // Queues `{ _tag: "Edit", change }`, `{ _tag: "Save" }` or `{ _tag: "Discard" }`.
  enqueue(request) {
    if (request._tag === "Edit" && this.pending.some((one) => one._tag === "Discard")) {
      this.message = "a discard is waiting, so this edit would be thrown away";
      this.changed(null);
      return;
    }
    this.pending = [...this.pending, request];
    this.message = null;
    this.changed(null);
    void this.drain();
  }

  async drain() {
    if (this.draining) return;
    this.draining = true;
    let finished = false;
    try {
      while (this.pending.length > 0) {
        const head = this.pending[0];
        const outcome = await this.send(head);
        if (outcome.ok) {
          this.pending = this.pending.slice(1);
          if (head._tag === "Edit") this.base = outcome.value;
          else finished = true;
          this.changed(head._tag === "Edit" ? (outcome.value.added ?? null) : null);
        } else {
          this.pending =
            head._tag === "Edit"
              ? this.pending.slice(1).filter((one) => one._tag === "Discard")
              : this.pending.slice(1);
          this.message = outcome.reason;
          this.changed(null);
        }
      }
    } finally {
      this.draining = false;
    }
    if (!finished) return;
    const outcome = await this.refresh();
    if (outcome.ok) this.observe(outcome.value);
    else {
      this.message = outcome.reason;
      this.changed(null);
    }
  }
}
