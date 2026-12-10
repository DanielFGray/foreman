## The command card and the minimap in the bottom slot, against a real plugin
## host (tools/hud-check.ts starts it, with a keys.json that rebinds `crt` to
## `x`). At the default 1600x1000 window every control must be inside the
## window and reachable: a real click on a button runs its action, and the
## opened `?` list stays in the window beside the minimap. Needs a display.
extends SceneTree

const TIMEOUT := 20.0

var failures := 0
var count := 0
var canvas
var size := Vector2(1600, 1000)


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(size)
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
	run()


func run() -> void:
	await process_frame
	var crt_button = await wait_for(func(): return button("x  CRT look"))
	check("the card shows the rebound key on the CRT button", crt_button != null)
	if crt_button == null:
		finish()
		return
	var minimap_seen = await wait_for(func(): return slot().get_child_count() >= 2 or null)
	check("the minimap and the card share the bottom slot", minimap_seen != null, slot().get_child_count())

	inside_window("the card's buttons")
	check("the views do not overlap", not overlapping(), str(slot().get_children().map(func(c): return c.get_global_rect())))

	var before: bool = canvas.crt
	click(crt_button)
	# The click goes to the plugin host and the command comes back.
	await wait_for(func(): return true if canvas.crt != before else null)
	check("a click on a button runs its action", canvas.crt != before)

	# Pin acts on the selected card when pressed from the card, and on nothing
	# when that card is gone.
	var pinned := []
	canvas.attention.labeller = func(address, _label, _value): pinned.append(address)
	var terminals := { "a0": { "address": "a0", "cols": 80, "rows": 24, "cwd": "/w/alpha" } }
	canvas.feed.terminals = terminals
	canvas.feed.changed.emit(terminals)
	await process_frame
	canvas.apply_selection({ "_tag": "Card", "address": "a0" })
	var pin = await wait_for(func(): return button("p  pin the hovered card (the selected one from the command card)"))
	check("a selected card gets a pin button", pin != null)
	if pin:
		click(pin)
		await wait_for(func(): return true if not pinned.is_empty() else null)
		check("the pin button pins the selected card", pinned == ["a0"], str(pinned))
		canvas.feed.terminals = {}
		canvas.feed.changed.emit({})
		await process_frame
		pinned.clear()
		canvas.run_command("pin")
		check("a pin button acts on nothing once the selected card is gone", pinned.is_empty(), str(pinned))

	# The card is laid out again as the selection changes.
	for i in 10:
		await process_frame
	var help = button("?")
	check("the ? button is in the window", help != null and window().encloses(help.get_global_rect()), help.get_global_rect() if help else null)
	if help:
		click(help)
		await wait_for(func(): return button("hide keys"))
		await process_frame
		check("the ? list opens", button("hide keys") != null)
		inside_window("the open list")
		check("the list names a mouse gesture", label("wheel  pan") != null)
		check("the views still do not overlap", not overlapping(), str(slot().get_children().map(func(c): return c.get_global_rect())))
	finish()


func finish() -> void:
	print("hud: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func slot() -> Control:
	return canvas.plugins._slots.get("hud.bottom", Control.new())


func window() -> Rect2:
	return Rect2(Vector2.ZERO, size)


## Every button and label of the bottom slot lies inside the window.
func inside_window(what: String) -> void:
	var bad := []
	for c in controls(slot()):
		if (c is Button or c is Label) and c.is_visible_in_tree() and not window().encloses(c.get_global_rect()):
			bad.append([c.get("text"), c.get_global_rect()])
	check("%s are inside the window" % what, bad.is_empty(), str(bad.slice(0, 4)))


## Whether two views of the slot cover one another.
func overlapping() -> bool:
	var rects := slot().get_children().map(func(c): return c.get_global_rect())
	for i in rects.size():
		for j in range(i + 1, rects.size()):
			if rects[i].intersects(rects[j]):
				return true
	return false


func controls(node: Node) -> Array:
	var out := []
	for c in node.get_children():
		if c is Control:
			out.append(c)
		out.append_array(controls(c))
	return out


func button(text: String):
	for c in controls(slot()):
		if c is Button and c.text == text:
			return c
	return null


func label(text: String):
	for c in controls(slot()):
		if c is Label and c.text == text:
			return c
	return null


## A real pointer press and release on the control's centre, through the window's input.
func click(c: Control) -> void:
	var at := c.get_global_rect().get_center()
	var move := InputEventMouseMotion.new()
	move.position = at
	move.global_position = at
	root.push_input(move)
	for pressed in [true, false]:
		var e := InputEventMouseButton.new()
		e.button_index = MOUSE_BUTTON_LEFT
		e.pressed = pressed
		e.position = at
		e.global_position = at
		root.push_input(e)


## Polls `probe` until it answers something other than null, up to TIMEOUT seconds.
func wait_for(probe: Callable):
	var waited := 0.0
	while waited < TIMEOUT:
		var got = probe.call()
		if got != null:
			return got
		await create_timer(0.1).timeout
		waited += 0.1
	return null


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
