// "Say what needs doing": the floor's way to `foreman intake <project> <words>`,
// which has the project's intake agent interview the operator and file tasks.
// Pure rules here; the popup that asks is `say-view.js`.

// The projects that can take words (those with a checkout, so an open space)
// and the one the picker starts on: the selected token's project, else the first.
export const sayChoices = (boxes, tokenProject) => {
  const projects = boxes.filter((box) => box.directory !== null).map((box) => box.project);
  const selected = projects.includes(tokenProject) ? tokenProject : projects[0];
  return { projects, selected: selected ?? null };
};

// The popup's props. A card's button knows its `project`, so the popup names
// it and offers no picker (`projects` is null). The top bar's button passes
// `choices` instead: the picker's projects, starting on the selection.
export const sayProps = (project, choices) =>
  project === null
    ? { projects: choices.projects, project: choices.selected }
    : { projects: null, project };

// The `foreman` arguments that say `words` to `project`'s intake agent.
export const sayArgs = (project, words) => ["intake", project, words.trim()];

// The hc terminal `foreman intake` printed, or null when its output names none.
export const addressOf = (stdout) => /\bhc terminal (\S+)\s*$/m.exec(stdout)?.[1] ?? null;
