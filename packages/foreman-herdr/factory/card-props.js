// What a retained summary card (`card-entity.js`) is told, and which cards a
// pass must create, update or release. Pure, so `bun test` runs it.
//
// A card's own render runs only when the floor pushes it new props or notifies
// it, so everything its picture depends on must be in its props: a value the
// card read from the floor's state instead would go stale without a push.
import { ageText } from "./menu.js";

// The plain-data props of `box`'s card. `data` is `cardOf`'s; `chips` are the
// project's terminals (`handsOf`); `isLit(...ids)` is the floor filter, null
// when none applies; `badges` maps a terminal to its RAM badge; `glance(terminal)`
// is the screen text a hover shows; `menu` is the open start menu's agents when
// this card's "+" is open, else null; `themed` counts theme changes; `tabs`
// is the expanded card's tabs (`card-tabs-view.js`), null on any other card.
export const cardPropsOf = ({
  box,
  data,
  chips,
  spaceIds,
  isLit,
  mark,
  lineBadge,
  badges,
  glance,
  now,
  menu,
  zoom,
  width = null,
  themed,
  mode = "overview",
  tabs = null,
}) => {
  const lit = isLit ?? (() => true);
  const terminals = chips.map((chip) => chip.terminal);
  return {
    project: box.project,
    directory: box.directory,
    data,
    mode,
    tabs,
    chips,
    spaceIds,
    zoom,
    width,
    themed,
    menu,
    mark,
    lineBadge,
    dim: !lit(...box.tokens.flatMap((token) => [token.key, token.terminal]), ...terminals),
    dimmed: terminals.filter((terminal) => !lit(terminal)),
    badges: Object.fromEntries(terminals.flatMap((t) => (badges.has(t) ? [[t, badges.get(t)]] : []))),
    // Age text and screen previews change with time and hover, not with the
    // chip, so they are props: that is how those changes reach the card.
    ages: Object.fromEntries(chips.map((chip) => [chip.terminal, ageText(chip.since, now)])),
    previews: Object.fromEntries(
      terminals.flatMap((t) => (glance(t) === "" ? [] : [[t, glance(t)]])),
    ),
  };
};

// What to do so the retained cards match `wanted` (project to props). `known`
// maps a project to the stamp of the props its card last got. A project absent
// from `wanted` is released; one not in `known` is created; one whose props
// differ is updated; the rest are left alone. `stamps` are the new stamps.
export const cardMoves = (known, wanted) => {
  const stamps = new Map([...wanted].map(([project, props]) => [project, JSON.stringify(props)]));
  return {
    stamps,
    release: [...known.keys()].filter((project) => !wanted.has(project)),
    create: [...wanted.keys()].filter((project) => !known.has(project)),
    update: [...wanted.keys()].filter(
      (project) => known.has(project) && known.get(project) !== stamps.get(project),
    ),
  };
};
