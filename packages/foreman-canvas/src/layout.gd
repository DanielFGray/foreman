## Where each card sits on the canvas, and how large it is. Pure.
##
## A card's terminal area must hold exactly the hc terminal's grid: an
## observer drawn at another size wraps or crops the screen hc sends it. The
## godotty Terminal node derives its grid from its pixel size and font size,
## so the size comes from godotty's cell metrics (`tests/probe.gd` measures
## them against the godotty version scripts/fetch-godotty pins). The font size
## is the operator's: a terminal's world cell is that font's cell, so a larger
## font makes every card larger against the project boxes and the belt. A card
## is rendered at whichever font size fits the screen (`Lod.render_font`), so
## its terminal is `term_px` pixels.
extends RefCounted

## Where Ctrl+0 returns the font size.
const FONT_SIZE := 14
const PAD := Vector2(10, 10)
const TITLE_H := 44.0
const MIN_GRID := Vector2i(20, 5)
const MAX_GRID := Vector2i(400, 200)

## godotty's cell, in pixels, at each font size it is asked to draw. The cell
## is not linear in the font size (the font's metrics are rounded up), so the
## table was measured: `tests/probe.gd` checks every row against the pinned
## godotty. Its Terminal keeps TERM_PAD on each side of the cells.
const CELLS := {
	6: Vector2i(4, 9), 7: Vector2i(5, 11), 8: Vector2i(5, 12), 9: Vector2i(6, 13), 10: Vector2i(6, 14),
	11: Vector2i(7, 16), 12: Vector2i(8, 17), 13: Vector2i(8, 18), 14: Vector2i(9, 20), 15: Vector2i(9, 21),
	16: Vector2i(10, 22), 17: Vector2i(11, 24), 18: Vector2i(11, 25), 19: Vector2i(12, 26), 20: Vector2i(12, 27),
	21: Vector2i(13, 29), 22: Vector2i(13, 30), 23: Vector2i(14, 31), 24: Vector2i(14, 33), 25: Vector2i(15, 34),
	26: Vector2i(16, 35), 27: Vector2i(16, 37), 28: Vector2i(17, 38), 29: Vector2i(17, 39), 30: Vector2i(18, 40),
	31: Vector2i(19, 42), 32: Vector2i(19, 43), 33: Vector2i(20, 44), 34: Vector2i(20, 46), 35: Vector2i(21, 47),
	36: Vector2i(22, 48), 37: Vector2i(22, 50), 38: Vector2i(23, 51), 39: Vector2i(23, 52), 40: Vector2i(24, 53),
	41: Vector2i(25, 55), 42: Vector2i(25, 56), 43: Vector2i(26, 57), 44: Vector2i(26, 59), 45: Vector2i(27, 60),
	46: Vector2i(28, 61), 47: Vector2i(28, 63), 48: Vector2i(29, 64), 49: Vector2i(29, 65), 50: Vector2i(30, 66),
	51: Vector2i(31, 69), 52: Vector2i(31, 70), 53: Vector2i(32, 71), 54: Vector2i(32, 73), 55: Vector2i(33, 74),
	56: Vector2i(34, 75), 57: Vector2i(34, 78), 58: Vector2i(35, 78), 59: Vector2i(35, 79), 60: Vector2i(36, 80),
}
const TERM_PAD := 4.0

const GAP := 60.0
const PER_ROW := 4
const LOT_HEADER := 150.0
const LOT_GAP := 320.0

const Terminals := preload("res://src/terminals.gd")


## The size in world units of a Terminal area that holds `grid` cells at the
## world font size `font`.
static func term_size(grid: Vector2i, font: int) -> Vector2:
	return Vector2(grid) * cell_px(font) + PAD


## The pixel size of a Terminal node at `font` that holds `grid` cells: the
## texture a card renders. Its cells are exactly `grid`; term_size, the card's
## size in world units, keeps a little more padding than the Terminal needs.
static func term_px(grid: Vector2i, font: int) -> Vector2:
	return Vector2(grid) * cell_px(font) + Vector2(TERM_PAD, TERM_PAD) * 2.0


## godotty's cell at `font`, in pixels; at the world font, in world units.
static func cell_px(font: int) -> Vector2:
	return Vector2(CELLS[font])


## The font sizes a card can render at, smallest first.
static func fonts() -> Array:
	var out := CELLS.keys()
	out.sort()
	return out


## The largest grid whose Terminal at `font` fits in `window` pixels under a
## title bar `title_px` tall, within MIN_GRID and MAX_GRID: what a terminal
## may be at a font size, so it can be read without panning.
static func fit_grid(window: Vector2, font: int, title_px: float) -> Vector2i:
	var cells := ((window - Vector2(0, title_px) - Vector2(TERM_PAD, TERM_PAD) * 2.0) / cell_px(font)).floor()
	return Vector2i(cells).clamp(MIN_GRID, MAX_GRID)


static func card_size(grid: Vector2i, font: int) -> Vector2:
	return term_size(grid, font) + Vector2(0, TITLE_H)


## The largest grid whose Terminal area at world font `font` fits in `px`
## world units, within MIN_GRID and `cap` (at most MAX_GRID): what a card's
## corner drag asks for.
static func grid_for(px: Vector2, font: int, cap := MAX_GRID) -> Vector2i:
	var cells := ((px - PAD) / cell_px(font)).floor()
	return Vector2i(cells).clamp(MIN_GRID, cap.max(MIN_GRID).min(MAX_GRID))


## Each terminal's card size at world font `font`: the grid in `held`
## (Terminals.key_of -> grid) when the canvas holds one for it, else the
## terminal's own.
static func sizes_of(terminals: Dictionary, font: int, held: Dictionary = {}) -> Dictionary:
	var out := {}
	for address in terminals:
		var record: Dictionary = terminals[address]
		out[address] = card_size(held.get(Terminals.key_of(record), Terminals.grid_of(record)), font)
	return out


## Places every terminal: one lot per project, lots in name order flowing
## left to right and wrapping so the whole floor has about the shape `aspect`
## (width / height) of the window; inside a lot, cards in title order, PER_ROW
## to a row. `moved` (address -> position) holds cards the operator
## dragged; they keep their spot and the rest stay where the flow puts them.
##
## `sizes` holds each card's size (`sizes_of`).
##
## `belt` is one project's line ({ project, size, cards: {address: offset} },
## from FactoryWorld.card_places): it fills the top of that project's lot,
## each of its cards stands at its offset there whatever its terminal's
## project and wherever it was dragged, and the lot's other cards flow below.
## Returns { cards: {address: Rect2}, lots: [{ name, rect }] }.
static func arrange(terminals: Dictionary, sizes: Dictionary, moved: Dictionary = {}, aspect := 1.6, belt := {}) -> Dictionary:
	var on_belt: Dictionary = belt.get("cards", {})
	var by_project := {}
	if not belt.is_empty():
		by_project[belt["project"]] = []
	for address in terminals:
		var project: String = belt["project"] if on_belt.has(address) else Terminals.project_of(terminals[address])
		if not by_project.has(project):
			by_project[project] = []
		by_project[project].append(address)

	var names := by_project.keys()
	names.sort()
	var built := {}
	var area := 0.0
	for project in names:
		var members: Array = by_project[project]
		members.sort_custom(func(a, b): return Terminals.title_of(terminals[a]) < Terminals.title_of(terminals[b]))
		built[project] = _lot(members, sizes, belt if not belt.is_empty() and project == belt["project"] else {})
		var padded: Vector2 = built[project].size + Vector2(LOT_GAP, LOT_GAP)
		area += padded.x * padded.y
	var wrap := sqrt(area * aspect)

	var cards := {}
	var lots := []
	var cursor := Vector2.ZERO
	var row_h := 0.0
	for project in names:
		var lot: Dictionary = built[project]
		if cursor.x > 0.0 and cursor.x + lot.size.x > wrap:
			cursor = Vector2(0, cursor.y + row_h + LOT_GAP)
			row_h = 0.0
		for address in lot.places:
			var size: Vector2 = sizes[address]
			var at: Vector2 = cursor + lot.places[address] if on_belt.has(address) else moved.get(address, cursor + lot.places[address])
			cards[address] = Rect2(at, size)
		lots.append({ "name": project, "rect": Rect2(cursor, lot.size) })
		cursor.x += lot.size.x + LOT_GAP
		row_h = maxf(row_h, lot.size.y)
	return { "cards": cards, "lots": lots }


## Card offsets inside one lot, and the lot's size. A belt's cards keep its
## offsets under the header; the rest flow PER_ROW to a row below the belt.
static func _lot(members: Array, sizes: Dictionary, belt := {}) -> Dictionary:
	var places := {}
	var on_belt: Dictionary = belt.get("cards", {})
	var belt_size: Vector2 = belt.get("size", Vector2.ZERO)
	var x := 0.0
	var y := LOT_HEADER + (belt_size.y + GAP if not belt.is_empty() else 0.0)
	var row_h := 0.0
	var width := belt_size.x
	var flowed := 0
	for address in members:
		if on_belt.has(address):
			places[address] = Vector2(0, LOT_HEADER) + on_belt[address]
			continue
		if flowed > 0 and flowed % PER_ROW == 0:
			x = 0.0
			y += row_h + GAP
			row_h = 0.0
		var size: Vector2 = sizes[address]
		places[address] = Vector2(x, y)
		x += size.x + GAP
		width = maxf(width, x - GAP)
		row_h = maxf(row_h, size.y)
		flowed += 1
	return { "places": places, "size": Vector2(maxf(width, 600.0), maxf(y + row_h, LOT_HEADER + belt_size.y)) }


## The smallest rect holding every rect in `rects`, or an empty Rect2.
static func bounds(rects: Array) -> Rect2:
	if rects.is_empty():
		return Rect2()
	var out: Rect2 = rects[0]
	for r in rects:
		out = out.merge(r)
	return out
