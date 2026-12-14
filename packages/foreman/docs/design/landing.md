# Landing: the proving ground

**A local landing is proved somewhere disposable before it is applied.** A
pull-request landing is proved by the repo's required checks instead, and the
proving ground does not run. The merge is
made, and the project's `verify` is run, in a per-project proving ground —
`verifyDirectoryFor` in `src/paths.ts`, a detached git worktree reset to the
target's current tip. Check blocks run their command there too, at the task's
tip, after the landings.

**What lands is that commit, not a merge remade from the same parents.** The
ground shares the repository's objects, so the proved commit is addressable from
the checkout, and git fast-forwards onto it, or moves the target's ref to it when
no checkout has the target out. The target therefore takes the
exact tree that was verified, and the apply cannot reconcile anything —
which is what makes a refusal there provably about the machine.

Every property that makes this the design follows from the operator sharing that
checkout. A test suite spawns its own processes, and running one in a directory
somebody is using strands the `index.lock` that the landing's own git then trips
over. And the undo disappears entirely: backing a merge out was only ever needed
because the merge had to be applied to be tested, and a `reset --hard` that fails
leaves an unverified merge sitting in the shared checkout with nothing to say so.
The proving ground is reset from the target's tip on the next landing anyway,
so nothing there ever needs undoing.

The ground is per project, not per task — landings are serialised by the tick,
and reusing it is what lets `scripts/worktree-setup` keep its installed
dependencies between landings instead of paying for a cold install every time. A
ground whose setup fails holds the project: a verification that could not run
must never read as green.

The tip is read again after the proof and before the apply. A merge proved
against a commit the operator has since moved past is not the merge that would go
in, so the landing holds and a later tick proves and applies the same one.

**A merge that did not happen and a merge that would not happen are different
answers.** Only the second is about the branch, and only the second may climb a
rung. So the conflict is **asked about, not inferred**. git's exit status
cannot carry the distinction: it reports a lock it could not take through
the same non-zero codes as content it would not reconcile, and only the
diagnostic text separates them. An unmerged index entry is the durable fact
instead — git writes one per conflicting path and nothing else does — so it is
read from the proving ground's index right after the merge, and an unreadable
index holds rather than climbs. Everything not a conflict is `Held`, and `Held` carries
a `reason` and a `detail` — the same verdict the dispatch gate's `isFree`
returns, so landing and gate never disagree about why a checkout is busy. A
`dirty` hold clears itself and is not worth a line every poll; any other reason
never clears and must not retry in silence.

That distinction lives wholly in the proving ground. By the time the branch
reaches the operator's checkout it is proved mergeable against exactly that
commit, so a refusal there cannot be about content — it is `Held`, always.

`Held` is also what keeps an `approved` exit alive. It leaves the task
`in_progress` at its land step and the tip where it was, so a later tick lands
the same reviewed commit; nothing about a lock invalidates a diff a reviewer
already read.

A local landing also runs `verify`, and the gate is an absolute pass: a merge
lands only when the merged tree passes the command. A run that produces no
verdict — a timeout (exit 124), a command that could not be launched (exit 127),
an exit above 128 or a death by signal — is asked again, and one that answers
nothing twice holds the landing: "unknown" is never read as green and never as
"already failing", because a non-verdict is evidence about the machine, and
reading it as "already failing" is how a merge the gate never saw passes through
it.

**A red target holds, it does not licence.** A reproducible failure on the
merged tree is measured against the target's own run, and only to place the
blame: a target that fails the same way is not the branch's fault, so the
landing **holds** — the branch is not blamed (`Held`, not `Broke`), the checkout
is left untouched, and the landing retries on a later tick. The target's own
failure is surfaced in attention (the `target` column, one row per project), and
foreman files one task — `make <project> green`, carrying the `target:red`
label — that asks for the target to be made green. It is filed once per red
spell, not once per held landing, and the label ranks it first through the queue
score. When the target reads green again, the held landings retry and land. A
red base hides new breakage: a merge that fails behind it cannot be told apart
from the target's own failure, so it must not land, and the fix task keeps the
fleet from freezing behind it. A target that passes on its own but fails after
the merge is the branch's own break: `Broke`, the output logged, the task back
in the queue.

A project with no `scripts/verify` lands on the merge's success alone, and
the task log says so.

**The baseline is lazy, and that is not an optimisation.** The merged ground is
verified first; only if that fails reproducibly is the pre-merge baseline worth
running, because only then is "whose failure is it?" a live question. A failure
is also repeated once on the same merged tree before the baseline, because a
suite that fails and then passes is not a green run: it holds, and the flake is
left to the flake work rather than read as either a pass or a break. A run that
did not answer is asked again the same way, and one that answers nothing twice
holds the landing, so a confirmed break costs three runs, and the question asked
of the baseline is a confirmed failure. The tick is one fiber, so a verification
run is time in which nothing else is dispatched, settled or landed, and an eager
baseline made every good landing cost two full suite runs. Never worse where it
matters, and half the price in the common case.

**A landing is several steps and only the merge is atomic.** Interrupt it after
the merge — a stranded `index.lock` is enough — and the commits are in while the
task still reads as awaiting a landing, so every later tick lands the same branch
again. So landing's first question is whether the target already contains the branch,
and an already-merged one returns `Present`: the task is completed without
merging or verifying. Re-merging is a harmless no-op, but re-verifying is not —
it is a full suite run the whole one-fiber tick waits out, repeated forever for a
task that is done. It is asked ahead of the clean gate, because a checkout that
already has the commits is not going to be written to, and holding there would
strand the task for as long as the operator kept editing.

Landing waits for the reviewer's terminal to stop working (`readyToLand`): it
stays `working` from the moment the exit is named until the turn ends, and
teardown runs `worktree remove --force` on the directory the reviewer is
standing in.
