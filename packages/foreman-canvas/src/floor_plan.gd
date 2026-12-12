## Where each region and card stands on the floor. Pure.
##
## A region is one project's box. Regions never intersect. Pinned regions (the
## operator put them there) claim their spots first, in name order: one whose
## spot a region before it already holds, because a region grew or two were
## pinned on one spot, stands at the free place nearest its spot. Unpinned
## regions then flow into the first free place past every placed region.
## Inside a region, cards stand in a strip of columns, or at the operator's
## offsets.
extends RefCounted

const GAP := 60.0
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
const Attention := preload("res://src/attention.gd")


## Places every terminal: one project box per project, in name order flowing
## left to right and wrapping so the whole floor has about the shape `aspect`
## (width / height) of the window; inside a project, the strip: its cards in
## columns left to right (`strip_columns`).
##
## `spots` is the operator's arrangement (`spots`): a project with a spot has
## its origin there and no longer takes part in the flow, a terminal with a
## spot (a float) stands at that offset from its project's origin instead of
## in the strip, and a project's saved strip orders its columns. A project's
## box always wraps its cards (and its belt), wherever they stand, with the
## header above the topmost.
##
## `sizes` holds each card's size (`sizes_of`).
##
## `also` names projects that have no terminal but still get a region.
##
## `belts` holds each project's line, by project name ({ size, cards:
## {address: offset} }, from Line.card_places): a line fills the top of its
## project's box, each of its cards stands at its offset there whatever its
## terminal's project, and the project's other cards flow below.
## Returns { cards: {address: Rect2}, projects: [{ name, rect, origin }],
## project_of: {address: name}, columns: {project: [{ cards, width }]} }: `columns`
## is each project's strip.
static func arrange(terminals: Dictionary, sizes: Dictionary, spots := {}, aspect := 1.6, belts := {}, headers := {}, also := []) -> Dictionary:
	var on_belt := belt_cards(belts)
	var pinned: Dictionary = spots.get("projects", {})
	var offsets: Dictionary = spots.get("terminals", {})
	var strips: Dictionary = spots.get("strips", {})
	var by_project := {}
	for name in belts:
		by_project[name] = []
	var project_of := {}
	for address in terminals:
		var project: String = on_belt[address] if on_belt.has(address) else Terminals.project_of(terminals[address])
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
		built[project] = _project_box(members, sizes, belts.get(project, {}), terminals, offsets, maxf(PROJECT_HEADER, headers.get(project, 0.0)), strips.get(project, []))
		if not pinned.has(project):
			var padded: Vector2 = built[project].box.size + Vector2(PROJECT_GAP, PROJECT_GAP)
			area += padded.x * padded.y
	var wrap := sqrt(area * aspect)

	# Pinned regions claim their spots before the flow starts, so every region
	# a flowed one could land on is in `taken`; each flowed region joins it.
	var taken: Array[Rect2] = []
	var origins := {}
	for project in names:
		if pinned.has(project):
			var box: Rect2 = built[project].box
			var want: Vector2 = pinned[project] + box.position
			var at := nearest_free(box.size, want, taken)
			origins[project] = pinned[project] if at == want else at - box.position
			taken.append(Rect2(at, box.size))
	var cards := {}
	var projects := []
	var columns := {}
	var cursor := Vector2.ZERO
	var row_h := 0.0
	for project in names:
		var built_box: Dictionary = built[project]
		var box: Rect2 = built_box.box
		var origin: Vector2
		if pinned.has(project):
			origin = origins[project]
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
		columns[project] = built_box.columns
	return { "cards": cards, "projects": projects, "project_of": project_of, "columns": columns }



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
## ones a drag can reach: the wanted position, and the grid lines nearest an
## obstacle's edge (at least one plate gap away) in either axis. Pure
## candidates, in no order; a region at any of them intersects nothing. One
## always exists: left of the leftmost obstacle is clear of all of them.
static func free_spots(size: Vector2, want: Vector2, obstacles: Array[Rect2]) -> Array[Vector2]:
	var gap := PROJECT_MARGIN * 2.0
	var xs: Array[float] = [want.x]
	var ys: Array[float] = [want.y]
	for o in obstacles:
		# Rounded away from the obstacle, so the grid line is still clear of it.
		xs.append_array([floorf((o.position.x - size.x - gap) / GRID) * GRID, ceilf((o.end.x + gap) / GRID) * GRID])
		ys.append_array([floorf((o.position.y - size.y - gap) / GRID) * GRID, ceilf((o.end.y + gap) / GRID) * GRID])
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


## Every line's cards, address -> the project whose line holds the card.
static func belt_cards(belts: Dictionary) -> Dictionary:
	var out := {}
	for name in belts:
		for address in belts[name].get("cards", {}):
			out[address] = name
	return out


## How wide `members`' strip stands (`strip_columns` with the project's
## `saved` strip): each column as wide as its widest card, GAP apart. A
## project's line is drawn this wide (`Line.fit_scale`), so it fits the region
## its terminals make. 0 for no members.
static func strip_width(members: Array, sizes: Dictionary, terminals: Dictionary, saved := []) -> float:
	var width := 0.0
	for column in strip_columns(members, terminals, saved):
		var widest := 0.0
		for address in column["cards"]:
			widest = maxf(widest, sizes[address].x)
		width += (GAP if width > 0.0 else 0.0) + widest
	return width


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
static func task_groups(terminals: Dictionary, arranged: Dictionary, spots := {}, belts := {}) -> Array:
	var offsets: Dictionary = spots.get("terminals", {})
	var on_belt := belt_cards(belts)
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


## Card offsets from one project's origin, the box that wraps them, in the
## same offsets, and the project's strip. A belt's cards keep its offsets under
## the header; a terminal with a spot (a float) stands at its offset; the rest
## stand in the strip below the belt (`strip_columns` with the project's
## `saved` strip), each column's cards top to bottom, GAP apart.
##
## `header` is how tall the project's header band is: the strip above its
## cards, where its name goes and where a world slot's view stands. It is
## taller when a view stands there, so the view does not lie over the cards.
static func _project_box(members: Array, sizes: Dictionary, belt: Dictionary, terminals: Dictionary, offsets: Dictionary, header: float, saved: Array) -> Dictionary:
	var places := {}
	var on_belt: Dictionary = belt.get("cards", {})
	var belt_size: Vector2 = belt.get("size", Vector2.ZERO)
	var top := header + (belt_size.y + GAP if not belt.is_empty() else 0.0)
	var free := []
	for address in members:
		var spot = offsets.get(Terminals.key_of(terminals[address]))
		if on_belt.has(address):
			places[address] = Vector2(0, header) + on_belt[address]
		elif spot != null:
			places[address] = spot
		else:
			free.append(address)
	var columns := strip_columns(free, terminals, saved)
	var x := 0.0
	for column in columns:
		var y := top
		var widest := 0.0
		for address in column["cards"]:
			places[address] = Vector2(x, y)
			y += sizes[address].y + GAP
			widest = maxf(widest, sizes[address].x)
		x += widest + GAP
	var rects := []
	for address in places:
		rects.append(Rect2(places[address], sizes[address]))
	if not belt.is_empty():
		rects.append(Rect2(Vector2(0, header), belt_size))
	var content := bounds(rects)
	# The header sits above the topmost card; a box is never narrower than its name.
	var box := Rect2(content.position - Vector2(0, header), Vector2(maxf(content.size.x, MIN_BOX_W), maxf(content.size.y + header, MIN_BOX_H)))
	return { "places": places, "box": box, "columns": columns }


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

## `Spots` is { projects: {name: Vector2}, terminals: {key: Vector2}, strips:
## {project: [[key]]} }, the canvas's arrangement in foreman's FloorLayout: a
## project's origin, a float's offset from its project's origin (key:
## Terminals.key_of), and each project's strip as columns of terminal keys. The
## canvas keeps none of it on disk.

static func no_spots() -> Dictionary:
	return { "projects": {}, "terminals": {}, "strips": {} }


## The spots a FloorLayout value holds.
static func spots_of(layout: Dictionary) -> Dictionary:
	var out := no_spots()
	var canvas = layout.get("canvas")
	if typeof(canvas) != TYPE_DICTIONARY:
		return out
	for kind in ["projects", "terminals"]:
		for name in canvas.get(kind, {}):
			var place: Dictionary = canvas[kind][name]
			out[kind][name] = Vector2(place["x"], place["y"])
	out["strips"] = canvas.get("strips", {}).duplicate(true)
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


## `spots` with a CanvasPlace payload applied: places and strips set, null
## ones forgotten.
static func apply(spots: Dictionary, payload: Dictionary) -> void:
	for kind in ["projects", "terminals"]:
		for name in payload[kind]:
			var place = payload[kind][name]
			if place == null:
				spots[kind].erase(name)
			else:
				spots[kind][name] = Vector2(place["x"], place["y"])
	for project in payload.get("strips", {}):
		var strip = payload["strips"][project]
		if strip == null:
			spots["strips"].erase(project)
		else:
			spots["strips"][project] = strip.duplicate(true)


static func _place(at: Vector2) -> Dictionary:
	return { "x": roundi(at.x), "y": roundi(at.y) }


# --- keeping the floor clear -------------------------------------------------

## The grid a dragged card snaps to, in world units. A card rests on a grid
## line, so the operator can put one back where it was.
const GRID := 40.0

## `at` on the grid: the nearest grid line, so a dragged card lands on one.
static func snap(at: Vector2) -> Vector2:
	return Vector2(snappedf(at.x, GRID), snappedf(at.y, GRID))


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
##
## With `deck`, for the tilted floor, each strip column of two or more cards
## (its roots and their sub-agents) is a deck: its cards lie on top of each
## other at the column's place, each DECK_STEP past the one below, in
## `deck_order`. The regions keep their flat size, so a region does not move
## when the floor tilts. `decks` lists them as { project, cards (bottom to
## top), rect }. `stacked` is every card's place on the flat floor (the same
## as `cards` without `deck`): flying to a card ends on the flat floor, where
## a deck is a stack again.
static func arrange_family(terminals: Dictionary, sizes: Dictionary, spots := no_spots(), aspect := 1.6, belts := {}, headers := {}, also := [], deck := false) -> Dictionary:
	var family := split_family(terminals, belt_cards(belts), spots)
	var placed := arrange(family["roots"], slot_sizes(sizes, family["kids"]), spots, aspect, belts, headers, also)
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
	placed["decks"] = []
	placed["stacked"] = cards.duplicate()
	if deck:
		for project in placed["columns"]:
			for column in placed["columns"][project]:
				var members := []
				for root in column["cards"]:
					members.append(root)
					members.append_array(family["kids"].get(root, []))
				if members.size() < 2:
					continue
				var order := deck_order(members, terminals)
				var at: Vector2 = cards[column["cards"][0]].position
				var rect := Rect2(at, sizes[order[0]])
				for i in order.size():
					cards[order[i]] = Rect2(at + DECK_STEP * i, sizes[order[i]])
					rect = rect.merge(cards[order[i]])
				placed["decks"].append({ "project": project, "cards": order, "rect": rect })
	return placed


# --- the strip -----------------------------------------------------------------
#
# A project's free terminals (no line card, no float) stand in a strip of
# columns, left to right, as niri tiles windows. A column is { cards, width }:
# `cards` lists roots (`split_family`), each with its sub-agents under it, and
# `width` is "" (as wide as its cards) or one of WIDTHS, a share of the window.
# The operator's strip (spots.strips) is saved with terminal keys for cards.

## How far each card of a deck lies past the one below it.
const DECK_STEP := Vector2(28, 28)

## The widths a column cycles through, and what share of the window each is.
const WIDTHS := ["1/3", "1/2", "2/3"]
const FULL := "1"
const SHARE := { "1/3": 1.0 / 3.0, "1/2": 0.5, "2/3": 2.0 / 3.0, "1": 1.0 }


## `members`' columns: the `saved` strip's columns first, each keeping its
## width and only its keys that name a member, then each member no column holds
## alone in a column of its own, in `flow_order`. An empty column is dropped,
## and a key listed twice stands in its first column only.
static func strip_columns(members: Array, terminals: Dictionary, saved := []) -> Array:
	var by_key := {}
	for address in members:
		by_key[Terminals.key_of(terminals[address])] = address
	var used := {}
	var out := []
	for column in saved:
		var kept := []
		for key in column.get("cards", []):
			if by_key.has(key) and not used.has(key):
				kept.append(by_key[key])
				used[key] = true
		if not kept.is_empty():
			out.append({ "cards": kept, "width": column.get("width", "") })
	for address in flow_order(members, terminals):
		if not used.has(Terminals.key_of(terminals[address])):
			out.append({ "cards": [address], "width": "" })
	return out


## The grid each card of a column with a width is held at, by terminal key:
## the column takes its share of `window` (world units at the zoom where the
## font is drawn 1:1) less a GAP when it is not the whole width, and its cards
## (roots and their sub-agents) split the window's height. `grid_for(px)` is
## the grid whose card fits `px` (`Cell.fit_grid` at the canvas's font).
static func strip_grids(strips: Dictionary, kids: Dictionary, terminals: Dictionary, window: Vector2, grid_for: Callable) -> Dictionary:
	var out := {}
	for project in strips:
		for column in strips[project]:
			if column["width"] == "":
				continue
			var members := []
			for root in column["cards"]:
				members.append(root)
				members.append_array(kids.get(root, []))
			var share: float = SHARE[column["width"]]
			var px := Vector2(window.x * share - (GAP if share < 1.0 else 0.0), (window.y - GAP * (members.size() - 1)) / members.size())
			var grid: Vector2i = grid_for.call(px)
			for address in members:
				out[Terminals.key_of(terminals[address])] = grid
	return out


## `cards` from the bottom of a deck to its top: a card that needs the operator
## (`Attention.needs_operator`) lies above one that does not, and among equals
## the latest activity (hc's `status_ms`) lies higher.
static func deck_order(cards: Array, terminals: Dictionary) -> Array:
	var out := cards.duplicate()
	out.sort_custom(func(a, b):
		var ra: Dictionary = terminals[a]
		var rb: Dictionary = terminals[b]
		var na := Attention.needs_operator(ra)
		var nb := Attention.needs_operator(rb)
		if na != nb:
			return nb
		var ma := Terminals.status_ms_of(ra)
		var mb := Terminals.status_ms_of(rb)
		if ma != mb:
			return ma < mb
		return a < b)
	return out


## `columns` with the column holding `address` swapped with the one `step`
## away (-1 left, 1 right); unchanged at the strip's end.
static func move_column(columns: Array, address: String, step: int) -> Array:
	var at := _column_at(columns, address)
	var to := at + step
	if at < 0 or to < 0 or to >= columns.size():
		return columns
	var out := columns.duplicate(true)
	var moved: Dictionary = out[at]
	out[at] = out[to]
	out[to] = moved
	return out


## niri's consume-or-expel toward `step` (-1 left, 1 right): `address` alone in
## its column joins the foot of the column on that side; `address` sharing its
## column leaves it for a new column of its own, with no width, on that side.
## Unchanged when a lone card has no column on that side.
static func consume_or_expel(columns: Array, address: String, step: int) -> Array:
	var at := _column_at(columns, address)
	if at < 0:
		return columns
	var out := columns.duplicate(true)
	if out[at]["cards"].size() > 1:
		out[at]["cards"].erase(address)
		out.insert(at + 1 if step > 0 else at, { "cards": [address], "width": "" })
		return out
	var to := at + step
	if to < 0 or to >= out.size():
		return columns
	out[to]["cards"].append(address)
	out.remove_at(at)
	return out


## `columns` with the width of the column holding `address` at the next of
## WIDTHS: none and the whole width go to the first.
static func cycle_width(columns: Array, address: String) -> Array:
	var at := _column_at(columns, address)
	if at < 0:
		return columns
	return with_width(columns, address, WIDTHS[(WIDTHS.find(columns[at]["width"]) + 1) % WIDTHS.size()])


## `columns` with the column holding `address` at the whole width, or, when it
## is there already, back to as wide as its cards.
static func maximise(columns: Array, address: String) -> Array:
	var at := _column_at(columns, address)
	if at < 0:
		return columns
	return with_width(columns, address, "" if columns[at]["width"] == FULL else FULL)


## `columns` with the column holding `address` at `width` ("" for as wide as
## its cards).
static func with_width(columns: Array, address: String, width: String) -> Array:
	var at := _column_at(columns, address)
	if at < 0 or columns[at]["width"] == width:
		return columns
	var out := columns.duplicate(true)
	out[at]["width"] = width
	return out


## `columns` with the `fresh` roots that stand alone in a column of their own
## moved, in their order, to just right of the column holding `focus`, as niri
## opens a window right of the focused column. Unchanged when no column holds
## `focus`.
static func open_beside(columns: Array, focus: String, fresh: Array) -> Array:
	if _column_at(columns, focus) < 0:
		return columns
	var moving := []
	var out := []
	for column in columns:
		if column["cards"].size() == 1 and fresh.has(column["cards"][0]) and column["cards"][0] != focus:
			moving.append(column)
		else:
			out.append(column)
	if moving.is_empty():
		return columns
	var at := _column_at(out, focus) + 1
	for column in moving:
		out.insert(at, column)
		at += 1
	return out


## `columns` as a saved strip: each card as its terminal's key, and the width
## only when it has one.
static func strip_keys(columns: Array, terminals: Dictionary) -> Array:
	return columns.map(func(column):
		var saved := { "cards": column["cards"].map(func(address): return Terminals.key_of(terminals[address])) }
		if column["width"] != "":
			saved["width"] = column["width"]
		return saved)


static func _column_at(columns: Array, address: String) -> int:
	for i in columns.size():
		if columns[i]["cards"].has(address):
			return i
	return -1
