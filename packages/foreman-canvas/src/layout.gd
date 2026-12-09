## Where each card sits on the canvas, and how large it is. Pure.
##
## A card's terminal area must hold exactly the hc terminal's grid: an
## observer drawn at another size wraps or crops the screen hc sends it. The
## godotty Terminal node derives its grid from its pixel size and font size,
## so the size comes from godotty's cell metrics at FONT_SIZE (`tests/probe.gd`
## measures them against the godotty version scripts/fetch-godotty pins).
extends RefCounted

const FONT_SIZE := 14
const CELL := Vector2(9, 20)
const PAD := Vector2(10, 10)
const TITLE_H := 44.0
const MIN_GRID := Vector2i(20, 5)
const MAX_GRID := Vector2i(400, 200)

const GAP := 60.0
const PER_ROW := 4
const LOT_HEADER := 150.0
const LOT_GAP := 320.0

const Terminals := preload("res://src/terminals.gd")


## The pixel size of a Terminal node that holds `grid` cells.
static func term_size(grid: Vector2i) -> Vector2:
	return Vector2(grid) * CELL + PAD


static func card_size(grid: Vector2i) -> Vector2:
	return term_size(grid) + Vector2(0, TITLE_H)


## The largest grid whose Terminal fits in `px` pixels, within MIN_GRID and
## MAX_GRID: what a card's corner drag asks for.
static func grid_for(px: Vector2) -> Vector2i:
	var cells := ((px - PAD) / CELL).floor()
	return Vector2i(cells).clamp(MIN_GRID, MAX_GRID)


## Each terminal's card size: the grid in `held` (Terminals.key_of -> grid)
## when the canvas holds one for it, else the terminal's own.
static func sizes_of(terminals: Dictionary, held: Dictionary = {}) -> Dictionary:
	var out := {}
	for address in terminals:
		var record: Dictionary = terminals[address]
		out[address] = card_size(held.get(Terminals.key_of(record), Terminals.grid_of(record)))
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
