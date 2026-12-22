# Answering a question from a recorded decision

When an agent files a question task (label `question`), foreman may answer it
from an earlier operator decision that names the same choice. A question with
no such decision goes to the operator.

## What counts as a decision

`foreman answer <question> <answer>` records the operator's answer and closes
the question. It writes an `Operator decision:` line on the task's log
(`src/decision-answer.ts`). The checkup runs it for each question the operator
answers. It refuses a worker.

No other line counts. A task log has no author, so `Decision.` lines that agents
write, and answers logged in free text, are never read. `foreman log` refuses
the two lines foreman reads as fact. `tasks log` does not: a worker that writes
the store through `tasks` can forge a decision. That is a gap, not a grant.

## When a question is checked

A tick that is not paused checks every open question of the registered projects
that use the tasks tracker and are not paused. A proposed or draft question is
not checked: the store cannot close it yet. The tick is the trigger because questions are filed
by more than one path (a parked agent, `foreman add`, `tasks add`), and the
tick sees them all. The check runs beside the tick, one at a time, so a model
call never holds up dispatch. GitHub and Linear questions are not checked.

## The match rule

A question is answered only when all of these hold:

1. The decision is from a closed question of the **same project**.
2. It settles the same choice: the same options are in play, and the decision's
   own words give the answer. A similar or related topic is not a match, nor is
   the same choice about another release, component or machine.
3. The model names one candidate. It reads that question's title and
   description, which scope the answer, and the whole answer.
4. Neither side changed while the model ran: the question keeps its title and
   description, and the source stays closed with the same words. Otherwise
   nothing is written, and the next tick checks the words as they are.

When in doubt the question stays open. A wrong answer costs the operator a
decision they did not make; an unanswered question costs one round of attention.

## Matching method

A text search picks the five decisions that share the most words with the
question. One `claude -p --model haiku` call judges them (`src/decision-judge.ts`),
on the account claude is signed in to. A call is about $0.001 at list price, and
its input stays bounded as decisions accumulate. A decision that shares no words
with the question is never checked. Sending every decision to the model would
find those, at a cost that grows with the record.

Each question is checked once. The log line the check leaves, match or not,
keeps a later tick from asking again; a failed model call leaves one too. A
question with no candidate leaves no line, so a later decision is still tried.
A decision recorded after a no-match is not applied to that question.

## Effects of a match

In one transaction, foreman:

1. Labels the question `answered-from:<task>`.
2. Logs `Answered from the operator's decision on <task>: <answer>`, the whole
   answer, so that no excerpt can turn its meaning.
3. Closes it, which resumes the tasks that wait for it.

While a task that waits for the question is unfinished, the question is a
decision row, `answered from a decision`, with the action `overrule`. The
checkup shows the same questions. The row goes when every such task has closed,
so a question that no task waits for is never shown as a row.

`foreman overrule <id>` reopens the question and removes the label. Waiting
tasks are blocked again, and the question is not checked again. A task that
already started on the answer keeps running; stop or correct it by hand.

An agent that parks itself on a question after it was answered is refused,
because no open task blocks it. The answer is on the question's log.
