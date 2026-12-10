## Sub-agents under their parent terminal. Pure.
##
## `hc run` records the terminal that started another as its `parent`. A
## terminal whose parent is on the floor stands in a column under that parent,
## in the parent's project, and the project's flow gives the parent the room
## for the whole column. `FloorPlan.arrange` places only the roots; this module
## sizes their slots, and then stands the sub-agents under the places it
## returned, so a parent that is moved carries its column.
##
## A terminal is a root, and not a sub-agent, when it is pinned (herdr-app lists
## a pinned sub-agent on its own too), when it or its parent is on the
## production line, when its parent is absent or settled away, when the
## operator placed it, and when following parents would loop.
extends RefCounted

const Terminals := preload("res://src/terminals.gd")
const FloorPlan := preload("res://src/floor_plan.gd")

const INDENT := 80.0       # how far a sub-agent stands right of its parent
const KID_GAP := 30.0      # between a card and the sub-agent below it


## Splits `terminals` into { roots: {address: record}, kids: {root: [address]},
## root_of: {sub-agent: root} }. A root's sub-agents are all its descendants, in
## the order of a depth-first walk by `Terminals.before`. `on_belt` is the
## production line's cards; `spots` is `FloorPlan`'s places.
static func split(terminals: Dictionary, on_belt := {}, spots := FloorPlan.no_spots()) -> Dictionary:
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


## `FloorPlan.arrange` for terminals with sub-agents: the same answer, with each
## sub-agent's card under its root's and in the root's project, and `root_of`
## naming each sub-agent's root.
static func arrange(terminals: Dictionary, sizes: Dictionary, spots := FloorPlan.no_spots(), aspect := 1.6, belt := {}, headers := {}) -> Dictionary:
	var family := split(terminals, belt.get("cards", {}), spots)
	var placed := FloorPlan.arrange(family["roots"], slot_sizes(sizes, family["kids"]), spots, aspect, belt, headers)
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
