## Picking at every band, end to end on the real canvas scene with real mouse
## events at the on-screen points of what is picked: a token, a block, a
## project (by its header, and by its tower where the floor is isometric) and
## a card. The floor is isometric at the overview and floor bands and flat at
## the live and 1:1 bands, so the same click has to land through both. Then
## a second project's line: each project gets its own Pipeline stream and its
## own line, fitted to its region, a click on its token names its project,
## and a project that leaves the Factory takes its stream and line with it.
##
## Needs a display (scripts/test runs it under xvfb-run).
extends SceneTree

const Bands := preload("res://src/bands.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const Line := preload("res://src/line.gd")

var failures := 0
var count := 0
var canvas


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1920, 1080)
	canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	canvas.get_node("Ui").url = ""
	root.add_child(canvas)
	await process_frame
	stub.terminals = {
		"s1": { "address": "s1", "cols": 80, "rows": 24, "cwd": "/w/demo" },
		"s2": { "address": "s2", "cols": 80, "rows": 24, "cwd": "/w/other", "status": "working" },
	}
	stub.changed.emit(stub.terminals)
	canvas._on_factory(_factory())
	canvas._on_pipeline("demo", { "drawing": _drawing() })
	await frames(5)
	check("the line is drawn", canvas.drawn_tokens().size() == 2, canvas.drawn_tokens().keys())

	for one in [[Bands.OVERVIEW, 0.1], [Bands.FLOOR, 0.17], [Bands.LIVE, 0.3], [Bands.EXACT, canvas._snapped_zoom(1.0)]]:
		await at_band(one[0], one[1])
	await every_line()
	print("%d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func at_band(band: String, zoom: float) -> void:
	var isometric: bool = band in [Bands.OVERVIEW, Bands.FLOOR]
	var line: Dictionary = canvas.belts["demo"]
	look(zoom, line["origin"] + line["size"] * 0.5)
	await frames(3)
	check("%s: the floor is %s" % [band, "isometric" if isometric else "flat"], (canvas.tilt > 0.0) == isometric, canvas.tilt)

	# A token: its dot's on-screen point.
	canvas.set_selection({})
	var dot: Vector2 = canvas.flat_to_screen(canvas.drawn_tokens()["ts-1"]["at"])
	click(dot)
	check("%s: a click on a token selects its task" % band, canvas.selection == { "_tag": "Task", "id": "ts-1", "project": "demo" }, [canvas.selection, dot])

	# A block: the corner of its stack's footprint, clear of the dot.
	canvas.set_selection({})
	var block: Dictionary = canvas._scene["towers"].filter(func(t): return t["kind"] == "block")[0]
	var corner: Vector2 = canvas.world_to_screen(block["rect"].end - Vector2(20, 20))
	click(corner)
	check("%s: a click on a block selects the block" % band, canvas.block_selected == block["id"], [canvas.block_selected, corner])

	# A project: the left of its header, and, on the isometric floor, its tower.
	canvas.set_selection({})
	for name in ["demo", "other"]:
		var box: Dictionary = canvas._box_of(name)
		var header: Rect2 = FloorPlan.header_rect(box["rect"])
		# The header's right end: on the tilted floor the stacks of the line
		# under the header rise over its left, and a stack takes a press
		# before the header under it.
		var spot: Vector2 = canvas.world_to_screen(header.position + Vector2(header.size.x * 0.95, header.size.y * 0.5))
		click(spot)
		check("%s: a click on the header of %s selects the project" % [band, name], canvas.selection == { "_tag": "Project", "name": name }, [canvas.selection, spot])
		canvas.set_selection({})
	if isometric:
		var tower = canvas.towers.tower("project:other")
		var top: Vector2 = canvas.flat_to_screen(tower.position - Vector2(0, tower.lift() * 0.5))
		click(top)
		check("%s: a click on a project's tower selects the project" % band, canvas.selection == { "_tag": "Project", "name": "other" }, [canvas.selection, top])

	# A card: its title bar.
	canvas.set_selection({})
	var card_at: Vector2 = canvas.world_to_screen(canvas.places["s2"].position + Vector2(200, 20))
	click(card_at)
	check("%s: a click on a card selects the card" % band, canvas.selected == "s2", [canvas.selected, card_at])


func every_line() -> void:
	var both := _factory()
	both["boxes"].append({ "project": "other", "tokens": [_token("ts-9", "author", "other")] })
	canvas._on_factory(both)
	check("each project has its own Pipeline stream", canvas.pipelines.has("other") and canvas.pipelines["other"]["stream"] != canvas.pipelines["demo"]["stream"], canvas.pipelines)
	canvas._on_pipeline("other", { "drawing": _drawing() })
	await frames(5)
	check("each project draws its own line", canvas.belts.has("demo") and canvas.belts.has("other"), canvas.belts.keys())
	var box: Rect2 = canvas._box_of("other")["rect"]
	var line: Dictionary = canvas.belts["other"]
	var row: float = canvas.cards["s2"].size().x
	check("a line is drawn as wide as its project's row", is_equal_approx(line["size"].x, maxf(FloorPlan.MIN_BOX_W, row)) and line["scale"] < Line.SCALE, [line["size"], row, line["scale"]])
	check("a line stands inside its project's region", box.encloses(Rect2(line["origin"], line["size"])), [line["origin"], line["size"], box])
	look(0.3, line["origin"] + line["size"] * 0.5)
	await frames(3)
	canvas.set_selection({})
	click(canvas.flat_to_screen(canvas.drawn_tokens()["ts-9"]["at"]))
	check("a click on another line's token selects its task in its project", canvas.selection == { "_tag": "Task", "id": "ts-9", "project": "other" }, canvas.selection)

	canvas._on_factory(_factory())
	await frames(3)
	check("a project that leaves the Factory loses its stream and line", not canvas.pipelines.has("other") and not canvas.belts.has("other") and not canvas.drawn_tokens().has("ts-9"), [canvas.pipelines.keys(), canvas.belts.keys()])


func look(zoom: float, at: Vector2) -> void:
	canvas.zoom = zoom
	canvas.goal_zoom = zoom
	canvas.pos = at
	canvas.goal_pos = at
	canvas.anchor = null
	canvas.rest_camera()


func click(at: Vector2) -> void:
	for down in [true, false]:
		var e := InputEventMouseButton.new()
		e.position = at
		e.global_position = at
		e.button_index = MOUSE_BUTTON_LEFT
		e.pressed = down
		root.push_input(e)


func frames(n: int) -> void:
	for i in n:
		await process_frame


func _drawing() -> Dictionary:
	return { "width": 400, "height": 100, "wires": [], "blocks": [
		{ "id": "author", "kind": "agent", "x": 20, "y": 20, "w": 120, "h": 60 },
		{ "id": "review", "kind": "agent", "x": 200, "y": 20, "w": 120, "h": 60 },
	] }


func _factory() -> Dictionary:
	return { "running": 1, "slots": 2, "links": [], "boxes": [{ "project": "demo", "tokens": [
		_token("ts-1", "author"), _token("ts-2", "review")] }] }


func _token(key: String, node: String, project := "demo") -> Dictionary:
	return { "key": key, "label": key, "project": project, "node": node, "state": "running", "lane": "authoring", "terminal": null, "startedAt": null, "actions": [], "url": null }


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
