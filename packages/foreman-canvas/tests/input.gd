## Drives the canvas with real input events through the viewport, over stub
## terminals, and checks what the operator would see. Needs a display
## (scripts/test runs it under xvfb-run) and a scratch XDG_DATA_HOME, because
## dragging a card writes user://layout.json.
extends SceneTree

const Layout := preload("res://src/layout.gd")

var failures := 0
var count := 0
var canvas


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	await process_frame
	var terminals := {}
	for i in 3:
		terminals["s%d" % i] = { "address": "s%d" % i, "cols": 80, "rows": 24, "cwd": "/w/demo" }
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await settle()

	# Wheel off-centre: the world point under the pointer stays put.
	var pointer := Vector2(1200, 300)
	var under: Vector2 = canvas.screen_to_world(pointer)
	var zoom_before: float = canvas.zoom
	for i in 3:
		send(wheel(pointer, MOUSE_BUTTON_WHEEL_UP, true))
	# Ease by fixed steps, not frames, so the camera has not yet snapped to a
	# font's zoom (which holds the window's middle still, not the pointer).
	for i in 200:
		canvas._ease_camera(0.1)
	check("three notches zoom in by 1.15 each", is_equal_approx(canvas.zoom, zoom_before * pow(1.15, 3)), canvas.zoom / zoom_before)
	check("ctrl+wheel keeps the point under the pointer", canvas.screen_to_world(pointer).distance_to(under) < 1.0, canvas.screen_to_world(pointer) - under)
	canvas.rest_camera()

	# The wheel alone pans, down and (with Shift) sideways, at the same zoom.
	var zoom_now: float = canvas.zoom
	var at: Vector2 = canvas.pos
	send(wheel(pointer, MOUSE_BUTTON_WHEEL_DOWN))
	await settle()
	check("wheel pans down", (canvas.pos - at).distance_to(Vector2(0, canvas.PAN_STEP) / canvas.zoom) < 0.5 and is_equal_approx(canvas.zoom, zoom_now), canvas.pos - at)
	at = canvas.pos
	var sideways := wheel(pointer, MOUSE_BUTTON_WHEEL_DOWN)
	sideways.shift_pressed = true
	send(sideways)
	await settle()
	check("shift+wheel pans sideways", (canvas.pos - at).distance_to(Vector2(canvas.PAN_STEP, 0) / canvas.zoom) < 0.5, canvas.pos - at)

	# Notches glide: partway after one frame, and quick notches add up.
	at = canvas.pos
	for i in 3:
		send(wheel(pointer, MOUSE_BUTTON_WHEEL_DOWN))
	# One fixed 60 Hz step, not real frames: under load a frame's delta is
	# long enough to finish the glide, which is not what this checks.
	canvas._ease_camera(1.0 / 60.0)
	var first: float = (canvas.pos - at).y * canvas.zoom
	check("a scroll glides", first > 0.0 and first < 3.0 * canvas.PAN_STEP * 0.9, first)
	await settle()
	check("quick notches add up", absf((canvas.pos - at).y * canvas.zoom - 3.0 * canvas.PAN_STEP) < 0.5, (canvas.pos - at).y * canvas.zoom)

	# Fit everything, then drag a title bar.
	canvas.fit(canvas._all_bounds(), true)
	await settle()
	var card = canvas.cards["s0"]
	var title_screen: Vector2 = world_to_screen(card.position + Vector2(200, Layout.TITLE_H * 0.5))
	var before: Vector2 = card.position
	send(button(title_screen, true))
	send(motion(title_screen + Vector2(120, 80), Vector2(120, 80)))
	send(button(title_screen + Vector2(120, 80), false))
	await settle()
	var moved_by: Vector2 = (card.position - before) * canvas.zoom
	check("title drag moves the card", moved_by.distance_to(Vector2(120, 80)) < 2.0, moved_by)
	var saved = JSON.parse_string(FileAccess.get_file_as_string("user://layout.json"))
	check("drag is saved", typeof(saved) == TYPE_DICTIONARY and saved.get("moved", {}).has("s0"), saved)

	# Floor drag pans, and the floor's dots travel with the cards.
	var floor_point := Vector2(40, 900)
	var shot_before := root.get_texture().get_image()
	var pos_before: Vector2 = canvas.pos
	send(button(floor_point, true))
	send(motion(floor_point + Vector2(0, 21), Vector2(0, 21)))
	send(button(floor_point + Vector2(0, 21), false))
	await settle()
	check("floor drag pans", (pos_before - canvas.pos).distance_to(Vector2(0, 21) / canvas.zoom) < 0.5, canvas.pos - pos_before)
	var shot_after := root.get_texture().get_image()
	check("dots travel with the pan", floor_shift(shot_before, shot_after) == 21, floor_shift(shot_before, shot_after))

	# Double-click a card flies to it.
	var centre: Vector2 = world_to_screen(card.position + card.size() * 0.5)
	send(button(centre, true, true))
	await settle()
	var view: Rect2 = canvas.view_rect()
	check("double-click flies to the card", view.encloses(Rect2(card.position, card.size())) and view.size.x < Rect2(card.position, card.size()).size.x * 1.4, view)

	# A plugin's FocusTerminal flies to a card and gives it the keyboard.
	canvas.fit(canvas._all_bounds(), true)
	check("FocusTerminal of a terminal the floor lacks does nothing", not canvas.focus_terminal("nope") and canvas.typing_card == "")
	check("FocusTerminal finds the card", canvas.focus_terminal("s1"))
	await settle()
	var focused: Rect2 = canvas.places["s1"]
	check("FocusTerminal flies to the card", canvas.view_rect().encloses(focused) and canvas.view_rect().size.x < focused.size.x * 1.4, canvas.view_rect())
	check("FocusTerminal gives the card the keyboard", canvas.typing_card == "s1" and canvas.cards["s1"].typing)
	canvas.type_into("")

	# Attach waits for a terminal the floor has no card for, then flies there.
	canvas.fit(canvas._all_bounds(), true)
	check("Attach of a terminal the floor lacks waits", not canvas.attach_terminal("s9"))
	terminals["s9"] = { "address": "s9", "cols": 80, "rows": 24, "cwd": "/w/demo" }
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await settle()
	var attached: Rect2 = canvas.places["s9"]
	check("Attach flies to the card once the terminal appears", canvas.view_rect().encloses(attached) and canvas.view_rect().size.x < attached.size.x * 1.4, canvas.view_rect())
	check("Attach does not take the keyboard", canvas.typing_card == "")

	print("input: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## The vertical shift (in pixels) that best lines up a strip of bare floor in
## two screenshots: the floor's dots must move as far as the pan did.
func floor_shift(a: Image, b: Image) -> int:
	var best := -1
	var best_err := INF
	for shift in range(0, 64):
		var err := 0.0
		for y in range(700, 900, 3):
			for x in range(0, 200, 2):
				err += absf(a.get_pixel(x, y).v - b.get_pixel(x, y + shift).v)
		if err < best_err:
			best_err = err
			best = shift
	return best


func world_to_screen(p: Vector2) -> Vector2:
	return (p - canvas.pos) * canvas.zoom + Vector2(root.size) * 0.5


func settle() -> void:
	for i in 60:
		await process_frame
	canvas.rest_camera()


func send(e: InputEvent) -> void:
	root.push_input(e)


func wheel(at: Vector2, which: MouseButton, ctrl := false) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = which
	e.pressed = true
	e.ctrl_pressed = ctrl
	return e


func button(at: Vector2, down: bool, double := false) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	e.double_click = double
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
