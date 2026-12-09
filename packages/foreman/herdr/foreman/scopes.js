// What the clear chip on a picked card offers: the scopes the card's modes
// name, and what the chip reads. A scope on the card's own id is the task's
// own entry; one on an epic is that epic's, and clearing it takes the modes
// back from every task under it. Pure, so `bun test` runs it; `tasks.js`
// draws it and runs `foreman policy clear --scope <id>` per scope.
export const clearingOf = (item) => {
  const scopes = [
    ...new Set((item.modes ?? []).filter((one) => one.scope !== null).map((one) => one.scope)),
  ];
  if (scopes.length === 0) return null;
  const label =
    scopes.length === 1
      ? scopes[0] === item.id
        ? "clear"
        : `clear ${scopes[0]}`
      : `clear ${scopes.length} scopes`;
  return { scopes, label };
};
