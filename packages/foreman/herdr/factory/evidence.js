// The accept card's data, as pure functions so `bun test` runs them: which
// existing row actions a task's accept and send back are, and the lines a
// `TaskEvidence` reading (`src/task-evidence-view.ts`) is shown as.
import { choicesOf } from "./actions.js";

// The row actions that let a task through its gate: `approve` allows the step a
// task waits on (land, publish, review), `adopt` puts an unreviewed branch in
// front of a reviewer. A task offers at most one.
const ACCEPT = ["approve", "adopt"];
// The row action that hands a claimed task back to the queue. No action sends
// back a task that waits at a gate, so the card offers it only where the task's
// reading lists it.
const SEND_BACK = ["release"];

// The accept and send-back choices (`choicesOf`'s shape: label, action,
// confirm) among the actions a task offers; each is null when it offers none.
export const verbsOf = (actions) => {
  const pick = (names) => {
    const name = names.find((one) => actions.includes(one));
    return name === undefined ? null : choicesOf([name])[0];
  };
  return { accept: pick(ACCEPT), sendBack: pick(SEND_BACK) };
};

const short = (sha) => sha.slice(0, 7);

const countOf = (file) =>
  file.added === null || file.removed === null ? "binary" : `+${file.added} -${file.removed}`;

const pullOf = (pr) =>
  `#${pr.number} ${pr.state}${pr.checks === null ? "" : `, checks ${pr.checks}`}  ${pr.url}`;

// The sections of the card, each `{ title, lines, more }` (`more` is a line
// such as "and 3 more", or null). Sections with nothing to show are left out,
// except the commits and files, which say "none" so an empty branch reads as one.
export const sectionsOf = (evidence) => {
  const more = (count) => (count > 0 ? `and ${count} more` : null);
  return [
    ...(evidence.summary === null
      ? []
      : [{ title: "summary", lines: [evidence.summary], more: null }]),
    {
      title: evidence.branch === null ? "commits" : `commits on ${evidence.branch}`,
      lines:
        evidence.commits.length === 0
          ? ["none"]
          : evidence.commits.map((commit) => `${short(commit.sha)} ${commit.subject}`),
      more: more(evidence.moreCommits),
    },
    {
      title: "files changed",
      lines:
        evidence.files.length === 0
          ? ["none"]
          : evidence.files.map((file) => `${countOf(file)}  ${file.path}`),
      more: more(evidence.moreFiles),
    },
    ...(evidence.pr === null
      ? []
      : [{ title: "pull request", lines: [pullOf(evidence.pr)], more: null }]),
    ...(evidence.verdicts.length === 0
      ? []
      : [
          {
            title: "reviews",
            lines: evidence.verdicts.map(
              (one) =>
                `${one.reviewer ?? "reviewer"}: ${one.verdict}${one.commit === null ? "" : ` on ${short(one.commit)}`}`,
            ),
            more: null,
          },
        ]),
  ];
};
