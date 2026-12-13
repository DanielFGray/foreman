## Where the HUD's panels stand, and the rules that change it. Pure: no nodes.
##
## A panel is named by its key, `<plugin id>/<view name>`. A layout is
## `{ edges: { left?: Edge, right?: Edge }, floating?: { key: Rect } }` where an
## Edge is `{ size?, groups: [{ panels: [key] }] }`: `size` is the edge's
## thickness as a share of the window's width, absent for the default, and the
## groups are in stack order. A Rect is `{ x, y, w, h }` as shares of the
## window (x and w of its width, y and h of its height), and `floating` is
## absent while no panel floats; its keys are in layout order, the order a
## restart stacks the floats in. A panel the layout does not list stands at its
## default place after the listed ones (`placements`).
##
## The layout is foreman's (`FloorLayout`, `canvas.panels`), and each change is
## an edit to one panel or one edge, applied here at once and by foreman to the
## saved layout (`packages/foreman/src/panel-layout.ts`). The two apply rules
## and the canonical decode are kept equal by one fixture,
## `tests/fixtures/panel-layout.json`, that both suites read.
## See `packages/foreman/docs/design/panels.md`.
extends RefCounted

const EDGES := ["left", "right"]
## The least a floating panel is, in canvas units.
const FLOAT_MIN := Vector2(160.0, 96.0)
## Where a panel stands the first time it floats by default (a `hud.float` view
## the layout does not list), as shares of the window: centred, most of it.
const DEFAULT_FLOAT := { "x": 0.2, "y": 0.15, "w": 0.6, "h": 0.7 }


## The places the Move to menu offers, in order: `place` is an edge, or "float".
## A slice that adds a place adds its entry here, and `move_to` its edit.
const MOVE_TO := [
	{ "place": "left", "label": "Left" },
	{ "place": "right", "label": "Right" },
	{ "place": "float", "label": "Float" },
]


static func empty() -> Dictionary:
	return { "edges": {} }


## The layout `written` made canonical: a key listed once, at its first place in
## the order of the edges, then floating; empty groups dropped; an edge that
## holds nothing dropped; `floating` dropped while it holds nothing. Anything
## that is not a layout reads as the empty one.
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
	var layout := { "edges": edges }
	var floating := {}
	var written_floating = written.get("floating")
	if typeof(written_floating) == TYPE_DICTIONARY:
		for key in written_floating:
			if not seen.has(key):
				seen[key] = true
				var r: Dictionary = written_floating[key]
				floating[key] = { "x": r["x"], "y": r["y"], "w": r["w"], "h": r["h"] }
	if not floating.is_empty():
		layout["floating"] = floating
	return layout


## The layout after `edit`, a contract `PanelEdit`. `layout` is not changed. A
## panel moved to a rectangle goes last among the floats, so it stands in front
## after a restart.
static func apply(layout: Dictionary, edit: Dictionary) -> Dictionary:
	var next := layout.duplicate(true)
	match edit["_tag"]:
		"Move":
			for edge in next["edges"]:
				for group in next["edges"][edge]["groups"]:
					group["panels"].erase(edit["key"])
			if next.has("floating"):
				next["floating"].erase(edit["key"])
			var to: Dictionary = edit["to"]
			if to["_tag"] == "Float":
				if not next.has("floating"):
					next["floating"] = {}
				next["floating"][edit["key"]] = { "x": to["x"], "y": to["y"], "w": to["w"], "h": to["h"] }
			else:
				var edge: String = to["edge"]
				var held: Dictionary = next["edges"].get(edge, { "groups": [] })
				held["groups"].append({ "panels": [edit["key"]] })
				next["edges"][edge] = held
		"Reset":
			return empty()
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


## The keys of the panels that stand on each edge, top to bottom, and afloat:
## the listed groups in order, then the panels the layout does not list, each at
## its default place, in key order. `defaults` is key -> default place (an edge
## name, or "float") for every panel that is open; a listed key that is not in
## it (its plugin is not loaded) keeps its place in the layout and takes none
## here. The result is `{ left: [key], right: [key], floating: [key] }`, the
## floats in layout order, so the last one stands in front.
static func placements(layout: Dictionary, defaults: Dictionary) -> Dictionary:
	var out := { "floating": [] }
	var listed := {}
	for edge in EDGES:
		out[edge] = []
		for group in layout["edges"].get(edge, {}).get("groups", []):
			for key in group["panels"]:
				listed[key] = true
				if defaults.has(key):
					out[edge].append(key)
	for key in layout.get("floating", {}):
		listed[key] = true
		if defaults.has(key):
			out["floating"].append(key)
	var unlisted := defaults.keys().filter(func(key): return not listed.has(key))
	unlisted.sort()
	for key in unlisted:
		out["floating" if defaults[key] == "float" else defaults[key]].append(key)
	return out


## The rectangle a float stands at, in canvas units, in a window of `window`:
## the saved shares of it, no smaller than FLOAT_MIN (or the window, if that is
## less) and kept inside the window. Drawn, never written back: the layout is
## one for every window, and this window's clamp is its own.
static func float_rect(shares: Dictionary, window: Vector2) -> Rect2:
	var at := _fit(shares["x"] * window.x, shares["y"] * window.y, shares["w"] * window.x, shares["h"] * window.y, window)
	return Rect2(at["x"], at["y"], at["w"], at["h"])


## `rect`, no smaller than FLOAT_MIN and kept inside `window`.
static func fit(rect: Rect2, window: Vector2) -> Rect2:
	var fitted := _fit(rect.position.x, rect.position.y, rect.size.x, rect.size.y, window)
	return Rect2(fitted["x"], fitted["y"], fitted["w"], fitted["h"])


## `rect` with the side or corner `dir` ("n", "se", ...) dragged by `delta`: the
## opposite side stays put, and the float stays no smaller than FLOAT_MIN and
## inside `window`.
static func resized(rect: Rect2, dir: String, delta: Vector2, window: Vector2) -> Rect2:
	var left := rect.position.x
	var top := rect.position.y
	var right := rect.end.x
	var bottom := rect.end.y
	var least := Vector2(minf(FLOAT_MIN.x, window.x), minf(FLOAT_MIN.y, window.y))
	if dir.contains("w"):
		left = clampf(left + delta.x, 0.0, right - least.x)
	if dir.contains("e"):
		right = clampf(right + delta.x, left + least.x, window.x)
	if dir.contains("n"):
		top = clampf(top + delta.y, 0.0, bottom - least.y)
	if dir.contains("s"):
		bottom = clampf(bottom + delta.y, top + least.y, window.y)
	return Rect2(left, top, right - left, bottom - top)


## A rectangle in canvas units: no smaller than FLOAT_MIN, no larger than the
## window, and inside it. Plain floats, not a Rect2, so the shares a drop saves
## are the numbers the fixture states.
static func _fit(x: float, y: float, w: float, h: float, window: Vector2) -> Dictionary:
	var wide := clampf(w, minf(FLOAT_MIN.x, window.x), window.x)
	var tall := clampf(h, minf(FLOAT_MIN.y, window.y), window.y)
	return { "x": clampf(x, 0.0, window.x - wide), "y": clampf(y, 0.0, window.y - tall), "w": wide, "h": tall }


## The saved form of a float at `rect`, in canvas units: shares of `window`.
static func shares_of(rect: Rect2, window: Vector2) -> Dictionary:
	return { "x": rect.position.x / window.x, "y": rect.position.y / window.y, "w": rect.size.x / window.x, "h": rect.size.y / window.y }


## The edits a drop of panel `key` at `pointer` asks for: dock at the end of the
## side whose band holds the pointer, else float. `bands` is edge -> Rect2.
## `held` is the panel in hand: `size` (what it floats at), `grab` (where in it
## the pointer holds it) and `window`. The float stands where the panel would
## if it moved with the pointer, kept inside the window.
static func target(bands: Dictionary, key: String, pointer: Vector2, held: Dictionary) -> Array:
	for edge in EDGES:
		if bands.has(edge) and bands[edge].has_point(pointer):
			return [{ "_tag": "Move", "key": key, "to": { "_tag": "Dock", "edge": edge } }]
	var window: Vector2 = held["window"]
	var at := _fit(pointer.x - held["grab"].x, pointer.y - held["grab"].y, held["size"].x, held["size"].y, window)
	var to := { "_tag": "Float", "x": at["x"] / window.x, "y": at["y"] / window.y, "w": at["w"] / window.x, "h": at["h"] / window.y }
	return [{ "_tag": "Move", "key": key, "to": to }]


## The edits the Move to menu's `place` asks for on panel `key`: dock at the end
## of that edge, or float at `rect` (where the panel stands now, in canvas
## units, in a window of `window`).
static func move_to(key: String, place: String, rect: Rect2, window: Vector2) -> Array:
	if place != "float":
		return [{ "_tag": "Move", "key": key, "to": { "_tag": "Dock", "edge": place } }]
	var to := shares_of(fit(rect, window), window)
	to["_tag"] = "Float"
	return [{ "_tag": "Move", "key": key, "to": to }]
