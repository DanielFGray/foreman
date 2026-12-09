// "Say what needs doing": the floor's way to `foreman intake <project> <words>`,
// which has the project's intake agent interview the operator and file tasks.
// Pure rules here; the popup that asks is `say-view.js`.

// The projects that can take words (those with a checkout, so an open space)
// and the one the picker starts on: the selected token's project, else the
// project the editor focuses, else the first.
export const sayChoices = (boxes, tokenProject, focus) => {
  const projects = boxes.filter((box) => box.directory !== null).map((box) => box.project);
  const selected = [tokenProject, focus].find(
    (project) => project !== null && project !== undefined && projects.includes(project),
  );
  return { projects, selected: selected ?? projects[0] ?? null };
};

// The popup's props: the picker's projects, and the one it starts on. A known
// `project` (a card's button) wins over the choices' selection (the top bar's).
export const sayProps = (project, choices) => {
  const start = project ?? choices.selected;
  return {
    projects: start !== null && !choices.projects.includes(start) ? [start, ...choices.projects] : choices.projects,
    project: start,
  };
};

// The `foreman` arguments that say `words` to `project`'s intake agent.
export const sayArgs = (project, words) => ["intake", project, words.trim()];

// The hc terminal `foreman intake` printed, or null when its output names none.
export const addressOf = (stdout) => /\bhc terminal (\S+)\s*$/m.exec(stdout)?.[1] ?? null;
