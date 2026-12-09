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


## Places every terminal: one lot per project, lots in name order flowing
## left to right and wrapping so the whole floor has about the shape `aspect`
## (width / height) of the window; inside a lot, cards in title order, PER_ROW
## to a row. `moved` (address -> position) holds cards the operator
## dragged; they keep their spot and the rest stay where the flow puts them.
## Returns { cards: {address: Rect2}, lots: [{ name, rect }] }.
static func arrange(terminals: Dictionary, moved: Dictionary = {}, aspect := 1.6) -> Dictionary:
	var by_project := {}
	for address in terminals:
		var project := Terminals.project_of(terminals[address])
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
		built[project] = _lot(members, terminals)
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
			var size := card_size(Terminals.grid_of(terminals[address]))
			var at: Vector2 = moved.get(address, cursor + lot.places[address])
			cards[address] = Rect2(at, size)
		lots.append({ "name": project, "rect": Rect2(cursor, lot.size) })
		cursor.x += lot.size.x + LOT_GAP
		row_h = maxf(row_h, lot.size.y)
	return { "cards": cards, "lots": lots }


## Card offsets inside one lot, and the lot's size.
static func _lot(members: Array, terminals: Dictionary) -> Dictionary:
	var places := {}
	var x := 0.0
	var y := LOT_HEADER
	var row_h := 0.0
	var width := 0.0
	for i in members.size():
		if i > 0 and i % PER_ROW == 0:
			x = 0.0
			y += row_h + GAP
			row_h = 0.0
		var size := card_size(Terminals.grid_of(terminals[members[i]]))
		places[members[i]] = Vector2(x, y)
		x += size.x + GAP
		width = maxf(width, x - GAP)
		row_h = maxf(row_h, size.y)
	return { "places": places, "size": Vector2(maxf(width, 600.0), y + row_h) }


## The smallest rect holding every rect in `rects`, or an empty Rect2.
static func bounds(rects: Array) -> Rect2:
	if rects.is_empty():
		return Rect2()
	var out: Rect2 = rects[0]
	for r in rects:
		out = out.merge(r)
	return out
