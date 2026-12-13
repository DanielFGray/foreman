## Where the HUD's panels stand, and the rules that change it. Pure: no nodes.
##
## A panel is named by its key, `<plugin id>/<view name>`. A layout is
## `{ edges: { left?: Edge, right?: Edge } }` where an Edge is `{ size?, groups:
## [{ panels: [key] }] }`: `size` is the edge's thickness as a share of the
## window's width, absent for the default, and the groups are in stack order. A
## panel the layout does not list stands at its default edge after the listed
## ones (`placements`).
##
## The layout is foreman's (`FloorLayout`, `canvas.panels`), and each change is
## an edit to one panel or one edge, applied here at once and by foreman to the
## saved layout (`packages/foreman/src/panel-layout.ts`). The two apply rules
## and the canonical decode are kept equal by one fixture,
## `tests/fixtures/panel-layout.json`, that both suites read.
## See `packages/foreman/docs/design/panels.md`.
extends RefCounted

const EDGES := ["left", "right"]


static func empty() -> Dictionary:
	return { "edges": {} }


## The layout `written` made canonical: a key listed once, at its first place in
## the order of the edges; empty groups dropped; an edge that holds nothing
## dropped. Anything that is not a layout reads as the empty one.
static func read(written: Variant) -> Dictionary:
	var edges := {}
	if typeof(written) != TYPE_DICTIONARY or typeof(written.get("edges")) != TYPE_DICTIONARY:
		return empty()
	var seen := {}
	for edge in EDGES:
		var held = written["edges"].get(edge)
		if typeof(held) != TYPE_DICTIONARY:
			continue
		var groups := []
		for group in held.get("groups", []):
			var panels := []
			for key in group.get("panels", []):
				if not seen.has(key):
					seen[key] = true
					panels.append(key)
			if not panels.is_empty():
				groups.append({ "panels": panels })
		var kept := { "groups": groups }
		if held.has("size"):
			kept["size"] = held["size"]
		if not groups.is_empty() or kept.has("size"):
			edges[edge] = kept
	return { "edges": edges }


## The layout after `edit`, a contract `PanelEdit`. `layout` is not changed.
static func apply(layout: Dictionary, edit: Dictionary) -> Dictionary:
	var next := layout.duplicate(true)
	match edit["_tag"]:
		"Move":
			for edge in next["edges"]:
				for group in next["edges"][edge]["groups"]:
					group["panels"].erase(edit["key"])
			var edge: String = edit["to"]["edge"]
			var held: Dictionary = next["edges"].get(edge, { "groups": [] })
			held["groups"].append({ "panels": [edit["key"]] })
			next["edges"][edge] = held
		"EdgeSize":
			var held: Dictionary = next["edges"].get(edit["edge"], { "groups": [] })
			if edit["size"] == null:
				held.erase("size")
			else:
				held["size"] = edit["size"]
			next["edges"][edit["edge"]] = held
	return read(next)


## The share of the window's width an edge was sized to, or -1.0 for the default.
static func size_of(layout: Dictionary, edge: String) -> float:
	return float(layout["edges"].get(edge, {}).get("size", -1.0))


## The keys of the panels that stand on each edge, top to bottom: the listed
## groups in order, then the panels the layout does not list, each at its
## default edge, in key order. `defaults` is key -> default edge for every
## panel that is open; a listed key that is not in it (its plugin is not
## loaded) keeps its place in the layout and takes none here.
static func placements(layout: Dictionary, defaults: Dictionary) -> Dictionary:
	var out := {}
	var listed := {}
	for edge in EDGES:
		out[edge] = []
		for group in layout["edges"].get(edge, {}).get("groups", []):
			for key in group["panels"]:
				listed[key] = true
				if defaults.has(key):
					out[edge].append(key)
	var unlisted := defaults.keys().filter(func(key): return not listed.has(key))
	unlisted.sort()
	for key in unlisted:
		out[defaults[key]].append(key)
	return out


## The edits a drop of panel `key` at `pointer` asks for: dock at the end of the
## side whose band holds the pointer, else none. `bands` is edge -> Rect2.
static func target(bands: Dictionary, key: String, pointer: Vector2) -> Array:
	for edge in EDGES:
		if bands.has(edge) and bands[edge].has_point(pointer):
			return [{ "_tag": "Move", "key": key, "to": { "_tag": "Dock", "edge": edge } }]
	return []
