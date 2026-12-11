## Two projects, and the operator drops one on the other: a region drag offers
## only free places, so the dropped one lands on the grid at the free place
## nearest the drop, and the one that was there stays where it was. Midway
## through the drag the two never intersect. Then a card of one is dragged onto
## the other: a card drag offers only places where its region stays clear, so
## the regions never intersect and neither one moves.
##
## Needs a display (the drag is a real pointer event) and a scratch XDG folder
## (scripts/test provides both).
extends SceneTree

const FloorPlan := preload("res://src/floor_plan.gd")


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
	root.add_child(canvas)
	await process_frame
	var terminals := {}
	for i in 2:
		terminals["a%d" % i] = { "address": "a%d" % i, "cols": 80, "rows": 24, "cwd": "/w/alpha" }
	for i in 2:
		terminals["b%d" % i] = { "address": "b%d" % i, "cols": 80, "rows": 24, "cwd": "/w/bravo" }
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await settle()
	canvas.fit(canvas._all_bounds(), true)
	await settle()

	# Two boxes, side by side.
	check("two projects have boxes", canvas.project_boxes.size() == 2, canvas.project_boxes.size())
	var alpha := _box("alpha")
	var bravo := _box("bravo")
	check("the boxes are apart", not alpha.intersects(bravo), [alpha, bravo])

	# Both projects are placed, so the drop has something to push aside.
	# A project is placed by dragging it; here the drag is what the operator
	# would do, so the rule under test is the one the drop uses.
	drag(world_to_screen(alpha.position + Vector2(300, 60)), Vector2(120, 90))
	await settle()
	drag(world_to_screen(_box("bravo").position + Vector2(300, 60)), Vector2(-120, -90))
	await settle()
	check("both projects are placed", canvas.spots["projects"].has("alpha") and canvas.spots["projects"].has("bravo"), canvas.spots)
	alpha = _box("alpha")
	bravo = _box("bravo")
	check("the placed boxes are apart", not alpha.intersects(bravo), [alpha, bravo])

	# Drag alpha's header onto bravo's box.
	var from := world_to_screen(alpha.position + Vector2(300, 60))
	var to := world_to_screen(bravo.get_center())
	send(button(from, true))
	send(motion(to, to - from))
	await settle()
	check("the boxes do not intersect while the box is held over the other", not _box("alpha").intersects(_box("bravo")), [_box("alpha"), _box("bravo")])
	send(button(to, false))
	await settle()

	var alpha_after := _box("alpha")
	var bravo_after := _box("bravo")
	check("the dropped box does not land on the other", not alpha_after.intersects(bravo_after), [alpha_after, bravo_after])
	check("the dropped box is not at the drop point, which is taken", not alpha_after.has_point(bravo_after.get_center()), [alpha_after, bravo_after])
	check("the box that was there stays", bravo_after.position == bravo.position, [bravo.position, bravo_after.position])
	check("the dropped box lands on the grid", alpha_after.position == FloorPlan.snap(alpha_after.position), alpha_after.position)

	# Drag a card of bravo by its title bar onto alpha's middle.
	var card: Rect2 = canvas.places["b0"]
	var bravo_origin: Vector2 = canvas._origin_of("bravo")
	var grab := world_to_screen(card.position + Vector2(40, 20))
	var onto := world_to_screen(alpha_after.get_center())
	send(button(grab, true))
	send(motion(onto, onto - grab))
	await settle()
	check("the regions do not intersect while a card is held over the other", not _box("alpha").intersects(_box("bravo")), [_box("alpha"), _box("bravo")])
	send(button(onto, false))
	await settle()
	check("the regions do not intersect after a card is dropped on the other", not _box("alpha").intersects(_box("bravo")), [_box("alpha"), _box("bravo")])
	check("the region the card was dropped on stays", _box("alpha").position == alpha_after.position, [alpha_after.position, _box("alpha").position])
	check("the dragged card's region keeps its place", canvas._origin_of("bravo") == bravo_origin, [bravo_origin, canvas._origin_of("bravo")])
	check("the dragged card left where it was", canvas.places["b0"].position != card.position, canvas.places["b0"])
	check("the dragged card stands in its own region", _box("bravo").encloses(canvas.places["b0"]), [_box("bravo"), canvas.places["b0"]])
	print("%d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func _box(name: String) -> Rect2:
	for box in canvas.project_boxes:
		if box["name"] == name:
			return box["rect"]
	return Rect2()


func world_to_screen(at: Vector2) -> Vector2:
	return canvas.world_to_screen(at)


func drag(from: Vector2, by: Vector2) -> void:
	send(button(from, true))
	send(motion(from + by, by))
	send(button(from + by, false))


func settle() -> void:
	for i in 20:
		await process_frame


func send(e: InputEvent) -> void:
	root.push_input(e)


func button(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	return e


func motion(at: Vector2, relative: Vector2) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = at
	e.global_position = at
	e.relative = relative
	return e


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
