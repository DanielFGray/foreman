## Where each card sits on the canvas, and how large it is. Pure.
##
## A card's terminal area must hold exactly the hc terminal's grid: an
## observer drawn at another size wraps or crops the screen hc sends it. The
## godotty Terminal node derives its grid from its pixel size and font size,
## so the size comes from godotty's cell metrics (`tests/probe.gd` measures
## them against the godotty build scripts/build-godotty makes). The font size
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
## table was measured: `tests/probe.gd` checks every row against the built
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
const PROJECT_HEADER := 150.0
const PROJECT_MARGIN := 60.0      # how far a project's drawn plate reaches past its box
const MIN_BOX_W := 600.0
const TIDY_SIZE := Vector2(380, 120)
const PROJECT_GAP := 320.0

## Where a project's name is drawn inside its box, and where a world slot's
## view stands in its place: the header band, at the left of the box.
const PROJECT_HEADER_X := 60.0
const PROJECT_HEADER_Y := 30.0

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


## Places every terminal: one project box per project, in name order flowing
## left to right and wrapping so the whole floor has about the shape `aspect`
## (width / height) of the window; inside a project, cards in title order,
## PER_ROW to a row (what Tidy returns to).
##
## `spots` is the operator's arrangement (`Spots`): a project with a spot has
## its origin there and no longer takes part in the flow, and a terminal with
## a spot stands at that offset from its project's origin instead of in its
## row. A project's box always wraps its cards (and its belt), wherever they
## stand, with the header above the topmost.
##
## `sizes` holds each card's size (`sizes_of`).
##
## `belt` is one project's line ({ project, size, cards: {address: offset} },
## from FactoryWorld.card_places): it fills the top of that project's box,
## each of its cards stands at its offset there whatever its terminal's
## project, and the project's other cards flow below.
## Returns { cards: {address: Rect2}, projects: [{ name, rect, origin }],
## project_of: {address: name} }.
static func arrange(terminals: Dictionary, sizes: Dictionary, spots := {}, aspect := 1.6, belt := {}, headers := {}) -> Dictionary:
	var on_belt: Dictionary = belt.get("cards", {})
	var pinned: Dictionary = spots.get("projects", {})
	var offsets: Dictionary = spots.get("terminals", {})
	var by_project := {}
	if not belt.is_empty():
		by_project[belt["project"]] = []
	var project_of := {}
	for address in terminals:
		var project: String = belt["project"] if on_belt.has(address) else Terminals.project_of(terminals[address])
		project_of[address] = project
		if not by_project.has(project):
			by_project[project] = []
		by_project[project].append(address)

	var names := by_project.keys()
	names.sort()
	var built := {}
	var area := 0.0
	for project in names:
		var members: Array = by_project[project]
		members = flow_order(members, terminals)
		var on_this_belt: Dictionary = belt if not belt.is_empty() and project == belt["project"] else {}
		built[project] = _project_box(members, sizes, on_this_belt, terminals, offsets, maxf(PROJECT_HEADER, headers.get(project, 0.0)))
		if not pinned.has(project):
			var padded: Vector2 = built[project].box.size + Vector2(PROJECT_GAP, PROJECT_GAP)
			area += padded.x * padded.y
	var wrap := sqrt(area * aspect)

	var cards := {}
	var projects := []
	var cursor := Vector2.ZERO
	var row_h := 0.0
	for project in names:
		var built_box: Dictionary = built[project]
		var box: Rect2 = built_box.box
		var origin: Vector2
		if pinned.has(project):
			origin = pinned[project]
		else:
			if cursor.x > 0.0 and cursor.x + box.size.x > wrap:
				cursor = Vector2(0, cursor.y + row_h + PROJECT_GAP)
				row_h = 0.0
			origin = cursor - box.position
			cursor.x += box.size.x + PROJECT_GAP
			row_h = maxf(row_h, box.size.y)
		for address in built_box.places:
			cards[address] = Rect2(origin + built_box.places[address], sizes[address])
		projects.append({ "name": project, "rect": Rect2(origin + box.position, box.size), "origin": origin })
	return { "cards": cards, "projects": projects, "project_of": project_of }


## The order a project's cards flow in (`Terminals.before`).
static func flow_order(members: Array, terminals: Dictionary) -> Array:
	var out := members.duplicate()
	out.sort_custom(func(a, b): return Terminals.before(terminals[a], terminals[b]))
	return out


## The task groups on the floor, from `arrange`'s result: each task with two
## or more agents standing in one project's flow, as { task, project, anchor },
## where `anchor` is the rect of the group's first row of cards (the task id is
## drawn over it). A card the operator placed (a spot), the belt holds, or that
## stands in a sub-agent column (`root_of`) is not in the flow, so it is not in
## a group.
static func task_groups(terminals: Dictionary, arranged: Dictionary, spots := {}, belt := {}) -> Array:
	var offsets: Dictionary = spots.get("terminals", {})
	var on_belt: Dictionary = belt.get("cards", {})
	var column_of: Dictionary = arranged.get("root_of", {})
	var by_key := {}
	for address in flow_order(arranged["cards"].keys(), terminals):
		if column_of.has(address):
			continue
		var record: Dictionary = terminals[address]
		var task := Terminals.task_of(record)
		if task == "" or on_belt.has(address) or offsets.has(Terminals.key_of(record)):
			continue
		var key := "%s\n%s" % [arranged["project_of"][address], task]
		if not by_key.has(key):
			by_key[key] = { "task": task, "project": arranged["project_of"][address], "members": [] }
		by_key[key]["members"].append(address)
	var out := []
	for key in by_key:
		var members: Array = by_key[key]["members"]
		if members.size() < 2:
			continue
		var first: Rect2 = arranged["cards"][members[0]]
		var anchor := first
		for address in members:
			var rect: Rect2 = arranged["cards"][address]
			if is_equal_approx(rect.position.y, first.position.y):
				anchor = anchor.merge(rect)
		out.append({ "task": by_key[key]["task"], "project": by_key[key]["project"], "anchor": anchor })
	return out


## The card a key moves the selection to: the nearest card in direction `dir`
## (a unit vector along an axis) from card `from`, among the cards of its own
## project first, else among every card. A card is in the direction when its
## centre is past `from`'s centre along it; the nearest has the least distance
## along it plus twice the distance across it, so a card in line wins over a
## nearer one off to the side. "" when no card lies that way.
## `places` is address -> Rect2; `project_of` is address -> project name.
static func neighbour(places: Dictionary, project_of: Dictionary, from: String, dir: Vector2) -> String:
	if not places.has(from):
		return ""
	var here: Vector2 = places[from].get_center()
	for same_project in [true, false]:
		var found := ""
		var found_cost := INF
		for address in places:
			if address == from or (project_of.get(address) == project_of.get(from)) != same_project:
				continue
			var offset: Vector2 = places[address].get_center() - here
			var along := offset.dot(dir)
			if along <= 0.0:
				continue
			var cost := along + 2.0 * absf(offset.dot(Vector2(dir.y, dir.x)))
			if cost < found_cost or (is_equal_approx(cost, found_cost) and address < found):
				found = address
				found_cost = cost
		if found != "":
			return found
	return ""


## The card whose centre is nearest `point`: where a key's selection starts
## when none is selected. "" when there are no cards.
static func nearest(places: Dictionary, point: Vector2) -> String:
	var found := ""
	var found_cost := INF
	for address in places:
		var cost: float = places[address].get_center().distance_squared_to(point)
		if cost < found_cost or (cost == found_cost and address < found):
			found = address
			found_cost = cost
	return found


## Card offsets from one project's origin, and the box that wraps them, in the
## same offsets. A belt's cards keep its offsets under the header; the rest
## flow PER_ROW to a row below the belt; a terminal with a spot stands at its
## offset and leaves its slot in the flow empty, so the others do not shift
## while it is dragged.
##
## `header` is how tall the project's header band is: the strip above its
## cards, where its name goes and where a world slot's view stands. It is
## taller when a view stands there, so the view does not lie over the cards.
static func _project_box(members: Array, sizes: Dictionary, belt: Dictionary, terminals: Dictionary, offsets: Dictionary, header: float) -> Dictionary:
	var places := {}
	var on_belt: Dictionary = belt.get("cards", {})
	var belt_size: Vector2 = belt.get("size", Vector2.ZERO)
	var x := 0.0
	var y := header + (belt_size.y + GAP if not belt.is_empty() else 0.0)
	var row_h := 0.0
	var flowed := 0
	for address in members:
		if on_belt.has(address):
			places[address] = Vector2(0, header) + on_belt[address]
			continue
		if flowed > 0 and flowed % PER_ROW == 0:
			x = 0.0
			y += row_h + GAP
			row_h = 0.0
		places[address] = Vector2(x, y)
		x += sizes[address].x + GAP
		row_h = maxf(row_h, sizes[address].y)
		flowed += 1
	# A terminal with a spot leaves a hole in the row it would have flowed into.
	for address in members:
		var spot = offsets.get(Terminals.key_of(terminals[address]))
		if spot != null and not on_belt.has(address):
			places[address] = spot
	var rects := []
	for address in places:
		rects.append(Rect2(places[address], sizes[address]))
	if not belt.is_empty():
		rects.append(Rect2(Vector2(0, header), belt_size))
	var content := bounds(rects)
	# The header sits above the topmost card; a box is never narrower than its name.
	var box := Rect2(content.position - Vector2(0, header), Vector2(maxf(content.size.x, MIN_BOX_W), content.size.y + header))
	return { "places": places, "box": box }


## The header strip of a project's box: where its name is drawn and where a
## drag moves the project. It reaches PROJECT_MARGIN past the box's edges, as
## the drawn plate does.
static func header_rect(box: Rect2) -> Rect2:
	return Rect2(box.position - Vector2(PROJECT_MARGIN, PROJECT_MARGIN), Vector2(box.size.x + PROJECT_MARGIN * 2.0, PROJECT_HEADER + PROJECT_MARGIN))


## The Tidy button in a project's header, at its right end.
static func tidy_rect(box: Rect2) -> Rect2:
	var header := header_rect(box)
	return Rect2(Vector2(header.end.x - PROJECT_MARGIN - TIDY_SIZE.x, header.position.y + 30.0), TIDY_SIZE)


# --- the operator's arrangement ----------------------------------------------

## `Spots` is { projects: {name: Vector2}, terminals: {key: Vector2} }, the
## canvas's places in foreman's FloorLayout: a project's origin, and a
## terminal's offset from its project's origin (key: Terminals.key_of). The
## canvas keeps none of it on disk.

static func no_spots() -> Dictionary:
	return { "projects": {}, "terminals": {} }


## The spots a FloorLayout value holds.
static func spots_of(layout: Dictionary) -> Dictionary:
	var out := no_spots()
	var canvas = layout.get("canvas")
	if typeof(canvas) != TYPE_DICTIONARY:
		return out
	for kind in out:
		for name in canvas.get(kind, {}):
			var place: Dictionary = canvas[kind][name]
			out[kind][name] = Vector2(place["x"], place["y"])
	return out


## What a CanvasPlace call carries to set `spots`' named places:
## { projects: {name: {x, y}}, terminals: {key: {x, y}} }, whole numbers.
static func place_payload(spots: Dictionary, projects: Array, terminal_keys: Array) -> Dictionary:
	var out := { "projects": {}, "terminals": {} }
	for name in projects:
		out["projects"][name] = _place(spots["projects"][name])
	for key in terminal_keys:
		out["terminals"][key] = _place(spots["terminals"][key])
	return out


## What a CanvasPlace call carries to forget the spots of `project`'s
## terminals (`keys`) and of the project itself; with no project named, every
## spot there is.
static func forget_payload(spots: Dictionary, project := "", keys := []) -> Dictionary:
	var out := { "projects": {}, "terminals": {} }
	if project == "":
		for name in spots["projects"]:
			out["projects"][name] = null
		for key in spots["terminals"]:
			out["terminals"][key] = null
	else:
		out["projects"][project] = null
		for key in keys:
			out["terminals"][key] = null
	return out


## `spots` with a CanvasPlace payload applied: places set, null ones forgotten.
static func apply(spots: Dictionary, payload: Dictionary) -> void:
	for kind in ["projects", "terminals"]:
		for name in payload[kind]:
			var place = payload[kind][name]
			if place == null:
				spots[kind].erase(name)
			else:
				spots[kind][name] = Vector2(place["x"], place["y"])


static func _place(at: Vector2) -> Dictionary:
	return { "x": roundi(at.x), "y": roundi(at.y) }


# --- keeping the floor clear -------------------------------------------------

## The grid a dragged card snaps to, in world units. A card rests on a grid
## line, so the operator can put one back where it was.
const GRID := 40.0

## The space two cards keep, in world units. A card that comes within this of
## another pushes it aside.
const PLACE_GAP := 60.0


## `at` on the grid: the nearest grid line, so a dragged card lands on one.
static func snap(at: Vector2) -> Vector2:
	return Vector2(snappedf(at.x, GRID), snappedf(at.y, GRID))


## Whether two rects overlap or stand closer than PLACE_GAP.
static func touches(a: Rect2, b: Rect2) -> bool:
	return a.position.x < b.end.x + PLACE_GAP and b.position.x < a.end.x + PLACE_GAP \
		and a.position.y < b.end.y + PLACE_GAP and b.position.y < a.end.y + PLACE_GAP


## The rects `mover` overlaps (or comes within PLACE_GAP of), moved right or
## down, whichever takes the shorter move, to the next grid line that clears
## it. The rects they then overlap move in turn. Rectangles only move right
## and down, so the cascade ends.
##
## `rects` is an array of { key: String, rect: Rect2 }; the answer is the
## rectangles that moved, as { key: String, rect: Rect2 }, `mover` excluded.
static func push_aside(rects: Array, mover: String) -> Array:
	var now := {}
	for one in rects:
		now[one["key"]] = one["rect"]
	if not now.has(mover):
		return []
	var moved := {}
	var queue := [mover]
	# Each step moves one rectangle by at least a grid step, so the cascade is
	# finite; the cap guards against a bug here freezing the floor.
	var steps := 0
	while queue.size() > 0 and steps < 10000:
		steps += 1
		var pusher_key: String = queue.pop_front()
		var pusher: Rect2 = now[pusher_key]
		for key in now.keys():
			# The card that moved does not push the card that pushed it, and a
			# card never pushes itself.
			if key == mover or key == pusher_key:
				continue
			var other: Rect2 = now[key]
			if not touches(pusher, other):
				continue
			var right := snappedf(pusher.end.x + PLACE_GAP, GRID) - other.position.x
			var down := snappedf(pusher.end.y + PLACE_GAP, GRID) - other.position.y
			if right <= down:
				other.position.x += right
			else:
				other.position.y += down
			now[key] = other
			moved[key] = other
			queue.append(key)
	var out := []
	for key in moved.keys():
		out.append({ "key": key, "rect": moved[key] })
	return out


## The rects floated up as far as they go: each, top to bottom, rises to
## PLACE_GAP below the lowest rect above it that shares any of its width. A
## rect with no rect above it keeps its place, so a card the operator put on
## its own does not jump to the corner. A push only moves rects down, so
## without this the floor fills with empty rows. The answer is the rectangles
## that moved.
static func compacted(rects: Array) -> Array:
	# Top to bottom: a rect floats up to the one above it, so the ones above
	# must be settled first.
	var ordered := rects.duplicate()
	ordered.sort_custom(func(a, b):
		if is_equal_approx(a["rect"].position.y, b["rect"].position.y):
			return a["rect"].position.x < b["rect"].position.x
		return a["rect"].position.y < b["rect"].position.y)
	var done := []
	var moved := []
	for one in ordered:
		var r: Rect2 = one["rect"]
		var y := r.position.y
		var above_any := false
		var below := 0.0
		for above in done:
			var a: Rect2 = above["rect"]
			if a.position.x < r.end.x and r.position.x < a.end.x:
				above_any = true
				# The lowest rect above it: the card floats up to just below it.
				below = maxf(below, a.end.y + PLACE_GAP)
		if above_any:
			y = below
		done.append({ "key": one["key"], "rect": Rect2(r.position.x, y, r.size.x, r.size.y) })
		if y != r.position.y:
			moved.append({ "key": one["key"], "rect": Rect2(r.position.x, y, r.size.x, r.size.y) })
	return moved


## The smallest rect holding every rect in `rects`, or an empty Rect2.
static func bounds(rects: Array) -> Rect2:
	if rects.is_empty():
		return Rect2()
	var out: Rect2 = rects[0]
	for r in rects:
		out = out.merge(r)
	return out
