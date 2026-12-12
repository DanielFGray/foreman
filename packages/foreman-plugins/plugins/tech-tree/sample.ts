import type { Task } from "./layout.ts";

/** A small release plan shared by the layout tests and the canvas display test. */
export const sample: { -readonly [K in keyof Task]: Task[K] }[] = [];
function add(
  id: string,
  title: string,
  status: Task["status"],
  epic: string | null,
  priority: number,
  position?: number,
  blockedBy: string[] = [],
  project = "Studio",
) {
  const children = {
    proposed: 0,
    draft: 0,
    open: 0,
    in_progress: 0,
    blocked: 0,
    done: 0,
    canceled: 0,
  };
  sample.push({
    id,
    title,
    status,
    epic,
    priority,
    project,
    children,
    labels: [project === "Studio" ? "design" : "infra"],
    blockedBy,
    blocks: [],
    type: epic ? "task" : "epic",
    dispatch: position ? { position, score: 10 - position } : null,
  });
}
add("ep1", "Interface polish", "in_progress", null, 1);
add("a", "Keyboard navigation", "open", "ep1", 1, 1);
add("b", "Contrast review", "open", "ep1", 2, 3);
add("c", "Scale controls", "in_progress", "ep1", 2);
add("d", "Focus indicators", "blocked", "ep1", 1, undefined, ["a"]);
add("e", "Panel icons", "done", "ep1", 3);
add("ep2", "Release checks", "open", null, 2);
add("f", "Package fonts", "open", "ep2", 1, 2);
add("g", "Preview build", "blocked", "ep2", 2, undefined, ["f", "c"]);
add("h", "Write release notes", "draft", "ep2", 3);
add("i", "Publish build", "blocked", "ep2", 3, undefined, ["g"], "Hosting");
for (const t of sample) {
  t.blocks = sample.filter((child) => child.blockedBy.includes(t.id)).map((c) => c.id);
  const children = { ...t.children };
  for (const child of sample.filter((c) => c.epic === t.id)) children[child.status]++;
  t.children = children;
}
