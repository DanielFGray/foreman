# Answering a question from a recorded decision

Status: decided, not built. Matching method B; decision source: checkup-logged answers only.

When an agent files a question task (label `question`), foreman may answer it
from an earlier operator decision that names the same choice. A question with
no such decision goes to the operator as today.

## Terms

- **Question task**: a task with the label `question`. It holds one open
  decision. It is parked on by the task it blocks.
- **Operator decision**: a line the operator wrote, or approved, that settles a
  choice. Its source is open (see Open points).
- **Strict match**: the earlier decision names the same choice as the question.
  A similar topic, or a related one, is not a match.

## The match rule

A question is answered from a decision only when all three hold:

1. The decision settles the same choice. The same options are in play, and the
   answer to the question is already given by the decision's own words.
2. The decision is an operator decision, not an agent's note about one.
3. The match is judged on the decision's text. The question's title and the
   options it lists are the inputs.

When no decision meets all three, the question stays open for the operator.
When in doubt, the question stays open. A wrong answer costs the operator a
decision they did not make. An unanswered question costs one round of attention.

## Effects of a match

On a match, foreman:

1. Logs on the question task: `Answered from the operator's decision on <task>: <quote>`.
   The quote is the decision's own text.
2. Closes the question task. Closing it resumes the parked task, as it does
   today.
3. Shows the closed question in the needs-you list and in the checkup as
   answered from decision `<task>`. The row carries an overrule action.

The overrule action reopens the question. The operator then answers it by hand.
Neither the overrule nor the answer leaves the match in place.

## Matching method (chosen: B)

Two methods were weighed. Neither is built.

**A. One model call over every decision.** Send the question and the list of
all operator decisions. The model names the match or none.
- Cost: one call per filed question. Input size grows with the number of
  decisions on file, so cost rises as the record grows.
- Recall: highest. The model sees every decision, with no word overlap needed.

**B. Search, then one model check on the top candidates.** A text search over
the decisions returns the top few (k). One small model call checks those k for a
strict match.
- Cost: one call per filed question, with input bounded by k. Search is free.
- Recall: limited by the search. A decision with no shared words is never
  checked.

Recommendation: B, with k around 5. Its cost stays flat as decisions grow, and
the model still judges the strict rule. If B misses real matches in practice,
move to A for the questions it misses.

## Limits

- **Source of decisions.** A task log line starting `Decision.` is the agents'
  convention (`prompts/author.md`, `prompts/review.md`). An agent may write it.
  The log does not record who wrote a line. So a `Decision.` line is not, by
  itself, an operator decision. The source must be settled before the search
  runs (see Open points).
- **Model judgment.** The strict rule is judged by a model. A model can
  over-match. The overrule action is the check.
- **No log in the list.** `foreman list --json` carries no log. A search needs
  the task log for each candidate, through `foreman show` or a log query.
- **Scope.** Whether a match may cross projects is open.

## Open points (resolved)

1. Source of an operator decision: only the checkup's logged answers, or any
   task log line that the operator has approved.
2. Matching method: A or B.
3. Scope: same project only, or all projects.
