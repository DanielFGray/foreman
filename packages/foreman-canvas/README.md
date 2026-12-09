# foreman canvas

An infinite canvas of every live hc terminal, grouped into one lot per
project. Zoom out to see the whole machine, and zoom in to watch any terminal
live. Built with Godot 4.7. Each terminal is drawn by
[godotty](https://github.com/ingur/godotty), a GDExtension over Ghostty's VT
engine.

```sh
scripts/canvas        # fetches godotty on first run, then opens the window
scripts/test          # pure tests headless, then the cell-metric probe under xvfb-run
```

Requires `godot` (4.7+), `hc` and `gh` on PATH. `scripts/fetch-godotty` puts
the pinned godotty release in `addons/godotty`, which is not checked in.

## How it works

- **One feed.** `hc events --json` gives a snapshot of every live terminal and
  then an event per change (`src/hc_feed.gd`). `src/terminals.gd` folds those
  lines into the terminal map.
- **Watch, or type.** A card that goes live runs
  `hc attach --observe <address>` in a godotty Terminal. Clicking a live
  card's screen restarts it as a plain `hc attach`, and keys go to that card
  only. hc sizes a terminal to its attached client, and a card is always the
  terminal's own grid, so neither kind of attach resizes the terminal under a
  herdr-app pane that shows it. Esc goes to the terminal; Shift+Esc, or a
  click anywhere else, goes back to watching.
- **Exact grids.** An observer drawn at another size wraps or crops the screen
  hc sends it. So each card is exactly the terminal's `cols × rows` in godotty
  cells (`src/layout.gd`), and `tests/probe.gd` checks those metrics against
  the pinned godotty.
- **Level of detail.** A card goes live when one cell is at least 5 screen
  pixels tall, nearest the centre first, at most 12 at a time (`src/lod.gd`).
  Each live card renders in a SubViewport at a scale picked for the zoom, so
  text stays sharp close up and costs little far away. A card that is not
  live shows its program's name in its status colour.
- **CRT.** Press C. `src/crt.gdshader` adds curvature, scanlines tied to the
  terminal's rows, colour fringing and a vignette. It works on the whole
  screen image because the screen is a texture.

## Controls

| Input                          | Does                                    |
| ------------------------------ | --------------------------------------- |
| wheel, pinch, ctrl + two-finger | zoom about the pointer                  |
| drag empty floor, middle drag  | pan                                     |
| drag a title bar               | move the card (kept in `user://layout.json`) |
| click a live card's screen     | type into it                            |
| Shift+Esc, click elsewhere     | stop typing                             |
| double-click a card            | fly to it                               |
| double-click the floor, F, Esc | see everything                          |
| C                              | CRT look                                |
| R                              | forget moved cards                      |
| + / - / 1                      | zoom in, out, 100%                      |

A terminal that changes size sends a `size` event. Its card then rebuilds at
the new grid.

## Not yet

- The mouse inside a typing card: selection, scrollback with the wheel, and
  mouse reporting to programs. The wheel zooms the canvas instead.
