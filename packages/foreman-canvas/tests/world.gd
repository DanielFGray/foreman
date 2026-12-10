## A world slot's view stands at its project's place on the floor.
##
## Drives the real canvas scene over stub terminals: a plugin opens a view in
## the world's slot of a project, and the view stands in that project's header
## band and moves when the project's box moves. Needs a display
## (scripts/test runs it under xvfb-run).
extends SceneTree

var failures := 0
var count := 0
var canvas
var stub


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	canvas = load("res://src/canvas.tscn").instantiate()
	stub = Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	canvas.get_node("Ui").url = ""
	canvas.get_node("PluginClient").url = ""
	root.add_child(canvas)
	await process_frame

	var terminals := {
		"a0": { "address": "a0", "cols": 80, "rows": 24, "cwd": "/w/alpha" },
		"a1": { "address": "a1", "cols": 80, "rows": 24, "cwd": "/w/alpha" },
	}
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await settle()
	canvas.fit(canvas._all_bounds(), true)
	await settle()

	check("the project has a box", canvas.project_boxes.size() == 1, canvas.project_boxes.size())
	var box: Rect2 = canvas.project_boxes[0]["rect"]
	var name: String = canvas.project_boxes[0]["name"]
	check("the project is named alpha", name == "alpha", name)

	# A plugin opens a view in the world's slot of that project.
	canvas.plugins.apply({ "_tag": "Opened", "view": "card/alpha#1", "slot": "world.project:alpha" })
	await settle()

	var world: Node2D = canvas.plugins.world
	check("a world view is in the world", world.get_child_count() == 1, world.get_child_count())
	var holder: Node2D = world.get_child(0)
	check("the holder is named for its project", holder.name == "World_alpha", holder.name)
	check("the view is in the holder", holder.get_child_count() == 1, holder.get_child_count())

	# The holder stands in the project's header band.
	var header := Vector2(box.position.x + 60.0, box.position.y + 30.0)
	check("a world view stands in the project's header band", holder.position == header, [holder.position, header])

	# The canvas does not draw the project's name over the view, which carries
	# the name itself.
	check("the canvas knows the project has a world view", canvas.plugins.world_projects().has("alpha"), canvas.plugins.world_projects())

	# The project moves, so the view moves with it. The project is placed by
	# dragging it; here the spot is what the operator's drag leaves behind.
	canvas.spots["projects"]["alpha"] = Vector2(3000, 2000)
	canvas._relayout(terminals)
	await settle()
	var moved: Rect2 = _box("alpha")
	check("a world view follows its project's box", holder.position == Vector2(moved.position.x + 60.0, moved.position.y + 30.0), [holder.position, moved])

	# A closed view leaves no empty place behind.
	canvas.plugins.apply({ "_tag": "Closed", "view": "card/alpha#1" })
	await settle()
	check("a closed view leaves no holder behind", world.get_child_count() == 0, world.get_child_count())

	print("world: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func _box(project: String) -> Rect2:
	for box in canvas.project_boxes:
		if box["name"] == project:
			return box["rect"]
	return Rect2()


func settle() -> void:
	for i in 30:
		await process_frame


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
