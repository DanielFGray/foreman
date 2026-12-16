## Plain tests for the canvas's pure modules. Run: scripts/test
extends SceneTree

const Terminals := preload("res://src/terminals.gd")
const Cell := preload("res://src/cell.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const Bands := preload("res://src/bands.gd")
const Line := preload("res://src/line.gd")
const JsonSchema := preload("res://src/json_schema.gd")
const Contract := preload("res://src/contract.gd")
const PluginView := preload("res://src/plugin_view.gd")
const Colours := preload("res://src/theme.gd")
const Attention := preload("res://src/attention.gd")
const ScreenLink := preload("res://src/screen_link.gd")
const Keymap := preload("res://src/keymap.gd")
const Heights := preload("res://src/heights.gd")
const Tower := preload("res://src/tower.gd")
const Towers := preload("res://src/towers.gd")
const Links := preload("res://src/links.gd")
const FloorScene := preload("res://src/floor_scene.gd")
const Labels := preload("res://src/labels.gd")
const PanelLayout := preload("res://src/panel_layout.gd")

var failures := 0
var count := 0


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	parse_tests()
	fold_tests()
	layout_tests()
	region_tests()
	placement_tests()
	group_tests()
	neighbour_tests()
	lod_tests()
	band_tests()
	line_tests()
	scene_tests()
	tower_tests()
	contract_tests()
	panel_layout_tests()
	plugin_tests()
	plugin_vocabulary_tests()
	plugin_keys_and_shapes_tests()
	selection_tests()
	theme_tests()
	attention_tests()
	family_tests()
	strip_tests()
	peek_tests()
	keymap_tests()
	print("%d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## A project's free terminals stand in a strip of columns: a parent and its
## sub-agents form one column, which is a stack on the flat floor and a deck on
## the tilted one, and the operator's strip orders the columns.
func strip_tests() -> void:
	var all := terms([term("t1", "", 0, null, 30), kid("t2", "t1"), kid("t3", "t1"), term("t4", "", 0, null, 10)])
	all["t2"]["status_ms"] = 50
	all["t3"]["status_ms"] = 40
	for address in ["t1", "t4"]:
		all[address]["cols"] = 80
		all[address]["rows"] = 24
	var sizes := Cell.sizes_of(all, 14)
	var flat := FloorPlan.arrange_family(all, sizes)
	var cards: Dictionary = flat["cards"]
	check("a parent and its two sub-agents form one column", cards_of(flat["columns"]["p"]) == [["t1"], ["t4"]] and flat["root_of"]["t2"] == "t1" and flat["root_of"]["t3"] == "t1", flat["columns"])
	check("flat, the column's windows stack top to bottom", cards["t1"].end.y < cards["t2"].position.y and cards["t2"].end.y < cards["t3"].position.y and cards["t4"].position.x > cards["t2"].end.x, cards)
	check("flat, nothing is a deck", flat["decks"].is_empty())
	var tilted := FloorPlan.arrange_family(all, sizes, FloorPlan.no_spots(), 1.6, {}, {}, [], true)
	check("tilted, the column is one deck of three cards", tilted["decks"].size() == 1 and tilted["decks"][0]["cards"].size() == 3, tilted["decks"])
	var deck: Dictionary = tilted["decks"][0]
	var bottom: Rect2 = tilted["cards"][deck["cards"][0]]
	check("a deck lies at its column's place, each card a step past the one below", bottom.position == cards["t1"].position and tilted["cards"][deck["cards"][2]].position == bottom.position + FloorPlan.DECK_STEP * 2, deck)
	check("tilted, a region keeps its flat size", tilted["projects"][0]["rect"] == flat["projects"][0]["rect"])
	check("a lone card is no deck", tilted["cards"]["t4"] == cards["t4"])
	check("with none needing the operator, the latest active card is on top", deck["cards"] == ["t1", "t3", "t2"], deck["cards"])
	all["t3"]["status"] = { "state": "blocked" }
	var needs := FloorPlan.deck_order(["t1", "t2", "t3"], all)
	check("the card that needs the operator is on top", needs[-1] == "t3", needs)
	var scene := FloorScene.build({ "boxes": tilted["projects"], "factory": {}, "lines": {}, "terminals": all, "places": tilted["cards"], "live": {}, "selected": "", "decks": tilted["decks"] })
	var deck_labels: Array = scene["labels"].filter(func(l): return l["kind"] == "deck")
	var card_labels: Array = scene["labels"].filter(func(l): return l["kind"] == "card").map(func(l): return l["id"])
	check("a deck carries its count", deck_labels.size() == 1 and deck_labels[0]["text"] == "3", deck_labels)
	check("only a deck's top card is named", card_labels.has("card:t2") and not card_labels.has("card:t1") and not card_labels.has("card:t3") and card_labels.has("card:t4"), card_labels)

	var key1 := Terminals.key_of(all["t1"])
	var key4 := Terminals.key_of(all["t4"])
	var saved := FloorPlan.arrange_family(all, sizes, { "projects": {}, "terminals": {}, "strips": { "p": [{ "cards": [key4], "width": "1/2" }, { "cards": ["gone@1"] }, { "cards": [key1] }] } })
	check("a saved strip orders the columns and drops the gone", cards_of(saved["columns"]["p"]) == [["t4"], ["t1"]], saved["columns"])
	check("a saved column keeps its width", saved["columns"]["p"].map(func(c): return c["width"]) == ["1/2", ""], saved["columns"])
	check("so the saved first column stands first", saved["cards"]["t4"].position.x < saved["cards"]["t1"].position.x)
	check("a terminal no column holds stands alone after the saved ones", cards_of(FloorPlan.strip_columns(["t1", "t4"], all, [{ "cards": [key4] }])) == [["t4"], ["t1"]])
	var columns := columns_of([["a"], ["b", "c"], ["d"]])
	check("a column moves left", cards_of(FloorPlan.move_column(columns, "d", -1)) == [["a"], ["d"], ["b", "c"]])
	check("a column at the end stays", FloorPlan.move_column(columns, "a", -1) == columns)
	check("a lone card is consumed into the column on its left", cards_of(FloorPlan.consume_or_expel(columns, "d", -1)) == [["a"], ["b", "c", "d"]])
	check("a card sharing a column is expelled to its right", cards_of(FloorPlan.consume_or_expel(columns, "b", 1)) == [["a"], ["c"], ["b"], ["d"]])
	check("a card sharing a column is expelled to its left", cards_of(FloorPlan.consume_or_expel(columns, "c", -1)) == [["a"], ["c"], ["b"], ["d"]])
	check("a lone card at the end is not consumed", FloorPlan.consume_or_expel(columns, "a", -1) == columns)
	var widths := []
	var cycled := columns
	for i in 4:
		cycled = FloorPlan.cycle_width(cycled, "c")
		widths.append(cycled[1]["width"])
	check("a column's width cycles through a third, a half and two thirds", widths == ["1/3", "1/2", "2/3", "1/3"], widths)
	check("only that column's width changes", cycled[0]["width"] == "" and cycled[2]["width"] == "")
	var full := FloorPlan.maximise(columns, "b")
	check("maximise gives the column the whole width", full[1]["width"] == "1")
	check("maximise again takes it back", FloorPlan.maximise(full, "b")[1]["width"] == "")
	check("with_width sets one column's width", FloorPlan.with_width(full, "b", "")[1]["width"] == "" and FloorPlan.with_width(columns, "zz", "1") == columns)
	check("cycling from the whole width starts at a third", FloorPlan.cycle_width(full, "b")[1]["width"] == "1/3")
	var opened := FloorPlan.open_beside(columns_of([["a"], ["b"], ["c"], ["n1"], ["n2"]]), "a", ["n1", "n2"])
	check("new terminals open right of the focused column, in order", cards_of(opened) == [["a"], ["n1"], ["n2"], ["b"], ["c"]], cards_of(opened))
	check("with no focus in the strip the strip stays", FloorPlan.open_beside(columns, "zz", ["d"]) == columns)
	check("a strip is saved as keys, with a width only where one is set", FloorPlan.strip_keys([{ "cards": ["t4"], "width": "1/2" }, { "cards": ["t1"], "width": "" }], all) == [{ "cards": [key4], "width": "1/2" }, { "cards": [key1] }])
	var px := []
	var grids := FloorPlan.strip_grids({ "p": [{ "cards": ["t1"], "width": "1/2" }, { "cards": ["t4"], "width": "" }] }, { "t1": ["t2", "t3"] }, all, Vector2(1600, 960), func(size: Vector2) -> Vector2i:
		px.append(size)
		return Vector2i(int(size.x), int(size.y)))
	check("a column with a width holds each of its cards", grids.size() == 3 and grids.has(key1) and not grids.has(key4), grids)
	check("at half the window less a gap, its cards sharing the height", px == [Vector2(800 - FloorPlan.GAP, (960 - FloorPlan.GAP * 2) / 3.0)], px)
	var edit := { "projects": {}, "terminals": {}, "strips": { "p": [{ "cards": [key4], "width": "1/2" }, { "cards": [key1] }] } }
	check("a strip edit fits the CanvasPlace schema", JsonSchema.check(edit, Contract.schema_of("CanvasPlace")) == "")
	var spots := FloorPlan.no_spots()
	FloorPlan.apply(spots, edit)
	check("applying a strip edit sets the strip", spots["strips"] == edit["strips"])
	FloorPlan.apply(spots, { "projects": {}, "terminals": {}, "strips": { "p": null } })
	check("a null strip forgets it", spots["strips"].is_empty())
	var layout := { "order": [], "canvas": { "projects": {}, "terminals": {}, "strips": { "p": [{ "cards": [key1], "width": "1" }] } } }
	check("a FloorLayout with a strip fits the schema", JsonSchema.check(layout, Contract.schema_of("FloorLayout")) == "")
	check("its strip is the canvas's", FloorPlan.spots_of(layout)["strips"] == layout["canvas"]["strips"])
	check("a width the schema does not know does not fit", JsonSchema.check({ "projects": {}, "terminals": {}, "strips": { "p": [{ "cards": [key1], "width": "3/4" }] } }, Contract.schema_of("CanvasPlace")) != "")


## Strip columns with no width, from lists of cards.
func columns_of(lists: Array) -> Array:
	return lists.map(func(cards): return { "cards": cards, "width": "" })


## The cards of each strip column.
func cards_of(columns: Array) -> Array:
	return columns.map(func(column): return column["cards"])


## Every script compiles, including the ones only the running canvas loads.
func parse_tests() -> void:
	for file in DirAccess.get_files_at("res://src"):
		if file.ends_with(".gd"):
			var script: GDScript = load("res://src/" + file)
			check("parses " + file, script != null and script.can_instantiate())


func line(type: String, address: String, data: Dictionary) -> String:
	return JSON.stringify({ "jsonrpc": "2.0", "method": "event", "params": { "type": type, "terminal": address, "data": data, "seq": 1 } })


func fold_tests() -> void:
	var snap := JSON.stringify({ "seq": 1, "terminals": [
		{ "address": "t1", "cols": 150, "rows": 56, "cwd": "/w/budget", "labels": { "where": "budget / 1" } },
		{ "address": "t2", "cols": 80, "rows": 24, "cwd": "/w/other/" },
	] })
	var t := Terminals.fold({}, snap)
	check("snapshot keys", t.keys().size() == 2 and t.has("t1") and t.has("t2"), t)
	check("project from where", Terminals.project_of(t["t1"]) == "budget")
	check("project from cwd", Terminals.project_of(t["t2"]) == "other")
	check("grid", Terminals.grid_of(t["t1"]) == Vector2i(150, 56))

	var t2 := Terminals.fold(t, line("created", "t3", { "address": "t3", "cols": 100, "rows": 30 }))
	check("created adds", t2.has("t3") and not t.has("t3"))
	var t3 := Terminals.fold(t2, line("foreground", "t3", { "name": "htop", "pid": 4 }))
	check("foreground nests", Terminals.program_of(t3["t3"]) == "htop", t3["t3"])
	var t4 := Terminals.fold(t3, line("status", "t3", { "status": { "state": "working" } }))
	check("status record", Terminals.status_of(t4["t3"]) == "working", t4["t3"])
	var resized := Terminals.fold(t4, line("size", "t3", { "cols": 120, "rows": 40 }))
	check("size event changes the grid", Terminals.grid_of(resized["t3"]) == Vector2i(120, 40))
	var t5 := Terminals.fold(t4, line("finished", "t3", { "exit_code": 0 }))
	check("finished drops", not t5.has("t3"))
	check("unknown terminal ignored", Terminals.fold(t, line("status", "t9", {})) == t)
	check("garbage ignored", Terminals.fold(t, "not json") == t)
	check("heartbeat ignored", Terminals.fold(t, JSON.stringify({ "method": "heartbeat" })) == t)
	check("status string", Terminals.status_of({ "status": "idle" }) == "idle")
	var shell := { "argv": ["/usr/bin/zsh"], "foreground": { "name": "zsh" } }
	check("an idle shell closes at once", not Terminals.needs_confirm(shell))
	check("a running command asks", Terminals.needs_confirm({ "argv": ["/usr/bin/zsh"], "foreground": { "name": "htop" } }))
	check("an agent asks", Terminals.needs_confirm({ "argv": ["claude"], "foreground": { "name": "claude" }, "status": "idle" }))


func layout_tests() -> void:
	check("term size", Cell.term_size(Vector2i(110, 29), 14) == Vector2(1000, 590))
	check("a larger font makes a larger world cell", Cell.term_size(Vector2i(110, 29), 20) == Vector2(110 * 12 + 10, 29 * 27 + 10))
	var terms := {}
	for i in 5:
		terms["a%d" % i] = { "address": "a%d" % i, "created_ms": 5, "cols": 80, "rows": 24, "cwd": "/w/alpha" }
	terms["b0"] = { "address": "b0", "created_ms": 5, "cols": 80, "rows": 24, "cwd": "/w/beta" }
	var placed := FloorPlan.arrange(terms, Cell.sizes_of(terms, 14))
	var cards: Dictionary = placed["cards"]
	check("every card placed", cards.size() == 6)
	check("two projects in name order", placed["projects"].map(func(b): return b["name"]) == ["alpha", "beta"])
	var rects := cards.values()
	var overlap := false
	for i in rects.size():
		for j in range(i + 1, rects.size()):
			if rects[i].intersects(rects[j]):
				overlap = true
	check("no overlaps", not overlap)
	check("the fifth card stands in the strip's fifth column", cards["a4"].position.y == cards["a0"].position.y and cards["a4"].position.x > cards["a3"].position.x)
	check("a project box holds its cards", placed["projects"][0]["rect"].encloses(cards["a3"]))
	var held := FloorPlan.arrange(terms, Cell.sizes_of(terms, 14, { Terminals.key_of(terms["a0"]): Vector2i(40, 10) }))
	check("a hold sizes only its own card", held["cards"]["a1"].size == Cell.card_size(Vector2i(80, 24), 14), held["cards"]["a1"])
	var stale := Cell.sizes_of(terms, 14, { "a0@1": Vector2i(40, 10) })
	check("a hold on an earlier terminal at the address is ignored", stale["a0"] == Cell.card_size(Terminals.grid_of(terms["a0"]), 14), stale["a0"])
	check("a held grid sizes its card", held["cards"]["a0"].size == Cell.card_size(Vector2i(40, 10), 14), held["cards"]["a0"])
	check("a larger font sizes every card larger", Cell.sizes_of(terms, 20)["a1"].x > Cell.sizes_of(terms, 14)["a1"].x and Cell.sizes_of(terms, 20)["a1"].y > Cell.sizes_of(terms, 14)["a1"].y)
	check("grid_for inverts term_size", Cell.grid_for(Cell.term_size(Vector2i(132, 41), 14), 14) == Vector2i(132, 41))
	check("grid_for inverts term_size at another font", Cell.grid_for(Cell.term_size(Vector2i(132, 41), 20), 20) == Vector2i(132, 41))
	check("grid_for rounds down", Cell.grid_for(Cell.term_size(Vector2i(132, 41), 14) + Vector2(8, 19), 14) == Vector2i(132, 41))
	check("grid_for has a floor", Cell.grid_for(Vector2(5, 5), 14) == Cell.MIN_GRID)
	check("grid_for has a ceiling", Cell.grid_for(Vector2(1e6, 1e6), 14) == Cell.MAX_GRID)
	box_tests(terms)


## A dragged card lands on the grid.
func placement_tests() -> void:
	check("a place snaps to the grid", FloorPlan.snap(Vector2(37, 63)) == Vector2(40, 80))
	check("a place on the grid stays", FloorPlan.snap(Vector2(40, 80)) == Vector2(40, 80))
	check("a place snaps to the nearest line", FloorPlan.snap(Vector2(37, 99)) == Vector2(40, 80))

func group_tests() -> void:
	var terms := {}
	var add := func(address: String, title: String, labels := {}):
		var all := { "where": "alpha / " + title }
		all.merge(labels)
		terms[address] = { "address": address, "created_ms": 1, "cols": 80, "rows": 24, "cwd": "/w/alpha", "labels": all }
	add.call("r2", "a review", { "fm.task": "ts-2", "fm.role": "review" })
	add.call("sh", "z shell")
	add.call("w2", "b author", { "fm.task": "ts-2", "fm.role": "author" })
	add.call("w1", "c author", { "fm.task": "ts-1" })
	add.call("solo", "m", { "fm.task": "ts-9" })
	add.call("r1", "a review", { "fm.task": "ts-1", "fm.role": "review" })
	var order := FloorPlan.flow_order(terms.keys(), terms)
	check("without dots, task labels leave strip order by title", order.slice(2) == ["w2", "w1", "solo", "sh"], order)
	var sizes := Cell.sizes_of(terms, 14)
	# A card the operator dragged keeps its place.
	var spots := FloorPlan.no_spots()
	spots["terminals"][Terminals.key_of(terms["r1"])] = Vector2(-900, -700)
	var dragged := FloorPlan.arrange(terms, sizes, spots)
	check("a dragged agent stands at its place", dragged["cards"]["r1"].position == dragged["projects"][0]["origin"] + Vector2(-900, -700))
	# A pinned terminal leads even a task's agents; a sub-agent of a task's
	# author stands in its parent's column.
	add.call("pin", "z pinned", { Terminals.PIN_LABEL: "1" })
	add.call("kid", "a helper", { "fm.task": "ts-1", "fm.role": "author" })
	terms["kid"]["parent"] = "w1"
	check("a pinned terminal leads the row", FloorPlan.flow_order(terms.keys(), terms)[0] == "pin")
	var family := FloorPlan.arrange_family(terms, Cell.sizes_of(terms, 14))
	check("a sub-agent stands under its parent", family["cards"]["kid"].position.y > family["cards"]["w1"].end.y)


## The key to the neighbouring card: its own project first, then any.
func neighbour_tests() -> void:
	var at := func(x: float, y: float): return Rect2(x, y, 100, 100)
	var places := { "a": at.call(0, 0), "b": at.call(200, 0), "c": at.call(0, 200), "far": at.call(1000, 0), "d": at.call(220, 400) }
	var project := { "a": "p", "b": "p", "c": "p", "far": "q", "d": "p" }
	check("right goes to the nearest card to the right", FloorPlan.neighbour(places, project, "a", Vector2.RIGHT) == "b")
	check("down goes to the card below", FloorPlan.neighbour(places, project, "a", Vector2.DOWN) == "c")
	check("a card in line beats a nearer one off to the side", FloorPlan.neighbour({ "a": at.call(0, 0), "near": at.call(150, 300), "inline": at.call(600, 0) }, { "a": "p", "near": "p", "inline": "p" }, "a", Vector2.RIGHT) == "inline")
	check("left of a lone project's card goes to another project's card", FloorPlan.neighbour(places, project, "far", Vector2.LEFT) == "b")
	check("its own project is searched first", FloorPlan.neighbour({ "a": at.call(0, 0), "b": at.call(300, 0), "q": at.call(150, 0) }, { "a": "p", "b": "p", "q": "q" }, "a", Vector2.RIGHT) == "b")
	check("no card that way is no choice", FloorPlan.neighbour(places, project, "a", Vector2.UP) == "")
	check("an unknown card is no choice", FloorPlan.neighbour(places, project, "x", Vector2.UP) == "")
	check("nearest to a point", FloorPlan.nearest(places, Vector2(190, 10)) == "b")
	check("no cards, no nearest", FloorPlan.nearest({}, Vector2.ZERO) == "")


## The project box wraps its cards wherever they stand, a project with a spot
## leaves the flow, and a spot is a place in foreman's FloorLayout.
func box_tests(terms: Dictionary) -> void:
	var sizes := Cell.sizes_of(terms, 14)
	var flowed := FloorPlan.arrange(terms, sizes)
	var alpha_box: Rect2 = flowed["projects"][0]["rect"]
	var beta_box: Rect2 = flowed["projects"][1]["rect"]
	check("project boxes do not overlap", not alpha_box.intersects(beta_box))
	check("a box starts with its header above the first row", flowed["cards"]["a0"].position.y == alpha_box.position.y + FloorPlan.PROJECT_HEADER)

	var a0_key := Terminals.key_of(terms["a0"])
	var out := FloorPlan.no_spots()
	out["terminals"][a0_key] = Vector2(-900, -700)
	var dragged := FloorPlan.arrange(terms, sizes, { "projects": { "alpha": flowed["projects"][0]["origin"] }, "terminals": out["terminals"] })
	var box: Rect2 = dragged["projects"][0]["rect"]
	var every := true
	for a in ["a0", "a1", "a2", "a3", "a4"]:
		every = every and box.encloses(dragged["cards"][a])
	check("a card dragged out of its project is still in the box", every, box)
	check("the dragged card stands at its offset from the origin", dragged["cards"]["a0"].position == flowed["projects"][0]["origin"] + Vector2(-900, -700), dragged["cards"]["a0"])
	check("the header is above the topmost card", is_equal_approx(box.position.y, dragged["cards"]["a0"].position.y - FloorPlan.PROJECT_HEADER), box)
	check("the strip closes up behind a float", dragged["cards"]["a1"] == flowed["cards"]["a0"], dragged["cards"]["a1"])

	var moved := FloorPlan.arrange(terms, sizes, { "projects": { "alpha": Vector2(7000, 5000) }, "terminals": {} })
	check("a project with a spot has its origin there", moved["projects"][0]["origin"] == Vector2(7000, 5000), moved["projects"][0])
	check("its cards go with it", moved["cards"]["a2"].position == Vector2(7000, 5000) + (flowed["cards"]["a2"].position - flowed["projects"][0]["origin"]))
	check("a project that left the flow is not waited for", moved["projects"][1]["rect"].position == Vector2.ZERO, moved["projects"][1]["rect"])

	var edit := FloorPlan.forget_payload({ "projects": { "alpha": Vector2.ONE, "beta": Vector2.ONE }, "terminals": { a0_key: Vector2.ONE, "b0@5": Vector2.ONE } }, "alpha", [a0_key])
	check("forgetting a project forgets it and its cards, not the others", edit == { "projects": { "alpha": null }, "terminals": { a0_key: null } }, edit)
	var all := FloorPlan.forget_payload({ "projects": { "alpha": Vector2.ONE }, "terminals": { a0_key: Vector2.ONE, "b0@5": Vector2.ONE } })
	check("forgetting all names every spot", all["projects"].keys() == ["alpha"] and all["terminals"].size() == 2, all)
	var kept := { "projects": { "alpha": Vector2(3.4, 5.6) }, "terminals": { a0_key: Vector2(-2.5, 8.0) } }
	var payload := FloorPlan.place_payload(kept, ["alpha"], [a0_key])
	check("a place goes out in whole numbers", payload == { "projects": { "alpha": { "x": 3, "y": 6 } }, "terminals": { a0_key: { "x": -3, "y": 8 } } }, payload)
	check("a place payload fits the CanvasPlace schema", JsonSchema.check(payload, Contract.schema_of("CanvasPlace")) == "")
	check("so does a forget", JsonSchema.check(edit, Contract.schema_of("CanvasPlace")) == "")
	FloorPlan.apply(kept, edit)
	check("applying a forget erases the places", kept["projects"].is_empty() and kept["terminals"].is_empty(), kept)
	var layout := { "order": [], "canvas": { "projects": { "alpha": { "x": 4, "y": 6 } }, "terminals": { a0_key: { "x": -1, "y": 2 } } } }
	check("a FloorLayout value fits the schema", JsonSchema.check(layout, Contract.schema_of("FloorLayout")) == "")
	check("its places are the canvas's spots", FloorPlan.spots_of(layout) == { "projects": { "alpha": Vector2(4, 6) }, "terminals": { a0_key: Vector2(-1, 2) }, "strips": {} })
	check("a value with no canvas has no spots", FloorPlan.spots_of({ "order": [] }) == FloorPlan.no_spots())


## Regions never intersect: a pinned region is an obstacle the flow steps past,
## and a drag offers only free positions.
func region_tests() -> void:
	# The saved floor pins two projects where the flow would start; three more
	# arrive unpinned. Flowing from the origin without testing the pinned
	# regions put four pairs on top of each other.
	var terms := {}
	for name in ["advent", "build", "dotfiles", "stompbox", "tavern"]:
		for i in 3:
			var address := "%s%d" % [name, i]
			terms[address] = { "address": address, "created_ms": 5, "cols": 80, "rows": 24, "cwd": "/w/" + name }
	var sizes := Cell.sizes_of(terms, 14)
	var spots := { "projects": { "advent": Vector2(3000, 0), "build": Vector2(-200, -100) }, "terminals": {} }
	var placed := FloorPlan.arrange(terms, sizes, spots)
	check("a project spot stands where it was put", placed["projects"][0]["origin"] == Vector2(3000, 0), placed["projects"][0])
	check("the fixture has no intersecting regions", _intersecting(placed["projects"]) == 0, _intersecting(placed["projects"]))
	var flow_start := Rect2(Vector2.ZERO, Vector2(10, 10))
	check("a pinned region lies where the flow starts", placed["projects"][1]["rect"].intersects(flow_start), placed["projects"][1]["rect"])

	var rng := RandomNumberGenerator.new()
	rng.seed = 7
	var worst := 0
	for round in 300:
		var many := {}
		var count_of := rng.randi_range(2, 9)
		for p in count_of:
			for i in rng.randi_range(1, 6):
				var address := "p%d_%d" % [p, i]
				many[address] = { "address": address, "created_ms": 5, "cols": rng.randi_range(40, 160), "rows": rng.randi_range(10, 50), "cwd": "/w/p%d" % p }
		var many_sizes := Cell.sizes_of(many, 14)
		# Pinned anywhere, on top of each other too, and cards dragged out of
		# their regions; the rest flow.
		var random_spots := { "projects": {}, "terminals": {} }
		for p in count_of:
			if rng.randf() < 0.5:
				continue
			random_spots["projects"]["p%d" % p] = Vector2(rng.randi_range(-2, 8), rng.randi_range(-2, 6)) * 500.0
		for address in many:
			if rng.randf() < 0.2:
				random_spots["terminals"][Terminals.key_of(many[address])] = Vector2(rng.randf_range(-3000, 3000), rng.randf_range(-3000, 3000))
		var arranged := FloorPlan.arrange(many, many_sizes, random_spots)
		worst = maxi(worst, _intersecting(arranged["projects"]))
	check("random pinned and flowed sets give no intersecting regions", worst == 0, worst)

	pinned_neighbour_tests()

	# A drag offers only free positions, and previews the nearest.
	var walls: Array[Rect2] = [Rect2(0, 0, 1000, 800), Rect2(1300, 0, 1000, 800)]
	var size := Vector2(600, 400)
	var offered := FloorPlan.free_spots(size, Vector2(500, 300), walls)
	var all_free := not offered.is_empty()
	for at in offered:
		for wall in walls:
			all_free = all_free and not Rect2(at, size).intersects(wall)
	check("every offered position clears every region", all_free)
	var drop := FloorPlan.nearest_free(size, Vector2(500, 300), walls)
	check("a drop on a region lands at the nearest free position", not Rect2(drop, size).intersects(walls[0]) and offered.all(func(at): return at.distance_squared_to(Vector2(500, 300)) >= drop.distance_squared_to(Vector2(500, 300)) - 0.001), drop)
	check("a drop on free floor stays", FloorPlan.nearest_free(size, Vector2(5000, 5000), walls) == Vector2(5000, 5000))


## Two regions pinned side by side, and what the operator or the fleet does
## next: a card of one dragged onto the other, the one growing into the other,
## both pinned on one spot. The region first in name order keeps its spot and
## the other stands at the free place nearest its own.
func pinned_neighbour_tests() -> void:
	var terms := {}
	for name in ["alpha", "beta"]:
		for i in 2:
			var address := "%s%d" % [name, i]
			terms[address] = { "address": address, "created_ms": 5, "cols": 80, "rows": 24, "cwd": "/w/" + name }
	var sizes := Cell.sizes_of(terms, 14)
	var alone := FloorPlan.arrange(terms, sizes)
	var alpha_w: float = alone["projects"][0]["rect"].size.x
	var beta_at := Vector2(alpha_w + FloorPlan.PROJECT_GAP + 40.0, 0)
	var side_by_side := { "projects": { "alpha": Vector2.ZERO, "beta": beta_at }, "terminals": {} }
	var apart := FloorPlan.arrange(terms, sizes, side_by_side)
	check("pinned side by side, both stand at their spots", apart["projects"][0]["origin"] == Vector2.ZERO and apart["projects"][1]["origin"] == beta_at, apart["projects"])

	var dragged := side_by_side.duplicate(true)
	dragged["terminals"][Terminals.key_of(terms["alpha0"])] = beta_at + Vector2(100, 200)
	var onto := FloorPlan.arrange(terms, sizes, dragged)
	check("a card dragged onto a pinned neighbour leaves no intersecting regions", _intersecting(onto["projects"]) == 0, onto["projects"])
	check("the region first in name order keeps its spot", onto["projects"][0]["origin"] == Vector2.ZERO, onto["projects"][0])

	var grown := terms.duplicate(true)
	for i in range(2, 6):
		grown["alpha%d" % i] = { "address": "alpha%d" % i, "created_ms": 5, "cols": 80, "rows": 24, "cwd": "/w/alpha" }
	var grew := FloorPlan.arrange(grown, Cell.sizes_of(grown, 14), side_by_side)
	check("a pinned region that grows into its neighbour leaves no intersecting regions", _intersecting(grew["projects"]) == 0, grew["projects"])
	check("the neighbour leaves its spot for a free place", grew["projects"][1]["origin"] != beta_at, grew["projects"][1])

	var one_spot := FloorPlan.arrange(terms, sizes, { "projects": { "alpha": Vector2(400, 400), "beta": Vector2(400, 400) }, "terminals": {} })
	check("two regions pinned on one spot do not intersect", _intersecting(one_spot["projects"]) == 0, one_spot["projects"])


## How many pairs of regions in `projects` (arrange's list) intersect.
func _intersecting(projects: Array) -> int:
	var n := 0
	for i in projects.size():
		for j in range(i + 1, projects.size()):
			if projects[i]["rect"].intersects(projects[j]["rect"]):
				n += 1
	return n


func lod_tests() -> void:
	var cell := 20.0
	var cards := {}
	for i in 20:
		cards["c%d" % i] = Rect2(Vector2(i * 1000, 0), Vector2(900, 600))
	var view := Rect2(Vector2(0, 0), Vector2(20000, 1000))
	check("unreadable at far zoom", Bands.live_set(cards, view, 0.1, {}, cell).is_empty())
	var tall := { "t": Rect2(0, 0, 1800, 2400) }
	check("a tall card is no more readable", Bands.live_set(tall, Rect2(0, 0, 5000, 5000), 0.1, {}, cell).is_empty())
	var live := Bands.live_set(cards, view, 0.5, {}, cell)
	check("capped", live.size() == Bands.MAX_LIVE, live.size())
	check("nearest centre first", live[0] in ["c9", "c10"], live)
	var one := { "x": Rect2(0, 0, 900, 600) }
	var small := 14.0   # a cell of 3.5 to 5 px at zoom 0.3: between keep and start
	check("between keep and start stays dark", Bands.live_set(one, Rect2(0, 0, 1000, 1000), 0.3, {}, small).is_empty())
	check("live card kept above keep size", Bands.live_set(one, Rect2(0, 0, 1000, 1000), 0.3, { "x": true }, small) == ["x"])
	check("no card runs while the floor is tilted", Bands.live_set(one, Rect2(0, 0, 1000, 1000), 0.2, { "x": true }, 40.0).is_empty())
	check("off screen dark", Bands.live_set({ "x": Rect2(5000, 0, 900, 600) }, Rect2(0, 0, 1000, 1000), 1.0, {}, cell).is_empty())
	render_font_tests()


func band_tests() -> void:
	check("far out is the overview band", Bands.band_of(0.08) == Bands.OVERVIEW)
	check("the floor band lies between", Bands.band_of(0.18) == Bands.FLOOR)
	check("live starts where terminals do", Bands.band_of(Bands.LIVE_ZOOM) == Bands.LIVE and Bands.band_of(0.5) == Bands.LIVE)
	check("a live zoom at a font's snap zoom is 1:1", Bands.band_of(1.0, true) == Bands.EXACT)
	check("the overview and floor bands are fully tilted where they stand", Bands.tilt(0.08) == 1.0 and Bands.tilt(0.18) == 1.0)
	check("the floor is flat from the live band up", Bands.tilt(Bands.LIVE_ZOOM) == 0.0 and Bands.tilt(2.0) == 0.0)
	check("the tilt eases between", Bands.tilt(0.225) > 0.0 and Bands.tilt(0.225) < 1.0)
	var live_cell := Cell.cell_px(Cell.FONT_SIZE).y * Bands.LIVE_ZOOM
	check("terminals go live where the floor is flat", live_cell >= Bands.START_CELL_PX and Bands.tilt(Bands.LIVE_ZOOM) == 0.0, live_cell)
	check("no tilt is the identity", Bands.floor_transform(0.0) == Transform2D.IDENTITY)
	var iso := Bands.floor_transform(1.0)
	# The floor's unit square seen from above is a 2:1 diamond: x spans twice y.
	var east := iso * Vector2(100, 0)
	var south := iso * Vector2(0, 100)
	check("full tilt turns the floor's axes into the diamond's edges", is_equal_approx(east.x, 70.7107) and is_equal_approx(east.y, 35.3553) and is_equal_approx(south.x, -70.7107) and is_equal_approx(south.y, 35.3553), [east, south])
	var p := Vector2(123, -456)
	check("the floor transform inverts", (iso.affine_inverse() * (iso * p)).distance_to(p) < 0.001)


func render_font_tests() -> void:
	var grid := Vector2i(100, 30)
	var world := Cell.cell_px(Cell.FONT_SIZE)
	check("a Terminal's pixels are its cells and padding", Cell.term_px(grid, 14) == Vector2(100 * 9 + 8, 30 * 20 + 8))
	check("a cell of the layout's size renders at the layout font", Bands.render_font(world, grid) == { "font": 14, "scale": 1.0 })
	check("a smaller cell renders at a smaller font", Bands.render_font(world * 0.7, grid) == { "font": 10, "scale": 1.0 }, Bands.render_font(world * 0.7, grid))
	check("a larger cell renders at a larger font", Bands.render_font(world * 1.3, grid) == { "font": 19, "scale": 1.0 }, Bands.render_font(world * 1.3, grid))
	var worst := 0.0
	for i in 200:
		var target: Vector2 = world * (0.45 + i * 0.012)
		var pick := Bands.render_font(target, grid)
		var cell := Cell.cell_px(pick["font"])
		check("a font fits its cell height at %s" % target, cell.y <= target.y and pick["scale"] == 1.0, pick)
		var next := Cell.fonts().find(pick["font"]) + 1
		if next < Cell.fonts().size():
			check("no taller font fits at %s" % target, Cell.cell_px(Cell.fonts()[next]).y > target.y, pick)
		worst = maxf(worst, 1.0 - cell.y / target.y)
	check("a cell is filled to within a font step", worst < 0.2, worst)
	var below := Bands.render_font(Vector2(2, 4), grid)
	check("below the smallest font its render shrinks", below["font"] == Cell.fonts()[0] and below["scale"] < 1.0, below)
	var above := Bands.render_font(Vector2(100, 200), Vector2i(20, 5))
	check("above the largest font its render grows", above["font"] == Cell.fonts()[-1] and above["scale"] > 1.0, above)
	var big := Bands.render_font(world * 3.0, Cell.MAX_GRID)
	check("a huge grid stays within the texture limit", Cell.term_px(Cell.MAX_GRID, big["font"]).x * big["scale"] <= Bands.MAX_TEXTURE + 0.01, big)
	snap_tests(grid)
	check("a window's fit at the font size", Cell.fit_grid(Vector2(1608, 1008), 14, 100.0) == Vector2i(177, 45), Cell.fit_grid(Vector2(1608, 1008), 14, 100.0))
	check("a tiny window still gets the least grid", Cell.fit_grid(Vector2(50, 50), 14, 10.0) == Cell.MIN_GRID)
	check("a corner drag is capped", Cell.grid_for(Vector2(1e6, 1e6), 14, Vector2i(100, 40)) == Vector2i(100, 40))
	check("a cap does not go below the least grid", Cell.grid_for(Vector2(1e6, 1e6), 14, Vector2i(1, 1)) == Cell.MIN_GRID)


func token(key: String, node, terminal = null) -> Dictionary:
	return { "key": key, "node": node, "state": "waiting", "terminal": terminal }


## A task's agents stand as a deck on its dot, and open beside it.
func dot_tests(drawing: Dictionary) -> void:
	var with_task := func(record: Dictionary, task: String) -> Dictionary:
		record["labels"]["fm.task"] = task
		return record
	var all := terms([
		with_task.call(term("au", "working", 1, null, 50), "a"),
		with_task.call(term("rv", "blocked", 1, null, 10), "a"),
		term("kid", "working", 1, null, 20),
		with_task.call(term("hand", "idle"), "b"),
		with_task.call(term("late", "idle"), "z"),
		term("free", "idle"),
	])
	all["kid"]["parent"] = "au"
	var box := { "tokens": [token("a", "author", "au"), token("b", "queue"), token("z", null, "late")] }
	var agents := Line.dot_agents(Line.drawn_tasks(box, drawing), all)
	agents["a"].sort()
	check("a task's agents are its live agent, the terminals that name it and their sub-agents", agents["a"] == ["au", "kid", "rv"], agents)
	check("a hand terminal stands on its task's dot while the task has one", agents["b"] == ["hand"], agents)
	check("a task with no drawn dot has no agents there, so they stay in the strip", not agents.has("z") and not agents.values().any(func(a): return a.has("free")), agents)
	all["kid"]["labels"]["fm.task"] = "b"
	var split := Line.dot_agents(Line.drawn_tasks(box, drawing), all)
	check("a sub-agent named on another dot stands only there", split["b"].has("kid") and not split["a"].has("kid"))
	# The reviewer needs attention even though the author was more recently active.
	var pair := terms([with_task.call(term("au", "working", 1, null, 50), "a"), with_task.call(term("rv", "blocked", 1, null, 10), "a")])
	var deck := FloorPlan.deck_order(Line.dot_agents(Line.drawn_tasks(box, drawing), pair)["a"], pair)
	var line := { "drawing": drawing, "origin": Vector2.ZERO, "scale": Line.SCALE, "tokens": Line.token_places(box, drawing) }
	var scene := FloorScene.build({ "boxes": [], "factory": {}, "lines": { "p": line }, "terminals": pair, "places": {}, "live": {}, "selected": "", "decks": [], "dots": { "a": deck } })
	var dot: Dictionary = scene["towers"].filter(func(t): return t["id"] == "block:p:author")[0]["tokens"].filter(func(t): return t["key"] == "a")[0]
	check("an author and a reviewer draw one deck of 2 on their dot", dot["deck"].size() == 2, dot)
	check("the one that needs the operator is on top", dot["deck"][-1]["address"] == "rv" and dot["deck"][-1]["state"] == "blocked", dot["deck"])
	var counts: Array = scene["labels"].filter(func(l): return l["id"] == "dot:a")
	check("the deck carries its count", counts.size() == 1 and counts[0]["text"] == "2", counts)
	var tower := Tower.new()
	tower.show_tower(scene["towers"].filter(func(t): return t["id"] == "block:p:author")[0], Transform2D.IDENTITY, 0.0)
	var drawn: Dictionary = tower.drawn_tokens()["a"]
	check("a deck is aimed at by its top card, above the dot", drawn["at"].y < line["tokens"]["a"]["at"].y * Line.SCALE, drawn)
	check("a click on the deck's top card finds its dot", Line.token_at(tower.drawn_tokens(), drawn["at"]) == "a")
	check("the base dot remains clickable under its deck", Line.token_at(tower.drawn_tokens(), drawn["base"]) == "a")
	# Opened, a dot's cards stand in a row beside it; two dots side by side do not overlap.
	var sizes := { "au": Vector2(400, 300), "rv": Vector2(400, 300), "x": Vector2(400, 300) }
	var beside := FloorPlan.beside_dots([{ "at": Vector2(100, 0), "cards": ["rv", "au"] }, { "at": Vector2(110, 0), "cards": ["x"] }], sizes)
	check("an opened dot's cards stand in a row from beside the dot", beside["rv"].position == Vector2(100, 0) and beside["au"].position == Vector2(100 + 400 + FloorPlan.KID_GAP, 0), beside)
	check("a second opened dot's row moves clear of the first", not beside["x"].intersects(beside["rv"]) and not beside["x"].intersects(beside["au"]), beside)


func line_tests() -> void:
	var drawing := { "width": 400, "height": 100, "wires": [], "blocks": [
		{ "id": "queue", "kind": "source", "x": 10, "y": 10, "w": 100, "h": 44 },
		{ "id": "author", "kind": "agent", "x": 150, "y": 10, "w": 60, "h": 60 },
		{ "id": "pair", "kind": "composite", "x": 250, "y": 10, "w": 80, "h": 40, "covers": ["write", "check"] },
	] }
	var tokens := []
	for i in 300:
		tokens.append(token("q%d" % i, "queue"))
	tokens.append(token("c", "check"))
	tokens.append(token("b", null))
	tokens.append(token("x", "gone-block"))
	var places := Line.token_places({ "tokens": tokens }, drawing)
	var inside := true
	for i in 300:
		inside = inside and Rect2(10, 10, 100, 44).has_point(places["q%d" % i]["at"])
	check("300 tokens fit inside their block", inside)
	check("a covered node stands at its composite", Rect2(250, 10, 80, 40).has_point(places["c"]["at"]))
	check("a token at no block, or at a block the drawing lacks, has no place", not places.has("b") and not places.has("x"))

	dot_tests(drawing)

	var one := terms([term("w1", "")])
	var line := { "size": Vector2(3000, 200) }
	var lined := FloorPlan.arrange(one, { "w1": Vector2(300, 200) }, FloorPlan.no_spots(), 1.6, { "p": line })
	var lined_box: Rect2 = lined["projects"][0]["rect"]
	check("a box is as wide as its line, past its cards", lined_box.size.x >= 3000.0, lined_box)
	check("a line stands under the header, its cards under the line", lined["cards"]["w1"].position.y >= lined_box.position.y + FloorPlan.PROJECT_HEADER + 200.0, lined["cards"]["w1"])

	var header := FloorPlan.header_least(Vector2(900, 150))
	var headed := Rect2(Vector2.ZERO, Vector2(header.x, 1000))
	var tower := FloorPlan.tower_rect(headed)
	var view := Rect2(Vector2(FloorPlan.PROJECT_HEADER_X, FloorPlan.PROJECT_HEADER_Y), Vector2(900, 150))
	check("the tower stands inside the header band", tower.end.y <= headed.position.y + header.y and headed.encloses(tower), tower)
	check("the view, the Tidy button and the tower each have their own place", not view.intersects(FloorPlan.tidy_rect(headed)) and not view.intersects(tower) and not FloorPlan.tidy_rect(headed).intersects(tower), [view, FloorPlan.tidy_rect(headed), tower])
	check("a view taller than the tower makes the band taller", FloorPlan.header_least(Vector2(10, 400)).y == 400.0 + FloorPlan.PROJECT_HEADER_Y * 2.0)


## Heights, belts and what stands on the floor: the data the world draws from.
func scene_tests() -> void:
	check("an empty stack has no height", Heights.stack(0) == 0.0)
	check("a stack grows with its tokens", Heights.stack(1) < Heights.stack(10) and Heights.stack(10) < Heights.stack(252))
	check("a stack of one doubling more adds one unit", is_equal_approx(Heights.stack(3) - Heights.stack(1), Heights.STACK_UNIT))
	check("a project with work stands higher than an idle one", Heights.tower({ "state": "working" }, null) > Heights.tower({}, null))
	check("a project that needs you stands highest", Heights.tower({ "state": "blocked" }, null) > Heights.tower({ "state": "working" }, null))
	var running := { "tokens": [{ "state": "running" }] }
	check("a running task is work", Heights.tower({}, running) == Heights.TOWER["working"])
	check("a flat view shows no height", Heights.shown(500.0, 0.0) == 0.0 and Heights.shown(500.0, 1.0) == 500.0)

	var regions := { "a": Rect2(0, 0, 100, 100), "b": Rect2(500, 0, 100, 100), "c": Rect2(0, 500, 100, 100) }
	var links := [{ "from": "a", "to": "b", "count": 4 }, { "from": "a", "to": "c", "count": 1 }, { "from": "c", "to": "gone", "count": 2 }, { "from": "b", "to": "b", "count": 1 }]
	var belts := Links.belts(links, regions)
	check("a link between two regions has one belt", belts.size() == 2, belts.size())
	check("a belt is wider for more waits", belts[0]["width"] > belts[1]["width"])
	check("a belt runs from the producer's region to the waiting one", regions["b"].grow(1).has_point(belts[0]["start"]) and regions["a"].grow(1).has_point(belts[0]["end"]), belts[0])
	check("a belt to a region the floor lacks, or to itself, is not drawn", belts.all(func(b): return b["to"] != "gone" and b["from"] != b["to"]))

	var drawing := { "width": 400, "height": 100, "wires": [], "blocks": [
		{ "id": "queue", "kind": "source", "x": 10, "y": 10, "w": 100, "h": 44 },
		{ "id": "author", "kind": "agent", "x": 150, "y": 10, "w": 60, "h": 60 } ] }
	var tokens := []
	for i in 252:
		tokens.append(token("q%d" % i, "queue"))
	tokens.append(token("w", "author"))
	for one in tokens:
		one["lane"] = "queue" if one["node"] == "queue" else "authoring"
	var box := { "project": "foreman", "tokens": tokens }
	var idle_box := { "project": "idle", "tokens": [] }
	var factory := { "boxes": [box, idle_box], "links": [{ "from": "foreman", "to": "idle", "count": 3 }, { "from": "idle", "to": "busy", "count": 1 }] }
	var boxes := [
		{ "name": "foreman", "rect": regions["a"], "origin": Vector2.ZERO },
		{ "name": "idle", "rect": regions["b"], "origin": regions["b"].position },
		{ "name": "busy", "rect": regions["c"], "origin": regions["c"].position } ]
	var terminals := terms([term("t1", "working", 1, null, 0, "busy")])
	var idle_tokens := [token("i0", "author")]
	var built := FloorScene.build({
		"boxes": boxes, "factory": factory, "lines": {
			"foreman": { "drawing": drawing, "origin": Vector2.ZERO, "scale": Line.SCALE, "tokens": Line.token_places(box, drawing) },
			"idle": { "drawing": drawing, "origin": regions["b"].position, "scale": 0.25, "tokens": Line.token_places({ "tokens": idle_tokens }, drawing) } },
		"terminals": terminals, "places": { "t1": Rect2(0, 500, 50, 50) }, "live": {}, "selected": "" })
	var heights := {}
	for tower in built["towers"]:
		heights[tower["id"]] = tower["height"]
	check("foreman's queue is the tallest stack on the floor", heights["block:foreman:queue"] == heights.values().max(), heights)
	check("a project with a working agent stands higher than an idle one", heights["project:busy"] > heights["project:idle"], heights)
	check("each link has one belt", built["belts"].size() == 2)
	var texts: Array = built["labels"].filter(func(l): return l["kind"] == "stats")
	var ids := {}
	for label in built["labels"]:
		ids[label["id"]] = ids.get(label["id"], 0) + 1
	check("a project's stats row is one label", ids.values().all(func(n): return n == 1) and texts.size() == 1, texts.size())
	var placer := Labels.new()
	var clipped := { "id": "view:foreman", "kind": "view", "rect": Rect2(180, 20, 40, 25), "priority": 100, "covers": ["name:foreman"] }
	var name_label := { "id": "name:foreman", "kind": "project", "text": "foreman", "at": Vector2(110, 60), "dy": 0, "px": 15, "priority": 70 }
	placer.place([clipped, name_label], func(p): return p, Rect2(0, 0, 200, 100))
	check("a world view at the floor's edge gives way to its fully visible project name", not placer.shows("view:foreman") and placer.shows("name:foreman"), placer.drawn)
	placer.free()
	check("a block's tokens stand on its tower", built["towers"].any(func(t): return t["id"] == "block:foreman:queue" and t["tokens"].size() == 252))
	var idle_author: Array = built["towers"].filter(func(t): return t["id"] == "block:idle:author")
	check("every project's line stands on the floor", idle_author.size() == 1 and idle_author[0]["tokens"].size() == 1, idle_author.size())
	check("a line stands at its own scale from its origin", idle_author[0]["rect"] == Rect2(regions["b"].position + Vector2(150, 10) * 0.25, Vector2(60, 60) * 0.25), idle_author[0]["rect"])
	var block_label: Array = built["labels"].filter(func(l): return l["id"] == "block:idle:author")
	check("a block's id shows within its block", block_label.size() == 1 and block_label[0]["within"] == idle_author[0]["rect"])


## Which dot is under the pointer, what a dot's tooltip says, and the one
## selection the canvas shares with the plugin host.
## Every tower is drawn as one mesh: each shape's walls, top, outlines and
## tokens, the towers painted back to front so a nearer one covers the rest.
func tower_tests() -> void:
	var xf := Bands.floor_transform(1.0)
	var stack := func(id: String, at: Vector2, tokens: int) -> Dictionary:
		var dots := []
		for i in tokens:
			dots.append({ "key": "%s-%d" % [id, i], "at": at + Vector2(20 + i * 20, 20), "side": 10.0, "state": "waiting" })
		return { "id": id, "kind": "block", "block_kind": "source", "rect": Rect2(at, Vector2(100, 100)), "height": Heights.stack(tokens), "tokens": dots }
	var shape := Tower.new()
	shape.show_tower(stack.call("near", Vector2(0, 1000), 2), xf, 1.0)
	var vertices := PackedVector2Array()
	var colours := PackedColorArray()
	shape.append_to(vertices, colours)
	# 4 walls, the top, 20 outline segments (each wall's four sides, then the
	# top's) and 2 tokens, two triangles each.
	check("a stack is its walls, top, outlines and tokens as triangles", vertices.size() == (4 + 1 + 20 + 2) * 6 and colours.size() == vertices.size(), vertices.size())
	var flat := Tower.new()
	flat.show_tower({ "id": "p", "kind": "project", "state": "idle", "rect": Rect2(0, 0, 300, 300), "height": Heights.TOWER["idle"], "tokens": [] }, Bands.floor_transform(0.0), 0.0)
	var footprint := PackedVector2Array()
	flat.append_to(footprint, PackedColorArray())
	# The top and its four outline segments, two triangles each.
	check("a project's tower on a flat floor draws its footprint", flat.visible and footprint.size() == (1 + 4) * 6, footprint.size())

	var towers := Towers.new()
	towers.show_towers([stack.call("near", Vector2(0, 1000), 2), stack.call("far", Vector2(0, 0), 1)], xf, 1.0)
	var near: Tower = towers.tower("near")
	var far: Tower = towers.tower("far")
	check("a tower nearer the viewer stands lower on the screen", near.position.y > far.position.y, [near.position, far.position])
	var painted: PackedVector2Array = towers._mesh.surface_get_arrays(0)[Mesh.ARRAY_VERTEX]
	var far_count := (4 + 1 + 20 + 1) * 6
	check("all towers are one mesh", painted.size() == far_count + vertices.size(), painted.size())
	var first := painted[0]
	var last := painted[painted.size() - 1]
	check("the farther tower is painted first and the nearer last", first.distance_to(far.position) < first.distance_to(near.position) and last.distance_to(near.position) < last.distance_to(far.position), [first, last])
	towers.show_towers([stack.call("far", Vector2(0, 0), 1)], xf, 1.0)
	check("a tower that went is no longer drawn", towers.tower("near") == null and towers._mesh.surface_get_arrays(0)[Mesh.ARRAY_VERTEX].size() == far_count)
	towers.free()


func selection_tests() -> void:
	var drawn := {
		"a": { "at": Vector2(100, 100), "side": 40.0 },
		"b": { "at": Vector2(130, 100), "side": 40.0 },
		"far": { "at": Vector2(1000, 1000), "side": 10.0 },
	}
	check("a point inside a dot hits it", Line.token_at(drawn, Vector2(85, 90)) == "a")
	check("a point beside every dot hits none", Line.token_at(drawn, Vector2(400, 400)) == "")
	check("where two dots overlap the nearer centre wins", Line.token_at(drawn, Vector2(118, 100)) == "b" and Line.token_at(drawn, Vector2(112, 100)) == "a")
	check("a dot's edge is hit, and a point past it is not", Line.token_at(drawn, Vector2(1005, 1005)) == "far" and Line.token_at(drawn, Vector2(1006, 1000)) == "")
	check("slack lets a small dot be hit from beside it", Line.token_at(drawn, Vector2(1012, 1000), 8.0) == "far" and Line.token_at(drawn, Vector2(1020, 1000), 8.0) == "")
	check("no dots hit nothing", Line.token_at({}, Vector2.ZERO) == "")

	var started := "2026-12-09T10:00:00.000Z"
	var t0 := Time.get_unix_time_from_datetime_string(started)
	check("time in step reads seconds, minutes, hours and days", [
		Line.elapsed_text(started, t0 + 45),
		Line.elapsed_text(started, t0 + 12 * 60 + 5),
		Line.elapsed_text(started, t0 + 3 * 3600 + 5 * 60),
		Line.elapsed_text(started, t0 + 2 * 86400 + 4 * 3600)] == ["45s", "12m", "3h 5m", "2d 4h"])
	check("a task with no open run is not started", Line.elapsed_text(null, t0) == "not started")
	var tip := Line.tooltip_text({ "label": "Fix the belt", "key": "ts-1", "node": "author", "startedAt": started }, t0 + 125)
	check("the tooltip says title, id, step and time in step", tip == "Fix the belt\nts-1 · step author · 2m", tip)
	check("a token at no block has the step '-'", Line.tooltip_text({ "label": "x", "key": "ts-2", "node": null, "startedAt": null }, t0).ends_with("step - · not started"))
	var box := { "tokens": [token("ts-1", "author")] }
	check("a token is found by its key", Line.token_of(box, "ts-1") != null and Line.token_of(box, "nope") == null)

	# The contract: the selection payload and the Select Command.
	for good in [null, { "_tag": "Card", "address": "t1" }, { "_tag": "Task", "id": "ts-1", "project": "demo" }, { "_tag": "Project", "name": "demo" }]:
		check("a Selection payload the contract allows is accepted", JsonSchema.check({ "selection": good }, Contract.schema_of("PluginSelection")) == "", good)
		check("a Select Command the contract allows decodes", Contract.decode("Views", { "_tag": "Command", "command": { "_tag": "Select", "selection": good } }).has("value"), good)
	for bad in [{ "_tag": "Task", "id": "ts-1" }, { "_tag": "Dot", "id": "x" }, { "_tag": "Card", "address": 3 }]:
		check("a selection the contract refuses is refused", JsonSchema.check({ "selection": bad }, Contract.schema_of("PluginSelection")) != "" and Contract.decode("Views", { "_tag": "Command", "command": { "_tag": "Select", "selection": bad } }).has("error"), bad)

	# A plugin's Select is a signal that carries the selection; null clears.
	var plugins = load("res://src/plugins.gd").new()
	var got := []
	plugins.select.connect(func(s): got.append(s))
	plugins.apply({ "_tag": "Command", "command": { "_tag": "Select", "selection": { "_tag": "Task", "id": "ts-1", "project": "demo" } } })
	plugins.apply({ "_tag": "Command", "command": { "_tag": "Select", "selection": null } })
	check("a Select Command is a signal, and null clears", got == [{ "_tag": "Task", "id": "ts-1", "project": "demo" }, {}], got)
	plugins.free()

	# The canvas's selection is sent when it changes, and again on a new connection.
	var sent := []
	var stub := Node.new()
	stub.set_script(_call_client("Selection"))
	stub.sent = sent
	var selecting = load("res://src/plugins.gd").new()
	selecting.client = stub
	selecting.set_selection({ "_tag": "Card", "address": "t1" })
	selecting.set_selection({ "_tag": "Card", "address": "t1" })
	selecting.set_selection({})
	check("a selection is sent once per change, and none is null", sent == [{ "selection": { "_tag": "Card", "address": "t1" } }, { "selection": null }], sent)
	sent.clear()
	stub.open = false
	selecting.set_selection({ "_tag": "Project", "name": "demo" })
	selecting._on_state("down")
	stub.open = true
	selecting._on_state("live")
	check("a selection the host never got is sent when the connection is live", sent == [{ "selection": { "_tag": "Project", "name": "demo" } }], sent)
	selecting.free()
	stub.free()


## A client that records the payload of each call to `tag` it is asked to send.
func _call_client(tag: String) -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nvar open := true\nvar sent: Array\nfunc send_call(tag, payload) -> bool:\n\tif not open or tag != \"%s\":\n\t\treturn false\n\tsent.append(payload)\n\treturn true\n" % tag
	s.reload()
	return s


func contract_tests() -> void:
	for tag in Contract.STREAMS:
		check("the %s schema uses only keywords the decoder knows" % tag, JsonSchema.unknown_keywords(Contract.schema_of(tag)).is_empty(),
			JsonSchema.unknown_keywords(Contract.schema_of(tag)))
	check("the PluginEvent schema uses only keywords the decoder knows", JsonSchema.unknown_keywords(Contract.schema_of("PluginEvent")).is_empty())
	var schema := { "type": "object", "required": ["n"], "properties": { "n": { "type": "integer" }, "s": { "anyOf": [{ "type": "string", "enum": ["a"] }, { "type": "null" }] } } }
	check("decodes", JsonSchema.check({ "n": 2.0, "s": null }, schema) == "")
	check("refuses a non-integer", JsonSchema.check({ "n": 2.5 }, schema) != "")
	check("refuses a missing key", JsonSchema.check({}, schema) != "")
	check("refuses a literal outside the enum", JsonSchema.check({ "n": 1, "s": "b" }, schema) != "")


## A tree of Controls as text: each Label or Button with its text, each
## container with its children.
func shape(c: Node) -> String:
	if c is OptionButton:
		var options := []
		for i in c.item_count:
			options.append(c.get_item_text(i) + ("*" if c.selected == i else ""))
		return "OptionButton(%s)" % ",".join(options)
	if c is TextEdit:
		return "TextEdit(%s|%s)" % [c.text, c.placeholder_text]
	if c is Label or c is Button:
		return "%s(%s)" % [c.get_class(), c.text]
	if c is LineEdit:
		return "LineEdit(%s|%s)" % [c.text, c.placeholder_text]
	if c is ItemList:
		var labels := []
		for i in c.item_count:
			labels.append(c.get_item_text(i) + ("*" if c.is_selected(i) else ""))
		return "ItemList(%s)" % ",".join(labels)
	# A card's insides depend on whether godotty is built, so a card is one leaf.
	if c.has_method("set_record"):
		return "Card"
	var kids := []
	for child in c.get_children():
		kids.append(shape(child))
	return "%s[%s]" % [c.get_class(), ",".join(kids)]


func find_button(c: Node) -> Button:
	if c is Button:
		return c
	for child in c.get_children():
		var found := find_button(child)
		if found != null:
			return found
	return null


## The theme defines every colour the floor asks for, a full terminal palette,
## and the floor holds no colour of its own.
func theme_tests() -> void:
	for theme in Colours.THEMES:
		var t: Dictionary = Colours.THEMES[theme]
		check("%s: 16 ANSI colours" % theme, t["ansi"].size() == 16 and Colours.ANSI_NAMES.size() == 16, t["ansi"].size())
		for hex in t["ansi"]:
			check("%s: ANSI %s is a colour" % [theme, hex], Color.html_is_valid(hex), hex)
		for field in ["background", "foreground", "cursor", "surface", "raised", "border", "text", "muted"]:
			check("%s: has %s" % [theme, field], t["colours"].has(field))
		for name in Colours.roles(theme):
			check("%s: role %s resolves" % [theme, name], Colours.has(name, theme))
	# Roles the floor names outright, and the families it picks from by a
	# status, a token state or a block kind.
	var wanted := {}
	var families := {}
	var literal := RegEx.create_from_string("Color\\(\\s*[0-9.\"#]|Color\\.[A-Z]|\"#[0-9a-fA-F]{3,8}\"")
	var role_call := RegEx.create_from_string("Colours\\.(role|has)\\(\"([a-z_]+)\"")
	var pick_call := RegEx.create_from_string("Colours\\.pick\\(\"([a-z_]+)\"")
	var sources := []
	for file in DirAccess.get_files_at("res://src"):
		if file.ends_with(".gd") or file.ends_with(".tscn"):
			sources.append(file)
	for file in sources:
		var text := FileAccess.get_file_as_string("res://src/" + file)
		for m in role_call.search_all(text):
			wanted[m.get_string(2)] = file
		for m in pick_call.search_all(text):
			families[m.get_string(1)] = file
		if file != "theme.gd" and not file.ends_with(".gdshader"):
			for m in literal.search_all(text):
				check("%s holds no colour literal" % file, false, text.substr(m.get_start(), 30))
	# A card sets all four terminal colours from the theme, before the terminal starts.
	var card_text := FileAccess.get_file_as_string("res://src/card.gd")
	for property in ["palette = Colours.palette()", "foreground_color = Colours.role(\"foreground\")", "background_color = Colours.role(\"background\")", "cursor_color = Colours.role(\"cursor\")"]:
		check("card.gd sets terminal.%s" % property, card_text.contains("terminal." + property))
	check("the theme's palette is the 16 ANSI colours", Colours.palette().size() == 16 and Colours.palette()[1] == Colours.role("red"))
	check("the floor names some roles", wanted.size() > 10, wanted)
	for name in wanted:
		check("role %s (used by %s) is in the theme" % [name, wanted[name]], Colours.has(name))
	for prefix in families:
		check("%s has a fallback" % prefix, Colours.has(prefix + "other"))
	for status in ["working", "blocked", "idle", "done", "error"]:
		check("status %s has a colour" % status, Colours.has("status_" + status))
	for state in ["blocked", "waiting", "running", "ended", "parked", "gone", "idle", "landed"]:
		check("token state %s has a colour" % state, Colours.has("token_" + state))
	for kind in ["agent", "gate", "source", "land"]:
		check("block kind %s has a colour" % kind, Colours.has("block_" + kind))


## The panel layout's rules, from the fixture foreman's suite reads too
## (`packages/foreman/src/panel-layout.test.ts`): what a written layout decodes
## to, what each edit does, and which edit a drop at a point asks for.
func panel_layout_tests() -> void:
	var fixture: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://tests/fixtures/panel-layout.json"))
	for c in fixture["decode"]:
		var read := PanelLayout.read(c["written"])
		check("decode: " + c["name"], same(read, c["canonical"]), read)
	for c in fixture["apply"]:
		var before: Dictionary = c["layout"].duplicate(true)
		var after := PanelLayout.apply(PanelLayout.read(c["layout"]), c["edit"])
		check("apply: " + c["name"], same(after, c["expect"]), after)
		check("apply leaves its input alone: " + c["name"], same(c["layout"], before))
	for c in fixture["target"]:
		var bands := {}
		for edge in c["bands"]:
			var b: Dictionary = c["bands"][edge]
			bands[edge] = Rect2(b["x"], b["y"], b["w"], b["h"])
		var held := { "size": Vector2(c["size"]["x"], c["size"]["y"]), "grab": Vector2(c["grab"]["x"], c["grab"]["y"]), "window": Vector2(c["window"]["x"], c["window"]["y"]) }
		var edits := PanelLayout.target(bands, c["key"], Vector2(c["pointer"]["x"], c["pointer"]["y"]), held)
		check("target: " + c["name"], same(edits, c["expect"]), edits)
	var order := PanelLayout.placements({ "edges": { "right": { "groups": [{ "panels": ["b/y", "gone/z"] }] } } }, { "a/x": "left", "b/y": "left", "c/w": "right", "d/v": "right" })
	check("placements: a listed panel goes to its edge, the unlisted follow by key, a missing plugin takes no place", same(order, { "left": ["a/x"], "right": ["b/y", "c/w", "d/v"], "floating": [] }), order)
	var afloat := { "x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5 }
	var floats := PanelLayout.placements({ "edges": { "left": { "groups": [{ "panels": ["a/x"] }] } }, "floating": { "c/w": afloat, "b/y": afloat } }, { "a/x": "left", "b/y": "right", "c/w": "left", "d/v": "float", "e/u": "float" })
	check("placements: a listed float floats in layout order whatever its default, then the unlisted float panels by key", same(floats["floating"], ["c/w", "b/y", "d/v", "e/u"]), floats)
	var moved := PanelLayout.apply({ "edges": {}, "floating": { "a/x": afloat, "b/y": afloat } }, { "_tag": "Move", "key": "a/x", "to": { "_tag": "Float", "x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5 } })
	check("a panel moved to a rectangle goes last among the floats", moved["floating"].keys() == ["b/y", "a/x"], moved)
	check("a float is drawn at its shares of the window", PanelLayout.float_rect({ "x": 0.25, "y": 0.5, "w": 0.25, "h": 0.25 }, Vector2(1600, 1000)) == Rect2(400, 500, 400, 250))
	check("a float larger than the window is drawn inside it, at the least size or the window's", PanelLayout.float_rect({ "x": 0.95, "y": 0.95, "w": 0.01, "h": 0.01 }, Vector2(1600, 1000)) == Rect2(1440, 904, 160, 96) and PanelLayout.float_rect({ "x": 0.0, "y": 0.0, "w": 2.0, "h": 2.0 }, Vector2(100, 50)) == Rect2(0, 0, 100, 50))
	check("a float's clamp is not written back: the saved shares stay what the operator set", PanelLayout.shares_of(Rect2(400, 500, 400, 250), Vector2(1600, 1000)) == { "x": 0.25, "y": 0.5, "w": 0.25, "h": 0.25 })
	check("an edge with no size reads the default", PanelLayout.size_of(PanelLayout.empty(), "left") < 0.0)
	check("Move to a side edge docks at the end of it", PanelLayout.move_to("a/x", "right", Rect2(10, 20, 300, 200), Vector2(1600, 1000)) == [{ "_tag": "Move", "key": "a/x", "to": { "_tag": "Dock", "edge": "right" } }])
	check("Move to Float floats at the rectangle the panel has, as shares of the window", PanelLayout.move_to("a/x", "float", Rect2(160, 100, 400, 300), Vector2(1600, 1000)) == [{ "_tag": "Move", "key": "a/x", "to": { "_tag": "Float", "x": 0.1, "y": 0.1, "w": 0.25, "h": 0.3 } }])
	check("Move to Float keeps the rectangle inside the window and no smaller than the least", PanelLayout.move_to("a/x", "float", Rect2(1500, 950, 20, 20), Vector2(1600, 1000)) == [{ "_tag": "Move", "key": "a/x", "to": { "_tag": "Float", "x": 1440.0 / 1600.0, "y": 904.0 / 1000.0, "w": 160.0 / 1600.0, "h": 96.0 / 1000.0 } }])
	check("the menu's places are the ones the layout can apply", PanelLayout.MOVE_TO.all(func(m): return PanelLayout.apply(PanelLayout.empty(), PanelLayout.move_to("a/x", m["place"], Rect2(0, 0, 300, 200), Vector2(1600, 1000))[0]) != PanelLayout.empty()))
	check("an edge size reads back", is_equal_approx(PanelLayout.size_of(PanelLayout.apply(PanelLayout.empty(), { "_tag": "EdgeSize", "edge": "right", "size": 0.25 }), "right"), 0.25))


## Whether two JSON-shaped values are equal, numbers by value.
func same(a, b) -> bool:
	return JSON.stringify(a, "", true) == JSON.stringify(b, "", true)


func plugin_tests() -> void:
	var frames: Array = JSON.parse_string(FileAccess.get_file_as_string("res://tests/fixtures/plugin-frames.json"))
	var decoded := true
	for frame in frames:
		var d := Contract.decode("Views", frame)
		decoded = decoded and d.has("value")
		if d.has("error"):
			check("fixture frame decodes", false, d["error"])
	check("every recorded frame decodes against the contract", decoded)
	check("a frame the contract refuses is refused", Contract.decode("Views", { "_tag": "Opened", "view": "v", "slot": "hud.middle", "key": "card/test", "title": "Card", "closable": false }).has("error"))
	check("a world slot decodes against the contract", not Contract.decode("Views", { "_tag": "Opened", "view": "v", "slot": "world.project:demo", "key": "card/test", "title": "Card", "closable": false }).has("error"))
	check("a world slot with no project is refused", Contract.decode("Views", { "_tag": "Opened", "view": "v", "slot": "world.other:demo", "key": "card/test", "title": "Card", "closable": false }).has("error"))
	check("an event the contract refuses is refused", JsonSchema.check({ "view": "v", "node": 1.5, "event": "click", "payload": {} }, Contract.schema_of("PluginEvent")) != "")

	# The recorded session, frame by frame: the Control tree after each one.
	var view: RefCounted
	var seen := []
	var after_close := true
	for frame in frames:
		match frame["_tag"]:
			"Opened":
				view = PluginView.new(frame["view"], frame["slot"])
				check("the frame names its panel and its title", frame["key"] == "spike/counter" and frame["title"] == "Counter", frame)
				check("opens in its slot", view.slot == "hud.right")
				check("opens as an empty container", shape(view.root) == "PanelContainer[VBoxContainer[]]", shape(view.root))
			"Patch":
				view.apply(frame["ops"])
				seen.append(shape(view.root))
			"Closed":
				view.close()
				after_close = view.root == null
	check("the first patch builds the tree", seen[0] == "PanelContainer[VBoxContainer[VBoxContainer[Label(count 0),Button(+)]]]", seen[0])
	check("the count goes to 1 then 2", seen[1].contains("Label(count 1)") and seen[2].contains("Label(count 2)"), seen)
	check("Remove empties the container", seen[3] == "PanelContainer[VBoxContainer[]]", seen[3])
	check("Closed drops the container", after_close)

	# A click goes out as an Event on the button's node.
	var events := []
	var clicking := PluginView.new("spike/counter#1", "hud.right")
	clicking.event.connect(func(v, n, name, payload): events.append([v, n, name, payload]))
	clicking.apply(frames[1]["ops"])
	var button := find_button(clicking.root)
	button.pressed.emit()
	check("a click is an Event on the button's node", events == [["spike/counter#1", 4, "click", {}]], events)
	# A button wears a quiet frame in the HUD's theme, which every slot
	# carries, so it reads as something to click beside the labels and
	# figures around it; the pointer over it fills it.
	var normal := PluginView.hud_theme().get_stylebox("normal", "Button") as StyleBoxFlat
	var hover := PluginView.hud_theme().get_stylebox("hover", "Button") as StyleBoxFlat
	check("a button has no fill until the pointer is over it", normal != null and normal.bg_color == Colours.role("clear") and hover != null and hover.bg_color == Colours.role("raised"), [normal, hover])
	check("a button is framed by the border", normal != null and normal.get_border_width(SIDE_LEFT) == 1 and normal.get_border_width(SIDE_TOP) == 1 and normal.border_color == Colours.role("border"), normal)
	clicking.apply([{ "_tag": "Listen", "id": 4, "events": [] }])
	button.pressed.emit()
	check("a node that stopped listening sends nothing", events.size() == 1, events)
	clicking.close()

	# A flow wraps, so it and its view take the width their containers give.
	var flowing := PluginView.new("v", "hud.bottom")
	check("a view without a flow keeps its own width", flowing.root.size_flags_horizontal == Control.SIZE_FILL)
	flowing.apply([
		{ "_tag": "Create", "id": 1, "tag": "flow" },
		{ "_tag": "Prop", "id": 1, "name": "gap", "value": 12 },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	var flow := find_of(flowing.root, HFlowContainer) as HFlowContainer
	check("a flow is a wrapping row, its gap both ways", flow != null and flow.get_theme_constant("h_separation") == 12 and flow.get_theme_constant("v_separation") == 12)
	check("a flow and its view take the width they are given", flow != null and flow.size_flags_horizontal == Control.SIZE_EXPAND_FILL and flowing.root.size_flags_horizontal == Control.SIZE_EXPAND_FILL)
	flowing.close()

	# A view's frame shows only while something in it draws.
	var framed := PluginView.new("v", "hud.bottom")
	framed.apply([
		{ "_tag": "Create", "id": 1, "tag": "stack" },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	check("a view holding an empty stack shows no frame", not framed.root.visible)
	framed.apply([
		{ "_tag": "Create", "id": 2, "tag": "text" },
		{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
	])
	check("a text in the stack shows the frame", framed.root.visible)
	framed.close()

	# A view in an edge list wraps its text to the list's width; elsewhere a
	# text keeps its own width, so a panel in the middle is not squeezed.
	var edge := PluginView.new("v", "hud.left")
	edge.apply([
		{ "_tag": "Create", "id": 1, "tag": "text" },
		{ "_tag": "Create", "id": 2, "tag": "button" },
		{ "_tag": "Create", "id": 4, "tag": "select" },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 2, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 4, "before": null },
	])
	var text := find_of(edge.root, Label) as Label
	var press: Button = edge.root.find_children("*", "Button", true, false).filter(func(b): return not (b is OptionButton))[0]
	var drop := find_of(edge.root, OptionButton) as OptionButton
	check("a text and a button do not wrap by default", text.autowrap_mode == TextServer.AUTOWRAP_OFF and press.autowrap_mode == TextServer.AUTOWRAP_OFF)
	edge.width = PluginView.Width.LIST
	check("in an edge list they wrap and take the width", text.autowrap_mode != TextServer.AUTOWRAP_OFF and press.autowrap_mode != TextServer.AUTOWRAP_OFF and text.size_flags_horizontal == Control.SIZE_EXPAND_FILL)
	check("a button there reads from the left", press.alignment == HORIZONTAL_ALIGNMENT_LEFT)
	check("a select there takes the width and cuts its text", not drop.fit_to_longest_item and drop.clip_text and drop.size_flags_horizontal == Control.SIZE_EXPAND_FILL)
	edge.apply([{ "_tag": "Create", "id": 3, "tag": "text" }, { "_tag": "Insert", "parent": 0, "id": 3, "before": null }])
	check("a text made later wraps too", edge.root.find_children("*", "Label", true, false).size() == 2 and edge.root.find_children("*", "Label", true, false).all(func(l): return l.autowrap_mode != TextServer.AUTOWRAP_OFF))
	edge.width = PluginView.Width.CONTENT
	check("moved out of the edge, they keep their own width again", text.autowrap_mode == TextServer.AUTOWRAP_OFF and text.size_flags_horizontal == Control.SIZE_FILL and drop.fit_to_longest_item and not drop.clip_text)
	edge.close()

	# Insert order, reparenting, text joins, unknown tags and stale nodes.
	var tree := PluginView.new("v", "hud.left")
	tree.apply([
		{ "_tag": "Create", "id": 1, "tag": "row" },
		{ "_tag": "Create", "id": 2, "tag": "text" },
		{ "_tag": "Create", "id": 3, "tag": "text" },
		{ "_tag": "Create", "id": 4, "tag": "stack" },
		{ "_tag": "Text", "id": 5, "text": "a" },
		{ "_tag": "Text", "id": 6, "text": "b" },
		{ "_tag": "Insert", "parent": 2, "id": 6, "before": null },
		{ "_tag": "Insert", "parent": 2, "id": 5, "before": 6 },
		{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
		{ "_tag": "Insert", "parent": 1, "id": 3, "before": 2 },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		{ "_tag": "Create", "id": 9, "tag": "marquee" },
		{ "_tag": "Insert", "parent": 0, "id": 9, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 4, "before": 1 },
	])
	check("text children join in order; before puts a node ahead", shape(tree.root) == "PanelContainer[VBoxContainer[VBoxContainer[],HBoxContainer[Label(),Label(ab)],Label(unknown element <marquee>)]]", shape(tree.root))
	tree.apply([{ "_tag": "Insert", "parent": 4, "id": 2, "before": null }])
	check("an Insert of a parented node moves it", shape(tree.root) == "PanelContainer[VBoxContainer[VBoxContainer[Label(ab)],HBoxContainer[Label()],Label(unknown element <marquee>)]]", shape(tree.root))
	tree.apply([{ "_tag": "Remove", "id": 5 }, { "_tag": "Prop", "id": 4, "name": "gap", "value": 12 }, { "_tag": "Prop", "id": 4, "name": "nonsense", "value": 1 }])
	check("Remove of a text node updates its parent's text", shape(tree.root).contains("Label(b)"), shape(tree.root))
	var before := shape(tree.root)
	tree.apply([{ "_tag": "SetText", "id": 99, "text": "x" }, { "_tag": "Insert", "parent": 98, "id": 1, "before": null }, { "_tag": "Remove", "id": 97 }])
	check("operations on nodes that are gone change nothing", shape(tree.root) == before)
	tree.close()


## The vocabulary's `input`, `list`, `panel` and `terminal`, and the Commands
## beside PanTo, from the session the plugin host's own test records.
func plugin_vocabulary_tests() -> void:
	var frames: Array = JSON.parse_string(FileAccess.get_file_as_string("res://tests/fixtures/plugin-vocabulary.json"))
	var decoded := true
	for frame in frames:
		var d := Contract.decode("Views", frame)
		decoded = decoded and d.has("value")
		if d.has("error"):
			check("vocabulary frame decodes", false, d["error"])
	check("every frame of the vocabulary session decodes", decoded)
	for bad in [
		{ "_tag": "Command", "command": { "_tag": "FocusTerminal" } },
		{ "_tag": "Command", "command": { "_tag": "Attach", "address": 3 } },
	]:
		check("a Command the contract refuses is refused", Contract.decode("Views", bad).has("error"), bad)

	var view := PluginView.new("v", "hud.right")
	var events := []
	view.event.connect(func(_v, n, name, payload): events.append([n, name, payload]))
	view.set_terminals({ "term-1": { "address": "term-1", "cols": 80, "rows": 24, "cwd": "/w/demo" } })
	view.apply(frames[1]["ops"])
	var drawn := shape(view.root)
	check("the first patch draws every tag", drawn == "PanelContainer[VBoxContainer[VBoxContainer[Label(story),VBoxContainer[Label(draft: ),LineEdit(|an address),ItemList(term-1,term-2),Control[Card],Button(pan),TextEdit(|notes),OptionButton(term-1,term-2),Label(review on),VBoxContainer[Label(ram),HBoxContainer[Control[],Label(6.3/15.4 GB)]],VBoxContainer[Label(opencode),HBoxContainer[Control[],Label(no usage endpoint)]],Control[],PanelContainer[HBoxContainer[Control[],Label(),Label(demo),Label(asks whether to go on (0)),Label(),Label(34m)]]]]]]", drawn)
	widget_tests(view, events)

	var edit := find_of(view.root, LineEdit) as LineEdit
	var list := find_of(view.root, ItemList) as ItemList
	var terminal := find_card(view.root)
	var area := find_of(view.root, TextEdit) as TextEdit
	var drop := find_of(view.root, OptionButton) as OptionButton
	check("the terminal element holds a card for its address", terminal != null and terminal.address == "term-1" and terminal.record["cwd"] == "/w/demo")
	check("the card's frame sizes its slot", terminal != null and terminal.get_parent().custom_minimum_size == terminal.frame_size() and terminal.frame_size().x > 0.0)

	# A node that stopped listening sends nothing.
	view.apply([{ "_tag": "Listen", "id": 4, "events": [] }])
	edit.text_changed.emit("x")
	check("an input that nobody listens to sends nothing", events.is_empty(), events)
	view.apply([{ "_tag": "Listen", "id": 4, "events": ["change", "submit"] }, { "_tag": "Listen", "id": 5, "events": ["select"] }])
	edit.text = "term-2"
	edit.text_changed.emit("term-2")
	edit.text_submitted.emit("term-2")
	list.select(1)
	list.item_selected.emit(1)
	check("input and list events carry their payloads", events == [[4, "change", { "value": "term-2" }], [4, "submit", { "value": "term-2" }], [5, "select", { "index": 1 }]], events)
	view.apply([{ "_tag": "Listen", "id": 9, "events": ["change"] }, { "_tag": "Listen", "id": 10, "events": ["select"] }])
	events.clear()
	area.text = "two\nlines"
	area.text_changed.emit()
	drop.select(1)
	drop.item_selected.emit(1)
	check("textarea and select events carry their payloads", events == [[9, "change", { "value": "two\nlines" }], [10, "select", { "index": 1 }]], events)
	view.apply([{ "_tag": "Prop", "id": 9, "name": "value", "value": "set" }, { "_tag": "Prop", "id": 10, "name": "selected", "value": null }])
	check("a prop moves the textarea and clears the select, and neither is an event", area.text == "set" and drop.selected == -1 and events.size() == 2, events)

	# The plugin's own props change the controls and are not the operator.
	events.clear()
	view.apply(frames[5]["ops"] if frames[5]["_tag"] == "Patch" else [])
	var after := shape(view.root)
	check("a patch moves the input's text and the list's selection", after.contains("LineEdit(term-2|an address)") and after.contains("ItemList(term-1,term-2*)"), after)
	check("a prop the plugin sets is not an event", events.is_empty(), events)
	view.apply([{ "_tag": "Prop", "id": 4, "name": "disabled", "value": true }, { "_tag": "Prop", "id": 1, "name": "title", "value": null }, { "_tag": "Prop", "id": 5, "name": "selected", "value": null }])
	check("disabled makes the input read-only", not edit.editable)
	check("a null selection clears the list", list.get_selected_items().is_empty())

	# A terminal the canvas learns of later fills its card.
	view.apply([{ "_tag": "Prop", "id": 6, "name": "address", "value": "term-9" }])
	check("an address with no record leaves the card empty", terminal.address == "term-9" and terminal.record.is_empty())
	view.set_terminals({ "term-9": { "address": "term-9", "cols": 100, "rows": 30 } })
	check("a terminal that appears fills the card", terminal.record.get("cols") == 100, terminal.record)
	view.close()

	# The Commands reach the canvas as signals of the plugins node.
	var plugins = load("res://src/plugins.gd").new()
	var got := []
	plugins.pan_to.connect(func(p): got.append(["PanTo", p]))
	plugins.focus_terminal.connect(func(a): got.append(["FocusTerminal", a]))
	plugins.attach.connect(func(a): got.append(["Attach", a]))
	plugins.select.connect(func(s): got.append(["Select", s]))
	for frame in frames:
		if frame["_tag"] == "Command":
			plugins.apply(frame)
	check("each Command of the session is a signal", got == [["FocusTerminal", "term-2"], ["Attach", "term-2"], ["PanTo", "demo"], ["Select", { "_tag": "Task", "id": "ts-1", "project": "demo" }]], got)
	plugins.free()

	# A world slot: a view pinned to a project's place on the floor.
	var world_plugins = load("res://src/plugins.gd").new()
	var world := Node2D.new()
	world_plugins.world = world
	world_plugins.apply({ "_tag": "Opened", "view": "card/demo#1", "slot": "world.project:demo", "key": "card/test", "title": "Card", "closable": false })
	check("a world slot's view opens in the world", world.get_child_count() == 1, world.get_child_count())
	var holder: Node2D = world.get_child(0)
	check("the world's holder is named for its project", holder.name == "World_demo", holder.name)
	world_plugins.set_floor([{ "name": "demo", "rect": Rect2(100, 200, 400, 300) }], {}, {}, {})
	check("a world view stands in its project's header band", holder.position == Vector2(160, 230), holder.position)
	# The box moves, so the view moves with it.
	world_plugins.set_floor([{ "name": "demo", "rect": Rect2(500, 600, 400, 300) }], {}, {}, {})
	check("a world view follows its project's box", holder.position == Vector2(560, 630), holder.position)
	# Two views of one project share the holder.
	world_plugins.apply({ "_tag": "Opened", "view": "card/demo#2", "slot": "world.project:demo", "key": "card/test", "title": "Card", "closable": false })
	check("two views of one project share the holder's list", world_plugins.world_list(holder).get_child_count() == 2, world_plugins.world_list(holder).get_child_count())
	# A closed view leaves no empty holder behind.
	world_plugins.apply({ "_tag": "Closed", "view": "card/demo#1" })
	world_plugins.apply({ "_tag": "Closed", "view": "card/demo#2" })
	check("a closed view leaves no holder behind", holder.is_queued_for_deletion(), holder)
	world_plugins.free()
	world.free()

	# The camera's project is sent when it changes, and again on a new connection.
	var sent := []
	var stub := Node.new()
	stub.set_script(_call_client("Focus"))
	stub.sent = sent
	var focusing = load("res://src/plugins.gd").new()
	focusing.client = stub
	focusing.set_focus("demo")
	focusing.set_focus("demo")
	focusing.set_focus("")
	check("a focus is sent once per change, and none is null", sent == [{ "project": "demo" }, { "project": null }], sent)
	sent.clear()
	stub.open = false
	focusing.set_focus("other")
	focusing._on_state("down")
	stub.open = true
	focusing._on_state("live")
	check("a focus the host never got is sent when the connection is live", sent == [{ "project": "other" }], sent)
	check("the focus payload is the contract's", JsonSchema.check({ "project": null }, Contract.schema_of("PluginFocus")) == "" and JsonSchema.check({ "project": 3 }, Contract.schema_of("PluginFocus")) != "")
	focusing.free()
	stub.free()


## The HUD's widgets of the story view: a chip, two meters, a dot and a line.
func widget_tests(view, events: Array) -> void:
	var chip: Label = view.root.find_children("*", "Label", true, false).filter(func(l): return l.text == "review on")[0]
	check("a chip's text and frame wear its role", chip.get_theme_color("font_color") == Colours.role("status_done") and (chip.get_theme_stylebox("normal") as StyleBoxFlat).border_color == Colours.role("status_done"))
	var tracks: Array = view.root.find_children("*", "", true, false).filter(func(c): return c is PluginView.Track)
	check("the story has two meter tracks", tracks.size() == 2, tracks.size())
	if tracks.size() == 2:
		check("a wide meter has the wide track, filled to its value", tracks[0].custom_minimum_size == PluginView.METER_WIDE and is_equal_approx(tracks[0].fraction, 0.4), [tracks[0].custom_minimum_size, tracks[0].fraction])
		check("with no role named, the fill's role comes from the fraction", tracks[0].fill == Colours.role("status_done"))
		check("an unreadable meter has an ordinary, empty track", tracks[1].custom_minimum_size == PluginView.METER_TRACK and tracks[1].fraction == 0.0)
	check("a meter's role steps from calm to working to blocked", [0.1, 0.59, 0.6, 0.84, 0.85, 1.0].map(PluginView.meter_role) == ["status_done", "status_done", "status_working", "status_working", "status_blocked", "status_blocked"])
	var dots: Array = view.root.find_children("*", "", true, false).filter(func(c): return c is PluginView.Dot)
	check("a dot and the line's mark wear their roles", dots.size() == 2 and dots[0].colour == Colours.role("status_blocked") and dots[1].colour == Colours.role("status_blocked") and dots[0].tooltip_text == "blocked", dots.map(func(d): return d.colour))
	var line: PanelContainer = view.root.find_children("*", "PanelContainer", true, false).filter(func(p): return p != view.root)[-1]
	var parts: Array = line.get_child(0).get_children()
	check("a line shows only the parts it was given", parts.map(func(c): return c.visible) == [true, false, true, true, false, true], parts.map(func(c): return c.visible))
	check("a line's word wears its role", parts[2].get_theme_color("font_color") == Colours.role("muted"))
	check("a line's subject is cut with an ellipsis and takes the room left", parts[3].text_overrun_behavior == TextServer.OVERRUN_TRIM_ELLIPSIS and parts[3].clip_text and parts[3].size_flags_horizontal == Control.SIZE_EXPAND_FILL)
	view.apply([{ "_tag": "Listen", "id": 16, "events": ["click"] }])
	events.clear()
	var release := InputEventMouseButton.new()
	release.button_index = MOUSE_BUTTON_LEFT
	release.pressed = false
	line.gui_input.emit(release)
	check("a click on a line is its click event", events == [[16, "click", {}]], events)
	view.apply([{ "_tag": "Listen", "id": 16, "events": [] }])
	events.clear()


## The key binding and drawing elements, the Command that flies to a point,
## and the calls that tell the host about the floor and the camera.
func plugin_keys_and_shapes_tests() -> void:
	for good in [
		{ "_tag": "Command", "command": { "_tag": "PanToPoint", "x": 10.5, "y": -3.0 } },
		{ "_tag": "Patch", "view": "v", "ops": [{ "_tag": "Prop", "id": 1, "name": "chord", "value": "ctrl+k" }] },
	]:
		check("a frame the contract allows decodes", Contract.decode("Views", good).has("value"), good)
	check("a PanToPoint without a y is refused", Contract.decode("Views", { "_tag": "Command", "command": { "_tag": "PanToPoint", "x": 1.0 } }).has("error"))
	var rect := { "x": 0.0, "y": 0.0, "w": 5.0, "h": 5.0 }
	check("a Floor payload decodes", JsonSchema.check({ "projects": [{ "name": "a", "rect": rect }], "cards": [{ "address": "t1", "project": "a", "title": "a / 1", "rect": rect }] }, Contract.schema_of("PluginFloor")) == "")
	check("a Floor card with no title is refused", JsonSchema.check({ "projects": [], "cards": [{ "address": "t1", "project": "a", "rect": rect }] }, Contract.schema_of("PluginFloor")) != "")
	check("a Camera payload decodes", JsonSchema.check({ "view": rect, "zoom": 0.5 }, Contract.schema_of("PluginCamera")) == "")
	check("a Camera with no zoom is refused", JsonSchema.check({ "view": rect }, Contract.schema_of("PluginCamera")) != "")

	# A chord names its key and exactly its modifiers.
	var ctrl_k := InputEventKey.new()
	ctrl_k.keycode = KEY_K
	ctrl_k.ctrl_pressed = true
	var shifted := ctrl_k.duplicate() as InputEventKey
	shifted.shift_pressed = true
	var esc := InputEventKey.new()
	esc.keycode = KEY_ESCAPE
	var f5 := InputEventKey.new()
	f5.keycode = KEY_F5
	check("ctrl+k matches Ctrl+K", Keymap.chord_matches("ctrl+k", ctrl_k))
	check("ctrl+k does not match Ctrl+Shift+K", not Keymap.chord_matches("ctrl+k", shifted))
	check("k does not match Ctrl+K", not Keymap.chord_matches("k", ctrl_k))
	check("ctrl+shift+k matches Ctrl+Shift+K", Keymap.chord_matches("ctrl+shift+k", shifted))
	check("escape and f5 match their keys", Keymap.chord_matches("escape", esc) and Keymap.chord_matches("f5", f5) and not Keymap.chord_matches("f6", f5))
	check("an empty chord matches nothing", not Keymap.chord_matches("", esc))

	# A key element fires on its chord, only while it listens, and shows nothing.
	var view := PluginView.new("v", "hud.overlay")
	var events := []
	view.event.connect(func(_v, n, name, payload): events.append([n, name, payload]))
	view.apply([
		{ "_tag": "Create", "id": 1, "tag": "key" },
		{ "_tag": "Prop", "id": 1, "name": "chord", "value": "ctrl+k" },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	check("a view of no visible element is hidden", not view.root.visible)
	check("a key nobody listens to binds and fires nothing", view.key_chords().is_empty() and not view.fire_chord("ctrl+k") and events.is_empty())
	view.apply([{ "_tag": "Listen", "id": 1, "events": ["press"] }])
	check("a listening key binds its chord", view.key_chords() == ["ctrl+k"], view.key_chords())
	check("and fires its press", view.fire_chord("ctrl+k") and events == [[1, "press", {}]], events)
	check("another chord does not", not view.fire_chord("escape"))

	# A shapes element is as big as its units, scales a press back to them, and shows the view.
	var drawn := PluginView.new("w", "hud.bottom")
	var presses := []
	drawn.event.connect(func(_v, n, name, payload): presses.append([n, name, payload]))
	drawn.apply([
		{ "_tag": "Create", "id": 1, "tag": "shapes" },
		{ "_tag": "Prop", "id": 1, "name": "width", "value": 200.0 },
		{ "_tag": "Prop", "id": 1, "name": "height", "value": 100.0 },
		{ "_tag": "Prop", "id": 1, "name": "shapes", "value": [{ "_tag": "Rect", "x": 0, "y": 0, "w": 50, "h": 50, "fill": "plate" }, { "_tag": "Rect", "x": 1, "y": 1, "w": 2, "h": 2, "stroke": "no_such_role" }] },
		{ "_tag": "Listen", "id": 1, "events": ["press"] },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	var area: Control = drawn._nodes[1].control
	check("the drawing is as big as its units", area.custom_minimum_size == Vector2(200, 100))
	check("a drawing shows its view", drawn.root.visible)
	check("a theme role is a colour, and an unknown one is none", drawn._role_colour("plate") != null and drawn._role_colour("no_such_role") == null and drawn._role_colour(null) == null)
	area.size = Vector2(400, 200)
	var click := InputEventMouseButton.new()
	click.button_index = MOUSE_BUTTON_LEFT
	click.pressed = true
	click.position = Vector2(100, 50)
	area.gui_input.emit(click)
	check("a press is reported in the drawing's units, not the screen's", presses == [[1, "press", { "x": 50.0, "y": 25.0 }]], presses)
	view.close()

	# Lines and text draw from the same props, and a card's figure is a badge element.
	drawn.apply([{ "_tag": "Prop", "id": 1, "name": "shapes", "value": [
		{ "_tag": "Polyline", "points": [[0, 0], [10, 5], [20, 2]], "stroke": "green", "width": 2 },
		{ "_tag": "Polyline", "points": [[0, 0]], "stroke": "green" },
		{ "_tag": "Text", "x": 5, "y": 5, "text": "max 4", "fill": "text", "size": 10, "align": "right" },
		{ "_tag": "Text", "x": 5, "y": 5, "text": "x", "fill": "no_such_role" },
	] }])
	check("a drawing of lines and text keeps its shapes", drawn._nodes[1].shapes.size() == 4)
	var figured := PluginView.new("b", "hud.top")
	var told := []
	figured.badges_changed.connect(func(): told.append(figured.badges().duplicate(true)))
	figured.apply([
		{ "_tag": "Create", "id": 1, "tag": "badge" },
		{ "_tag": "Prop", "id": 1, "name": "address", "value": "t1" },
		{ "_tag": "Prop", "id": 1, "name": "text", "value": "1.2 GB" },
		{ "_tag": "Prop", "id": 1, "name": "role", "value": "red" },
		{ "_tag": "Prop", "id": 1, "name": "tip", "value": "a\nb" },
	])
	check("a badge nobody inserted names no figure", figured.badges().is_empty() and told.is_empty())
	figured.apply([{ "_tag": "Insert", "parent": 0, "id": 1, "before": null }])
	check("a badge in the tree names its card's figure", figured.badges() == { "t1": { "text": "1.2 GB", "role": "red", "tip": "a\nb" } }, figured.badges())
	check("a view of badges alone is hidden", not figured.root.visible)
	figured.apply([{ "_tag": "Prop", "id": 1, "name": "text", "value": "1.3 GB" }])
	figured.apply([{ "_tag": "Remove", "id": 1 }])
	check("a figure is told when it changes and when it goes", told.size() == 3 and told[1]["t1"]["text"] == "1.3 GB" and told[2].is_empty(), told)
	figured.close()
	drawn.close()


func find_of(c: Node, type) -> Node:
	if is_instance_of(c, type):
		return c
	for child in c.get_children():
		var found := find_of(child, type)
		if found != null:
			return found
	return null


## The card inside a view's `terminal` element, if any.
func find_card(c: Node) -> Node2D:
	if c is Node2D and c.get("address") != null:
		return c
	for child in c.get_children():
		var found := find_card(child)
		if found != null:
			return found
	return null


## The zooms at which a font's cell is the world cell, on screen exactly.
func snap_tests(grid: Vector2i) -> void:
	for world_font in [10, 14, 20, 33]:
		for font in range(Bands.FONT_MIN, Bands.FONT_MAX + 1):
			for content_scale in [1.0, 1.5, 2.0]:
				var at: float = Bands.zoom_for_font(font, world_font, content_scale)
				var cell: Vector2 = Cell.cell_px(world_font) * at * content_scale
				var pick := Bands.render_font(cell, grid)
				check("font %d at world font %d, scale %s: its cell height is the screen cell's" % [font, world_font, content_scale], Cell.cell_px(pick["font"]).y == Cell.cell_px(font).y and pick["scale"] == 1.0, pick)
				check("a snap zoom stays", is_equal_approx(Bands.snap_zoom(at, world_font, content_scale, 0.0, 100.0), at))
	check("the zoom of the world font is 1", Bands.zoom_for_font(14, 14, 1.0) == 1.0)
	check("the content scale takes its share of the zoom", Bands.zoom_for_font(14, 14, 2.0) == 0.5)
	check("a bigger world font needs less zoom", Bands.zoom_for_font(14, 20, 1.0) < 1.0)
	var near := Bands.zoom_for_font(20, 14, 1.0)
	check("a zoom just off a font's snaps to it", is_equal_approx(Bands.snap_zoom(near * 1.004, 14, 1.0, 0.02, 4.0), near))
	check("snapping takes the nearer of two fonts", Bands.snap_zoom(Bands.zoom_for_font(20, 14, 1.0) * 1.02, 14, 1.0, 0.02, 4.0) == Bands.zoom_for_font(20, 14, 1.0) or Bands.snap_zoom(Bands.zoom_for_font(20, 14, 1.0) * 1.02, 14, 1.0, 0.02, 4.0) == Bands.zoom_for_font(21, 14, 1.0))
	check("below the smallest font's zoom nothing snaps", Bands.snap_zoom(0.1, 14, 1.0, 0.02, 4.0) == 0.1)
	check("above the largest allowed zoom nothing snaps", Bands.snap_zoom(3.9, 14, 1.0, 0.02, 2.0) == 3.9)
	check("snap zooms outside the camera's range are not offered", Bands.snap_zoom(3.97, 8, 1.0, 0.02, 4.0) <= 4.0)
	check("font steps up", Bands.step_font(14, 1) == 15)
	check("font steps over a font of the same cell height", Bands.step_font(57, 1) == 59 and Bands.step_font(58, -1) == 56)
	check("font stops at the top", Bands.step_font(Bands.FONT_MAX, 1) == Bands.FONT_MAX)
	check("font stops at the bottom", Bands.step_font(Bands.FONT_MIN, -1) == Bands.FONT_MIN)


func term(address: String, state: String, turn := 0, seen = null, status_ms := 0, project := "p") -> Dictionary:
	var labels := { "where": project + " / 1" }
	if seen != null:
		labels["herdr.seen"] = str(seen)
	var record := { "address": address, "labels": labels, "turn": turn, "status_ms": status_ms, "created_ms": 1 }
	if state != "":
		record["status"] = { "state": state }
	return record


func terms(list: Array) -> Dictionary:
	var out := {}
	for record in list:
		out[record["address"]] = record
	return out


func ids_of(items: Array) -> Array:
	return items.map(func(i): return i["id"])


## Priority, seen, the cycle's order and the alerts, on plain readings.
func attention_tests() -> void:
	# blocked > done > working > idle, and a program with no status is below all.
	check("blocked outranks done", Attention.rank("blocked") > Attention.rank("done"))
	check("done outranks working", Attention.rank("done") > Attention.rank("working"))
	check("working outranks idle", Attention.rank("working") > Attention.rank("idle"))
	check("idle outranks no status", Attention.rank("idle") > Attention.rank(""))
	check("error is as urgent as blocked", Attention.rank("error") == Attention.rank("blocked"))
	check("strongest picks blocked", Attention.strongest(["idle", "blocked", "done", "working"]) == "blocked")
	check("strongest of done and working is done", Attention.strongest(["working", "done"]) == "done")
	check("strongest of nothing is empty", Attention.strongest([]) == "")

	# herdr.seen: a turn above the label is unseen; a done that was seen is idle.
	check("done above seen is unseen", Attention.state_of(term("t1", "done", 5, 4)) == "done")
	check("done at seen is idle", Attention.state_of(term("t1", "done", 5, 5)) == "idle")
	check("no label counts as seen 0", Attention.is_unseen(term("t1", "done", 1)))
	check("blocked needs the operator even when seen", Attention.needs_operator(term("t1", "blocked", 5, 5)))
	check("a seen done needs nobody", not Attention.needs_operator(term("t1", "done", 5, 5)))
	check("working needs nobody", not Attention.needs_operator(term("t1", "working", 5, 0)))
	check("a plain shell needs nobody", not Attention.needs_operator(term("t1", "")))
	check("a string status works too", Attention.state_of({ "status": "blocked" }) == "blocked")
	check("a non-numeric label reads as 0", Attention.seen_turn({ "labels": { "herdr.seen": "x" } }) == 0)

	# A project's state is its most urgent terminal's.
	var fleet := terms([
		term("t1", "idle", 0, null, 0, "a"), term("t2", "working", 0, null, 0, "a"),
		term("t3", "done", 3, 1, 0, "b"), term("t4", "blocked", 1, 0, 0, "b"),
		term("t5", "done", 3, 3, 0, "c"), term("t6", "", 0, null, 0, "d"),
	])
	var projects := Attention.project_states(fleet)
	check("project a is working", projects["a"]["state"] == "working" and projects["a"]["needs"] == 0, projects["a"])
	check("project b is blocked, two need you", projects["b"]["state"] == "blocked" and projects["b"]["needs"] == 2, projects["b"])
	check("project c's seen done is idle", projects["c"]["state"] == "idle", projects["c"])
	check("a project with no reports has no state", not projects.has("d"))

	# The cycle: oldest first across cards and tokens, wrapping, and a cursor
	# whose item was answered still orders the next one.
	var factory := {
		"alerts": [
			{ "scope": "task", "key": "ts-1", "project": "a" },
			{ "scope": "task", "key": "ts-2", "project": "b" },
			{ "scope": "line", "key": null, "project": "a" },
		],
		"boxes": [{ "project": "b", "tokens": [{ "key": "ts-2", "terminal": "t4" }, { "key": "ts-1", "terminal": null }] }],
	}
	var items := Attention.queue(fleet, factory, { "ts-1": 150 })
	# t3 (unseen done) and t4 (blocked) began at 0; ts-2 is t4's own card; ts-1
	# has no terminal and was first seen at 150.
	check("queue lists cards and a free token, oldest first", ids_of(items) == ["t3", "t4", "token:ts-1"], ids_of(items))
	var timed := terms([term("t1", "blocked", 0, null, 300), term("t2", "done", 2, 0, 100), term("t3", "blocked", 0, null, 200)])
	var order := Attention.queue(timed, { "alerts": [{ "scope": "task", "key": "k", "project": "a" }], "boxes": [] }, { "k": 250 })
	check("queue is ordered by when each began", ids_of(order) == ["t2", "t3", "token:k", "t1"], ids_of(order))
	var first = Attention.next_in(order, null)
	check("the first jump is the oldest", first["id"] == "t2")
	var second = Attention.next_in(order, first)
	check("the next jump is the next oldest", second["id"] == "t3")
	var wrapped = Attention.next_in(order, order[3])
	check("the cycle wraps to the oldest", wrapped["id"] == "t2")
	var answered = Attention.next_in(order.slice(2), first)
	check("a cursor that left the queue still orders", answered["id"] == "token:k", answered)
	check("an empty queue has no next", Attention.next_in([], null) == null)
	check("a cursor past the end wraps", Attention.next_in(order, { "id": "zz", "since": 9999 })["id"] == "t2")

	# Settling: a settled card that needs nobody is not shown; it returns, and is forgotten, when it does.
	var quiet := term("t1", "working")
	var settled := { Terminals.key_of(quiet): true, "t9@1": true }
	check("a settled terminal is not shown", not Attention.shown(terms([quiet]), settled).has("t1"))
	check("an unsettled one is", Attention.shown(terms([term("t2", "working")]), settled).has("t2"))
	var waiting := term("t1", "blocked", 0, null, 1)
	check("a settled terminal that needs you is shown", Attention.shown(terms([waiting]), settled).has("t1"))
	check("it is dropped from the settled set", not Attention.unsettled(settled, terms([waiting])).has(Terminals.key_of(waiting)))
	check("a settled quiet one stays settled", Attention.unsettled(settled, terms([quiet])).has(Terminals.key_of(quiet)))
	check("a settled one hc forgot is dropped", not Attention.unsettled(settled, terms([quiet])).has("t9@1"))
	var pinned := term("t1", "working")
	pinned["labels"]["herdr.pinned"] = "1"
	check("a pinned terminal is shown though settled", Attention.shown(terms([pinned]), settled).has("t1"))
	check("pinning takes it out of the settled set", not Attention.unsettled(settled, terms([pinned])).has(Terminals.key_of(pinned)))


## A terminal that `parent` started, in project `project`.
func kid(address: String, parent, project := "p", labels := {}) -> Dictionary:
	var record := term(address, "", 0, null, 0, project)
	record["parent"] = parent
	record["cols"] = 80
	record["rows"] = 24
	record["labels"].merge(labels)
	return record


func family_tests() -> void:
	var pinned := { "address": "t1", "labels": { "herdr.pinned": "1" } }
	check("a pin is a non-empty label", Terminals.is_pinned(pinned) and not Terminals.is_pinned({ "labels": { "herdr.pinned": "" } }) and not Terminals.is_pinned({ "address": "t1" }))
	check("a parent", Terminals.parent_of({ "parent": "t1" }) == "t1" and Terminals.parent_of({ "parent": null }) == "")
	check("a remote terminal's bare parent is on its machine", Terminals.parent_of({ "address": "box/t5", "parent": "t1" }) == "box/t1")
	check("pinned goes first in a row", Terminals.before(pinned, { "address": "t0", "labels": { "where": "a / 1" } }) and not Terminals.before({ "address": "t0", "labels": { "where": "a / 1" } }, pinned))

	var all := terms([term("t1", "") , kid("t2", "t1"), kid("t3", "t2"), kid("t4", "t1"), kid("t5", "t9"), kid("t6", "t1", "p", { "herdr.pinned": "1" })])
	all["t1"]["cols"] = 80
	all["t1"]["rows"] = 24
	var family := FloorPlan.split_family(all)
	check("roots are the terminals with no parent on the floor", family["roots"].keys() == ["t1", "t5", "t6"], family["roots"].keys())
	check("a root holds every descendant, parent first", family["kids"]["t1"] == ["t2", "t3", "t4"], family["kids"])
	check("a sub-agent names its root", family["root_of"]["t3"] == "t1")
	check("a sub-agent of a terminal not on the floor is a root", family["roots"].has("t5"))
	check("a pinned sub-agent stands alone", family["roots"].has("t6"))
	var loop := terms([kid("t1", "t2"), kid("t2", "t1")])
	check("a loop of parents leaves both standing", FloorPlan.split_family(loop)["roots"].size() == 2)
	var placed_spot := FloorPlan.no_spots()
	placed_spot["terminals"][Terminals.key_of(all["t4"])] = Vector2.ZERO
	check("a placed sub-agent stands alone", FloorPlan.split_family(all, placed_spot)["roots"].has("t4"))

	var sizes := Cell.sizes_of(all, 14)
	var placed := FloorPlan.arrange_family(all, sizes)
	var cards: Dictionary = placed["cards"]
	check("every card is placed", cards.size() == 6, cards.keys())
	check("a card keeps its own size", cards["t1"].size == sizes["t1"] and cards["t2"].size == sizes["t2"])
	check("a sub-agent stands under its parent, indented", cards["t2"].position.y > cards["t1"].end.y and cards["t2"].position.x == cards["t1"].position.x + FloorPlan.INDENT, [cards["t1"], cards["t2"]])
	check("sub-agents of one parent stack in order", cards["t3"].position.y > cards["t2"].end.y and cards["t4"].position.y > cards["t3"].end.y)
	var rects := cards.values()
	var overlap := false
	for i in rects.size():
		for j in range(i + 1, rects.size()):
			if rects[i].intersects(rects[j]):
				overlap = true
	check("no overlaps with sub-agents", not overlap)
	check("a sub-agent is in its parent's project", placed["project_of"]["t2"] == placed["project_of"]["t1"])
	var box: Rect2 = placed["projects"][0]["rect"]
	check("the box wraps the column", box.encloses(cards["t4"]), [box, cards["t4"]])
	var moved := FloorPlan.no_spots()
	moved["terminals"][Terminals.key_of(all["t1"])] = Vector2(5000, 5000)
	var carried: Dictionary = FloorPlan.arrange_family(all, sizes, moved)["cards"]
	check("a moved parent carries its column", carried["t2"].position - carried["t1"].position == cards["t2"].position - cards["t1"].position)
	var plain := FloorPlan.arrange(terms([term("t1", ""), term("t2", "")]), { "t1": Vector2(10, 10), "t2": Vector2(10, 10) })
	check("pinned leads the row", FloorPlan.arrange(terms([term("t1", ""), pinned_term("t2")]), { "t1": Vector2(10, 10), "t2": Vector2(10, 10) })["cards"]["t2"].position.x < plain["cards"]["t1"].position.x + 1)


func pinned_term(address: String) -> Dictionary:
	var record := term(address, "")
	record["labels"]["herdr.pinned"] = "1"
	return record


func peek_tests() -> void:
	var live := { "t7": true, "t1b": true, "box/t3": true }
	var screen := "started t7 and\n  see t1b, t99 or box/t3.\nfoo/t7 t7x"
	check("an address under the cell", ScreenLink.address_at(screen, 8, 0, live, "t1") == "t7")
	check("either end of the word", ScreenLink.address_at(screen, 8, 0, live, "t1") == "t7" and ScreenLink.address_at(screen, 9, 0, live, "t1") == "t7" and ScreenLink.address_at(screen, 10, 0, live, "t1") == "")
	check("an alphanumeric address", ScreenLink.address_at(screen, 7, 1, live, "t1") == "t1b")
	check("an address that is gone is no link", ScreenLink.address_at(screen, 13, 1, live, "t1") == "")
	check("a machine's address", ScreenLink.address_at(screen, 22, 1, live, "t1") == "box/t3")
	check("a bare address is on the showing terminal's machine", ScreenLink.address_at("t3", 0, 0, live, "box/t1") == "box/t3")
	check("a path is no address", ScreenLink.address_at(screen, 5, 2, live, "t1") == "")
	check("a longer word is no address", ScreenLink.address_at(screen, 12, 2, live, "t1") == "")
	check("off the text", ScreenLink.address_at(screen, 0, 9, live, "t1") == "" and ScreenLink.address_at(screen, 0, -1, live, "t1") == "")


## A key press for the keymap: `chord` as the keymap writes it.
func press(chord: String) -> InputEventKey:
	var parts := chord.split("+")
	var e := InputEventKey.new()
	e.pressed = true
	e.keycode = Keymap.parse_chord(chord)["codes"][0]
	e.ctrl_pressed = "ctrl" in parts
	e.alt_pressed = "alt" in parts
	e.shift_pressed = "shift" in parts
	e.meta_pressed = "meta" in parts
	return e


func kind_of(map: Dictionary, pending: bool, chord: String, typing: bool) -> String:
	var got := Keymap.resolve(map, pending, press(chord), typing)
	return got["action"] if got["kind"] == "action" else got["kind"]


## The action table, the matching of keys to actions, the file's entries and
## what is written back.
func keymap_tests() -> void:
	var map := Keymap.build({})
	check("the defaults raise no error", map["errors"].is_empty(), map["errors"])
	var names := []
	var parses := true
	for a in map["actions"]:
		names.append(a["name"])
		parses = parses and a["bindings"].all(func(b): return not b.has("error"))
		check("%s is described" % a["name"], a["description"] != "" and not a["keys"].is_empty())
		check("%s says when it applies" % a["name"], a["applies"] in Keymap.APPLIES)
	check("every default binding parses", parses)
	check("action names are unique", names.size() == Keymap.TABLE.size() and names.size() == names.duplicate().filter(func(n): return names.count(n) == 1).size())
	var by_name := {}
	for a in map["actions"]:
		by_name[a["name"]] = a
	check("an action says when it applies", by_name["pin"]["applies"] == "card" and by_name["stop_typing"]["applies"] == "typing" and by_name["fit"]["applies"] == "always")
	check("the prefix defaults to ctrl+a", map["prefix"]["chord"] == "ctrl+a" and not map["prefix"]["prefixed"])
	check("today's keys are defaults", kind_of(map, false, "f", false) == "fit" and kind_of(map, false, "home", false) == "fit" and kind_of(map, false, "escape", false) == "fit" and kind_of(map, false, "j", false) == "next_attention" and kind_of(map, false, "shift+s", false) == "unsettle_all" and kind_of(map, false, "alt+s", false) == "settle" and kind_of(map, false, "enter", false) == "type")
	check("a modifier changes the key", kind_of(map, false, "ctrl+f", false) == "pass" and kind_of(map, false, "shift+f", false) == "pass")
	check("the shifted + is the zoom's key", kind_of(map, false, "shift+equal", false) == "zoom_in" and kind_of(map, false, "equal", false) == "zoom_in" and kind_of(map, false, "ctrl+shift+equal", false) == "font_larger")
	check("the keypad's plus and a digit are the same keys", Keymap.chord_matches("plus", _keypad(KEY_KP_ADD)) and Keymap.chord_matches("1", _keypad(KEY_1)))

	# Typing: bare keys are the terminal's, but the `typing` actions are the canvas's.
	check("a bare key is the terminal's while typing", kind_of(map, false, "f", true) == "pass" and kind_of(map, false, "enter", true) == "pass" and kind_of(map, false, "left", true) == "pass")
	check("the typing actions stay bound", kind_of(map, false, "shift+escape", true) == "stop_typing" and kind_of(map, false, "ctrl+equal", true) == "font_larger" and kind_of(map, false, "ctrl+shift+left", true) == "leave_left")
	check("Escape alone is the terminal's", kind_of(map, false, "escape", true) == "pass")

	# The prefix.
	check("the prefix waits", kind_of(map, false, "ctrl+a", false) == "pending" and kind_of(map, false, "ctrl+a", true) == "pending")
	check("a modifier alone neither ends the wait nor is a key", Keymap.resolve(map, true, _keypad(KEY_CTRL), true)["kind"] == "pass" and Keymap.resolve(map, false, _keypad(KEY_SHIFT), false)["kind"] == "pass")
	check("the prefix twice is a literal press", kind_of(map, true, "ctrl+a", true) == "literal")
	check("a key the prefix has nothing for is swallowed", kind_of(map, true, "x", true) == "cancel" and kind_of(map, true, "f", true) == "cancel")
	var custom := Keymap.build({ "fit": ["<prefix> f"], "crt": "<prefix> shift+c", "tidy": "ctrl+t" })
	check("a prefixed binding follows the prefix", kind_of(custom, true, "f", false) == "fit" and kind_of(custom, true, "shift+c", false) == "crt")
	check("and works while a card types", kind_of(custom, true, "f", true) == "fit")
	check("and is not bare", kind_of(custom, false, "f", false) == "pass")
	check("a bare binding of the operator's works while nothing types only", kind_of(custom, false, "ctrl+t", false) == "tidy" and kind_of(custom, false, "ctrl+t", true) == "pass")
	check("a rebound action gives up its old key", kind_of(custom, false, "t", false) == "pass")
	var moved := Keymap.build({ "prefix": "ctrl+b", "fit": "<prefix> f" })
	check("the prefix can be another key", kind_of(moved, false, "ctrl+b", true) == "pending" and kind_of(moved, true, "f", true) == "fit" and kind_of(moved, false, "ctrl+a", true) == "pass")
	check("a pending wait times out", not Keymap.expired(1000, 1000 + Keymap.TIMEOUT_MS - 1) and Keymap.expired(1000, 1000 + Keymap.TIMEOUT_MS))

	# Bad entries are reported and keep their defaults.
	var bad := Keymap.build({ "fit": "ctrl+nonsense", "crt": 7, "tidy": ["<prefix> t", "x y z"], "nothing": "a", "prefix": "<prefix> a", "pin": [] })
	check("each bad entry is one error", bad["errors"].size() == 5, bad["errors"])
	check("an error names the action", bad["errors"].all(func(e): return e.split(":")[0] in ["fit", "crt", "tidy", "nothing", "prefix"]), bad["errors"])
	check("a bad entry keeps the default", kind_of(bad, false, "f", false) == "fit" and kind_of(bad, false, "c", false) == "crt" and kind_of(bad, false, "t", false) == "tidy" and kind_of(bad, false, "ctrl+a", false) == "pending")
	check("an empty list unbinds", kind_of(bad, false, "p", false) == "pass")
	check("a plugin's action that is not open yet is no error", Keymap.build({ "plugin:p/v:ctrl+k": "ctrl+j" })["errors"].is_empty())
	check("a binding is any order of modifiers, in the canonical text", Keymap.build({ "fit": "shift+ctrl+f" })["actions"].filter(func(a): return a["name"] == "fit")[0]["keys"] == ["ctrl+shift+f"])

	# A plugin's chord is an action of its own, rebindable.
	var extra := [{ "name": "plugin:palette/palette:ctrl+k", "keys": ["ctrl+k"], "typing": false, "description": "palette" }]
	var with_plugin := Keymap.build({}, extra)
	check("a plugin's chord is an action", kind_of(with_plugin, false, "ctrl+k", false) == "plugin:palette/palette:ctrl+k" and kind_of(with_plugin, false, "ctrl+k", true) == "pass")
	var rebound := Keymap.build({ "plugin:palette/palette:ctrl+k": "<prefix> k" }, extra)
	check("and moves to another key", kind_of(rebound, false, "ctrl+k", false) == "pass" and kind_of(rebound, true, "k", true) == "plugin:palette/palette:ctrl+k")

	# What is written: only what differs.
	check("the defaults write nothing", Keymap.diff(map).is_empty())
	check("only a changed action is written", Keymap.diff(rebound) == { "plugin:palette/palette:ctrl+k": ["<prefix> k"] } and Keymap.diff(moved) == { "prefix": ["ctrl+b"], "fit": ["<prefix> f"] }, Keymap.diff(moved))
	check("a written file reads back to the same keymap", Keymap.build(JSON.parse_string(JSON.stringify(Keymap.diff(moved))))["actions"] == moved["actions"])
	var listed := Keymap.published(map)
	var published_by_name := {}
	for a in listed:
		published_by_name[a["name"]] = a
	check("the published table has every action of TABLE with its keys", Keymap.TABLE.all(func(t): return published_by_name.has(t["name"]) and published_by_name[t["name"]]["keys"] == Keymap.build({})["actions"].filter(func(a): return a["name"] == t["name"])[0]["keys"].map(func(k): return Keymap.display(map, k))), str(published_by_name.keys()))
	check("a published action says what it does and when it applies", published_by_name["fit"]["description"] == "see everything" and published_by_name["fit"]["keys"] == ["f", "home", "esc"] and published_by_name["pin"]["applies"] == "card" and published_by_name["fit"]["applies"] == "always", str(published_by_name["fit"]))
	var moved_published_by_name := {}
	for a in Keymap.published(moved):
		moved_published_by_name[a["name"]] = a
	check("a rebinding shows in the published table", moved_published_by_name["fit"]["keys"] == ["ctrl+b f"] and moved_published_by_name["prefix"]["keys"] == ["ctrl+b"], str(moved_published_by_name["fit"]))
	# A keys.json the operator wrote, read from disk, shows in the table.
	var read := Keymap.read_file("res://tests/fixtures/keys.json")
	check("a keys.json reads without errors", read["errors"].is_empty(), str(read["errors"]))
	var from_file := {}
	for a in Keymap.published(Keymap.build(read["overrides"])):
		from_file[a["name"]] = a
	check("a keys.json rebinding shows in the published table", from_file["fit"]["keys"] == ["ctrl+g"] and from_file["crt"]["keys"] == ["x", "y"], str(from_file["fit"]))
	check("the mouse gestures are published too, as actions that run nothing", from_file["mouse:wheel"]["applies"] == "mouse" and from_file["mouse:wheel"]["description"] == "pan", str(from_file.get("mouse:wheel")))
	check("keys read as the cap shows them", Keymap.display(map, "ctrl+equal") == "ctrl+=" and Keymap.display(moved, "<prefix> f") == "ctrl+b f")
	check("the file reads as overrides", Keymap.read_file("res://tests/fixtures/no-such-keys.json") == { "overrides": {}, "errors": [] })


func _keypad(code: Key) -> InputEventKey:
	var e := InputEventKey.new()
	e.keycode = code
	return e

