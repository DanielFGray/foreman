## Moving between cards by key, over stub terminals: an arrow selects the
## neighbouring card and flies the camera to it, Enter types into the selected
## card, and Shift+Esc or Ctrl+Shift+arrow stops typing. Every step waits on the
## canvas's state, not on time. Needs a display (scripts/test runs it under
## xvfb-run); the canvas has no foreman to talk to.
extends SceneTree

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
	canvas.get_node("Ui").url = ""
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
		terminals["a%d" % i] = { "address": "a%d" % i, "cols": 80, "rows": 24, "cwd": "/w/alpha", "labels": { "where": "alpha / %d" % i } }
	terminals["b0"] = { "address": "b0", "cols": 80, "rows": 24, "cwd": "/w/beta", "labels": { "where": "beta / 0" } }
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await until(func(): return canvas.places.size() == 4)
	canvas.fit(canvas._all_bounds(), true)

	# With nothing selected an arrow selects the card nearest the middle of the view.
	press(KEY_DOWN)
	check("an arrow with nothing selected selects a card", canvas.selected != "" and canvas.cards[canvas.selected].selected, canvas.selected)

	canvas.select("a0")
	press(KEY_RIGHT)
	check("right selects the next card in the row", canvas.selected == "a1", canvas.selected)
	check("only the selected card is framed", canvas.cards["a1"].selected and not canvas.cards["a0"].selected)
	check("the camera flies to it", canvas.goal_pos.is_equal_approx(centred(canvas.places["a1"].get_center())), canvas.goal_pos)
	press(KEY_LEFT)
	check("left goes back", canvas.selected == "a0", canvas.selected)

	# Enter types into the selected card; while typing, arrows are the terminal's.
	canvas.select("a1")
	press(KEY_ENTER)
	check("enter types into the selected card", canvas.typing_card == "a1" and canvas.cards["a1"].typing, canvas.typing_card)
	press(KEY_RIGHT)
	check("an arrow while typing does not move the selection", canvas.typing_card == "a1" and canvas.selected == "a1", canvas.selected)

	# Ctrl+Shift+arrow stops typing and selects that way, without typing there.
	press(KEY_RIGHT, true, true)
	check("ctrl+shift+arrow stops typing", canvas.typing_card == "" and not canvas.cards["a1"].typing, canvas.typing_card)
	check("and selects the neighbour", canvas.selected == "a2", canvas.selected)

	press(KEY_ENTER)
	check("enter types again", canvas.typing_card == "a2", canvas.typing_card)
	press(KEY_ESCAPE, false, true)
	check("shift+esc stops typing and keeps the selection", canvas.typing_card == "" and canvas.selected == "a2", [canvas.typing_card, canvas.selected])

	# A click selects the card it lands on.
	canvas.select("")
	canvas.fit(canvas._all_bounds(), true)
	await process_frame
	var title: Vector2 = world_to_screen(canvas.places["a1"].position + Vector2(200, 20))
	send(button(title, true))
	send(button(title, false))
	check("a click on a card selects it", canvas.selected == "a1", canvas.selected)

	# A card that goes away is no longer selected.
	terminals.erase("a1")
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await until(func(): return not canvas.cards.has("a1"))
	check("a closed card is not selected", canvas.selected == "")

	print("navigate: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## The camera position that stands a world point at the free rect's centre.
func centred(point: Vector2) -> Vector2:
	return canvas._pos_holding(point, canvas.free_rect().get_center(), canvas.goal_zoom)


## Waits until `done` holds, up to 10 seconds of frames.
func until(done: Callable) -> void:
	var end := Time.get_ticks_msec() + 10000
	while not done.call() and Time.get_ticks_msec() < end:
		await process_frame


func press(code: Key, ctrl := false, shift := false) -> void:
	for down in [true, false]:
		var e := InputEventKey.new()
		e.keycode = code
		e.physical_keycode = code
		e.pressed = down
		e.ctrl_pressed = ctrl
		e.shift_pressed = shift
		root.push_input(e)


func world_to_screen(p: Vector2) -> Vector2:
	return canvas.world_to_screen(p)


func send(e: InputEvent) -> void:
	root.push_input(e)


func button(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	return e


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
