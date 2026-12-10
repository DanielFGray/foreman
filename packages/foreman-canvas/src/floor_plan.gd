## Where each region and card stands on the floor. Pure.
##
## A region is one project's box. Regions never intersect: a pinned region (the
## operator put it there) is an obstacle, and an unpinned one flows into the
## first free place past every pinned and placed region. Inside a region, cards
## flow PER_ROW to a row, or stand at the operator's offsets.
extends RefCounted

const GAP := 60.0
const PER_ROW := 4
const PROJECT_HEADER := 150.0
const PROJECT_MARGIN := 60.0      # how far a project's drawn plate reaches past its box
const MIN_BOX_W := 600.0
const MIN_BOX_H := 450.0         # room for a region with no card to hold its tower
const TIDY_SIZE := Vector2(380, 120)
const PROJECT_GAP := 320.0

## Where a project's name is drawn inside its box, and where a world slot's
## view stands in its place: the header band, at the left of the box.
const PROJECT_HEADER_X := 60.0
const PROJECT_HEADER_Y := 30.0

const Terminals := preload("res://src/terminals.gd")


## Places every terminal: one project box per project, in name order flowing
## left to right and wrapping so the whole floor has about the shape `aspect`
## (width / height) of the window; inside a project, cards in title order,
## PER_ROW to a row (what Tidy returns to).
##
## `spots` is the operator's arrangement (`spots`): a project with a spot has
## its origin there and no longer takes part in the flow, and a terminal with
## a spot stands at that offset from its project's origin instead of in its
## row. A project's box always wraps its cards (and its belt), wherever they
## stand, with the header above the topmost.
##
## `sizes` holds each card's size (`sizes_of`).
##
## `also` names projects that have no terminal but still get a region.
##
## `belt` is one project's line ({ project, size, cards: {address: offset} },
## from Line.card_places): it fills the top of that project's box,
## each of its cards stands at its offset there whatever its terminal's
## project, and the project's other cards flow below.
## Returns { cards: {address: Rect2}, projects: [{ name, rect, origin }],
## project_of: {address: name} }.
static func arrange(terminals: Dictionary, sizes: Dictionary, spots := {}, aspect := 1.6, belt := {}, headers := {}, also := []) -> Dictionary:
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

	# A project with no terminal still has its region, so the floor holds every
	# project the factory knows.
	for name in also:
		if not by_project.has(name):
			by_project[name] = []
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

	# Pinned regions are obstacles: every region a flowed one could land on is
	# in `taken` before the flow starts, and each flowed region joins it.
	var taken: Array[Rect2] = []
	for project in names:
		if pinned.has(project):
			taken.append(Rect2(pinned[project] + built[project].box.position, built[project].box.size))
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
			var found := _first_free(box.size, cursor, row_h, wrap, taken)
			cursor = found["cursor"]
			row_h = found["row_h"]
			origin = found["at"] - box.position
			taken.append(Rect2(found["at"], box.size))
			cursor.x = found["at"].x + box.size.x + PROJECT_GAP
			row_h = maxf(row_h, box.size.y)
		for address in built_box.places:
			cards[address] = Rect2(origin + built_box.places[address], sizes[address])
		projects.append({ "name": project, "rect": Rect2(origin + box.position, box.size), "origin": origin })
	return { "cards": cards, "projects": projects, "project_of": project_of }



## Where a flowed region of `size` goes: scanning from `cursor` along its row,
## wrapping at `wrap`, the first place whose plate clears every rect in
## `taken`. Returns { at, cursor, row_h }: `cursor` and `row_h` are the scan's
## state at `at`, so the next region carries on from it.
static func _first_free(size: Vector2, cursor: Vector2, row_h: float, wrap: float, taken: Array[Rect2]) -> Dictionary:
	# Each step moves right past one rect or down a row, and there are finitely
	# many rects, so the scan ends; the cap guards a bug here freezing the floor.
	for _step in 100000:
		if cursor.x > 0.0 and cursor.x + size.x > wrap:
			cursor = Vector2(0, cursor.y + row_h + PROJECT_GAP)
			row_h = 0.0
		var blocker = _blocking(Rect2(cursor, size), taken)
		if blocker == null:
			return { "at": cursor, "cursor": cursor, "row_h": row_h }
		var past: Rect2 = blocker
		row_h = maxf(row_h, past.end.y - cursor.y)
		cursor.x = past.end.x + PROJECT_GAP
		if cursor.x + size.x > wrap:
			cursor = Vector2(0, cursor.y + maxf(row_h, 1.0) + PROJECT_GAP)
			row_h = 0.0
	return { "at": cursor, "cursor": cursor, "row_h": row_h }


## The first rect of `taken` whose plate `region`'s plate touches, or null.
static func _blocking(region: Rect2, taken: Array[Rect2]):
	for other in taken:
		if region.grow(PROJECT_MARGIN).intersects(other.grow(PROJECT_MARGIN)):
			return other
	return null


## Every position where a region of `size` clears all of `obstacles`, among the
## ones a drag can reach: the wanted position, and the positions that touch an
## obstacle's edge (one plate gap away) in either axis. Pure candidates, in no
## order; a region at any of them intersects nothing.
static func free_spots(size: Vector2, want: Vector2, obstacles: Array[Rect2]) -> Array[Vector2]:
	var gap := PROJECT_MARGIN * 2.0
	var xs: Array[float] = [want.x]
	var ys: Array[float] = [want.y]
	for o in obstacles:
		xs.append_array([o.position.x - size.x - gap, o.end.x + gap])
		ys.append_array([o.position.y - size.y - gap, o.end.y + gap])
	var out: Array[Vector2] = []
	for x in xs:
		for y in ys:
			var at := Vector2(x, y)
			if _blocking(Rect2(at, size), obstacles) == null:
				out.append(at)
	return out


## The free spot nearest `want`: what a region drag previews and drops at.
static func nearest_free(size: Vector2, want: Vector2, obstacles: Array[Rect2]) -> Vector2:
	var best := want
	var best_cost := INF
	for at in free_spots(size, want, obstacles):
		var cost := at.distance_squared_to(want)
		if cost < best_cost:
			best = at
			best_cost = cost
	return best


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
	var box := Rect2(content.position - Vector2(0, header), Vector2(maxf(content.size.x, MIN_BOX_W), maxf(content.size.y + header, MIN_BOX_H)))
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


# --- sub-agents under their parent ---------------------------------------------
#
# `hc run` records the terminal that started another as its `parent`. A
# terminal whose parent is on the floor stands in a column under that parent,
# in the parent's project, and the project's flow gives the parent the room for
# the whole column. `arrange` places only the roots; `arrange_family` sizes
# their slots, and then stands the sub-agents under the places it returned, so
# a parent that is moved carries its column.
#
# A terminal is a root, and not a sub-agent, when it is pinned (herdr-app lists
# a pinned sub-agent on its own too), when it or its parent is on the
# production line, when its parent is absent or settled away, when the
# operator placed it, and when following parents would loop.

const INDENT := 80.0       # how far a sub-agent stands right of its parent
const KID_GAP := 30.0      # between a card and the sub-agent below it


## Splits `terminals` into { roots: {address: record}, kids: {root: [address]},
## root_of: {sub-agent: root} }. A root's sub-agents are all its descendants, in
## the order of a depth-first walk by `Terminals.before`. `on_belt` is the
## production line's cards; `spots` is `FloorPlan`'s places.
static func split_family(terminals: Dictionary, on_belt := {}, spots := no_spots()) -> Dictionary:
	var parent_of := {}
	for address in terminals:
		var record: Dictionary = terminals[address]
		var parent := Terminals.parent_of(record)
		if parent == "" or not terminals.has(parent) or on_belt.has(address) or on_belt.has(parent) \
				or Terminals.is_pinned(record) or spots["terminals"].has(Terminals.key_of(record)):
			continue
		parent_of[address] = parent
	var root_of := {}
	var children := {}
	for address in parent_of:
		var at: String = address
		for _step in terminals.size():
			if not parent_of.has(at):
				break
			at = parent_of[at]
		# A loop never reaches a root; its members stand alone.
		if parent_of.has(at):
			continue
		root_of[address] = at
		children.get_or_add(parent_of[address], []).append(address)
	var roots := {}
	var kids := {}
	for address in terminals:
		if root_of.has(address):
			continue
		roots[address] = terminals[address]
		var walked := []
		_walk(address, children, terminals, walked)
		if not walked.is_empty():
			kids[address] = walked
	return { "roots": roots, "kids": kids, "root_of": root_of }


static func _walk(address: String, children: Dictionary, terminals: Dictionary, out: Array) -> void:
	var list: Array = children.get(address, []).duplicate()
	list.sort_custom(func(a, b): return Terminals.before(terminals[a], terminals[b]))
	for kid in list:
		out.append(kid)
		_walk(kid, children, terminals, out)


## The size of each root's slot in the flow: its card, and the column of its
## sub-agents below. Other cards keep their size.
static func slot_sizes(sizes: Dictionary, kids: Dictionary) -> Dictionary:
	var out := sizes.duplicate()
	for root in kids:
		var slot: Vector2 = sizes[root]
		for kid in kids[root]:
			slot = Vector2(maxf(slot.x, INDENT + sizes[kid].x), slot.y + KID_GAP + sizes[kid].y)
		out[root] = slot
	return out


## `arrange` for terminals with sub-agents: the same answer, with each
## sub-agent's card under its root's and in the root's project, and `root_of`
## naming each sub-agent's root.
static func arrange_family(terminals: Dictionary, sizes: Dictionary, spots := no_spots(), aspect := 1.6, belt := {}, headers := {}, also := []) -> Dictionary:
	var family := split_family(terminals, belt.get("cards", {}), spots)
	var placed := arrange(family["roots"], slot_sizes(sizes, family["kids"]), spots, aspect, belt, headers, also)
	var cards: Dictionary = placed["cards"]
	for root in family["kids"]:
		var at: Rect2 = cards[root]
		cards[root] = Rect2(at.position, sizes[root])
		var y: float = at.position.y + sizes[root].y
		for kid in family["kids"][root]:
			cards[kid] = Rect2(Vector2(at.position.x + INDENT, y + KID_GAP), sizes[kid])
			y += KID_GAP + sizes[kid].y
			placed["project_of"][kid] = placed["project_of"][root]
	placed["root_of"] = family["root_of"]
	return placed
