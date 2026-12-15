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
never clears and must not retry in silence. A landing that waits on a red
target says so once, when the target is found red, and then waits without a
run: the target's row in attention is the standing signal.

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
blame. A target that passes on its own but fails after the merge is the
branch's own break: `Broke`, the output logged, the task back in the queue. A
target that fails as well is `Red`: nothing lands and the checkout is left
untouched. A red base hides new breakage — a merge that fails behind it cannot
be told apart from the target's own failure — so it must not land.

Whose failure `Red` is depends on the task. For any task but one, it is not the
branch's: the landing holds, and the approval stays on the task. The target's
own failure (the end of its output) is surfaced in attention (the `target`
column, one row per project), and foreman files one task — `make <project>
green`, carrying the `target:red` label — that asks for the target to be made
green. It is filed once per red spell, not once per held landing: any
unfinished task with the label is the request already out. The label ranks it
first through the queue score, and that fix task is what keeps the fleet from
freezing behind the red. Its author fixes the failure on its own branch even
when another task already tracks that failure, since no other branch lands
while the target is red; its description says so, and says that the output it
quotes is only the end and may not hold the failing step. For the fix task the
redness is its job, so a merge
that is still red is its own failure: it goes back to its author like `Broke`,
with what the merged tree printed, so the author sees what is still failing.

**A branch the trunk overtook under review is returned, not held.** A review
whose branch no longer merges into its target records `Conflicted`, as the
landing's own `Rejected` result does, so the approval is dropped and the
author's catch-up merges the trunk in (`docs/design/review-gate.md`). Neither
return has a bound of its own: an author cannot name `done` on a branch that
still conflicts, and an author that stops on one parks the task with the
paths.

**A held landing waits on the target's tip, not on the tick.** A target is
named red only when its own run fails twice, as the merged tree's must: a red
record holds every landing of the project without a run, so one failure under
load must not make one, and a base that fails once and then passes is green —
the merged tree's reproducible failure is then the branch's own, `Broke`. Once
named, the redness is taken as a fact about that one commit of the target, and
almost every merge onto it stays red. So no landing but the fix task's is
proved again — four suite runs on the one fiber — while the target's tip is
that commit and the fix task is out: `merge` is told the red tip, and a target
still at it answers `StillRed` without a run. The plan still names each held
landing every tick, and the hold is restated in silence. The record never
outlives the request to fix it: once no unfinished fix task exists — it
completed with the tip unmoved, say because its author found the target green,
or the operator canceled it — the next landing is proved again, and lands if
the target is green or files the next fix task if it is still red. The trade is that a branch which
would happen to turn the target green waits as well; the fix task is the path
for that, so its merge is always proved. `StillRed` is asked after `Present`,
so a branch the target already contains still completes. A target that moves —
the fix landing, or the operator committing — releases the held landings: each
is proved again in order, and lands once the merged tree passes. A red spell
therefore costs one proof (four runs: two on the merged tree, two on the base)
to learn the red, then one per fix attempt, one per target move and one per fix
task that closes without moving the target. The record is in memory and kept per project, so a restarted
dispatcher learns the red once more, and a green landing onto another target
branch of the same project clears it at the cost of one extra proof.

A project with no `scripts/verify` lands on the merge's success alone, and
the task log says so.

**The baseline is lazy, and that is not an optimisation.** The merged ground is
verified first; only if that fails reproducibly is the pre-merge baseline worth
running, because only then is "whose failure is it?" a live question. A failure
is also repeated once on the same merged tree before the baseline, because a
suite that fails and then passes is not a green run: it holds, and the flake is
left to the flake work rather than read as either a pass or a break. A run that
did not answer is asked again the same way, and one that answers nothing twice
holds the landing, so a confirmed break costs three runs and a confirmed red
target four (the base's failure is asked twice too), and the question asked of
the baseline is a confirmed failure. The tick is one fiber, so a verification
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

**A landing completes the task only where the route ends.** A land that
declares its `landed` exit hands the task on instead: the landing writes a land
run with the commit the target now stands at (the merge commit, or the
approved commit after a fast-forward or a pull-request merge) and the target's
tip before it, in the transaction that would have completed the task. The
workspace is taken down all the same. The blocks after the land read that
commit as the task's tip, so a check there runs in the proving ground on the
landed commit, judged against the target before the landing
(`docs/pipeline-engine.md`, "After a land"). A route that goes on without a
base to record holds the landing rather than complete the task.

`Present` ran no merge, so the landing reads the move from git instead. A
confirmed claim or a research report brought nothing into the target, so
nothing after the land has a landing to check, and the task completes at the
land. Otherwise `Present` is a landing interrupted after its merge: the
target's reflog records the move that brought the approved commit in, and the
land run names that move's tip and the tip before it, as `Merged` would have
(`Repository.arrival`). The branch tip is no stand-in: it is not the commit the
target stands at, and its own fork point is the tip, so a check would judge the
commit against itself and pass every failure unverified. A reflog that no
longer reaches the move holds the landing.

Landing waits for the reviewer's terminal to stop working (`readyToLand`): it
stays `working` from the moment the exit is named until the turn ends, and
teardown runs `worktree remove --force` on the directory the reviewer is
standing in.

**A merged target is pushed to the project's forge, and a failed push does not
undo the merge.** A project names its private forge in its policy entry
(`forge`, a git remote name). After a local merge lands, the landing pushes the
target's tip to that remote (`pushForge` in `src/dispatcher/landing.ts`). The
forge's mirror publishes from there. The push runs after the merge is final, so
a failure holds nothing: it leaves the task landed and records one row per
project in `forgeStalled`, which the attention view shows as "forge behind" until
a later landing's push succeeds.

The check reads every URL a push to the remote goes to, `pushurl` and
`pushInsteadOf` rewrites included, not the fetch URL. A remote with any of those
URLs on a public host (`src/forge.ts`: github.com, gitlab.com, codeberg.org,
bitbucket.org) is refused before anything is sent, and so is a name the checkout
does not have. A failure in any step of the push ends as the stall row, never as
a held landing. Foreman pushes to no other remote. A pull-request landing is not
pushed here: GitHub merges that branch, and the target moves on the remote.
