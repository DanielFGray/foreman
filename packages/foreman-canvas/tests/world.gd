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

	# The card is at the project's place on the screen: its top-left in screen
	# pixels is the project's header band in screen pixels.
	var card: Control = holder.get_child(0)
	var screen_at: Vector2 = canvas.world_to_screen(holder.position)
	var band_at: Vector2 = canvas.world_to_screen(header)
	check("a world view is at its project's place on the screen", screen_at.distance_to(band_at) < 1.0, [screen_at, band_at])
	# And it keeps its size on the screen, whatever the zoom.
	var tall := card.size.y
	canvas.zoom = 0.2
	canvas.goal_zoom = 0.2
	await settle()
	check("a world view keeps its height on the screen", absf(card.size.y - tall) < 1.0, [card.size.y, tall])

	# A card being typed into stays live at any zoom, so the floor lies flat
	# for it: a live terminal is never drawn skewed.
	check("the floor is isometric far out", canvas.tilt == 1.0, canvas.tilt)
	canvas.typing_card = "a0"
	await settle()
	check("the floor is flat while a card is typed into", canvas.tilt == 0.0 and canvas.world.transform == Transform2D.IDENTITY, canvas.tilt)
	canvas.typing_card = ""
	await settle()
	check("the floor tilts again when typing ends", canvas.tilt == 1.0, canvas.tilt)

	# The canvas does not draw the project's name over the view, which carries
	# the name itself.
	check("the canvas knows the project has a world view", canvas.plugins.world_projects().has("alpha"), canvas.plugins.world_projects())

	# The card keeps its size on the screen: the holder is scaled by the
	# camera's zoom, so pulling back does not shrink the card into unreadable
	# text. Its place on the floor still follows the project.
	canvas.zoom = 0.2
	canvas.goal_zoom = 0.2
	await settle()
	check("a world view keeps its size on the screen", is_equal_approx(holder.scale.x, 1.0 / 0.2), holder.scale)
	check("a world view is still shown", holder.visible, holder.visible)
	canvas.zoom = 1.0
	canvas.goal_zoom = 1.0
	await settle()
	check("a world view keeps its size at another zoom", is_equal_approx(holder.scale.x, 1.0), holder.scale)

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
