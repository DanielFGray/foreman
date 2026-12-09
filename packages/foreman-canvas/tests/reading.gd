## The reading size, through real key events over stub terminals: Ctrl+= and
## Ctrl+- step it and the camera follows (also while typing into a card), Ctrl+0
## returns it, it is kept in user://settings.json for the next run, and a
## terminal that appears larger than the window shows at the reading size is
## capped to what fits. Needs a display and a scratch XDG_DATA_HOME
## (scripts/test provides both).
extends SceneTree

const Layout := preload("res://src/layout.gd")
const Lod := preload("res://src/lod.gd")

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
	DirAccess.remove_absolute("user://settings.json")
	canvas = make_canvas()
	await process_frame
	var terminals := { "r0": record("r0", 80, 24), "r1": record("r1", 200, 60) }
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await settle()
	check("the first sight of a terminal leaves its grid", canvas.cards["r1"].held == Vector2i.ZERO, canvas.cards["r1"].held)
	check("the reading font starts at the layout's", canvas.reading_font == Layout.FONT_SIZE)

	press(KEY_EQUAL)
	await settle()
	check("ctrl+= steps the reading font up", canvas.reading_font == 15, canvas.reading_font)
	check("the camera follows to the font's zoom", is_equal_approx(canvas.zoom, Lod.zoom_for_font(15, 1.0)), canvas.zoom)
	press(KEY_MINUS)
	press(KEY_MINUS)
	await settle()
	check("ctrl+- steps it down", canvas.reading_font == 13, canvas.reading_font)
	check("the camera follows down", is_equal_approx(canvas.zoom, Lod.zoom_for_font(13, 1.0)), canvas.zoom)
	press(KEY_0)
	await settle()
	check("ctrl+0 returns to the layout font", canvas.reading_font == Layout.FONT_SIZE and is_equal_approx(canvas.zoom, 1.0), [canvas.reading_font, canvas.zoom])

	# The cap is what fits the window at the reading font.
	check("the cap is what fits the window", canvas._grid_cap() == Layout.fit_grid(Vector2(1600, 1000), 14, Layout.TITLE_H), canvas._grid_cap())
	press(KEY_EQUAL)
	press(KEY_EQUAL)
	press(KEY_EQUAL)
	await settle()
	var larger: Vector2i = canvas._grid_cap()
	check("a larger reading font caps lower", larger.x < 176 and larger.y < 47, larger)
	press(KEY_0)
	await settle()

	var more := terminals.duplicate()
	more["r2"] = record("r2", 200, 60)
	more["r3"] = record("r3", 100, 30)
	stub.terminals = more
	stub.changed.emit(more)
	await settle()
	var cap: Vector2i = canvas._grid_cap()
	check("a terminal that appears too large is held at the cap", canvas.cards["r2"].held == Vector2i(200, 60).min(cap) and cap.x < 200, [canvas.cards["r2"].held, cap])
	check("one that fits is left alone", canvas.cards["r3"].held == Vector2i.ZERO, canvas.cards["r3"].held)
	check("the one seen at the start stays as it was", canvas.cards["r1"].held == Vector2i.ZERO)

	# Keys go to a typing card, but not Ctrl+=.
	canvas.type_into("r0")
	var card = canvas.cards["r0"]
	var before := card_centre(card)
	press(KEY_EQUAL)
	await settle()
	check("ctrl+= steps the reading font while typing", canvas.reading_font == 15 and canvas.typing_card == "r0", canvas.reading_font)
	check("the camera zooms about the typing card", card_centre(card).distance_to(before) < 1.0, [before, card_centre(card)])
	canvas.type_into("")

	# The reading font survives a restart.
	var saved := FileAccess.get_file_as_string("user://settings.json")
	check("the reading font is kept in settings", JSON.parse_string(saved) == { "reading_font": 15.0 }, saved)
	canvas.queue_free()
	await process_frame
	canvas = make_canvas()
	await process_frame
	check("a new run reads it back", canvas.reading_font == 15, canvas.reading_font)
	check("layout.json is not where it lives", not FileAccess.file_exists("user://layout.json") or "reading" not in FileAccess.get_file_as_string("user://layout.json"))

	print("reading: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func make_canvas() -> Node:
	var c = load("res://src/canvas.tscn").instantiate()
	stub = Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = c.get_node("Feed")
	c.remove_child(real)
	real.free()
	c.add_child(stub)
	root.add_child(c)
	return c


func card_centre(card) -> Vector2:
	return (card.position + card.size() * 0.5 - canvas.pos) * canvas.zoom + Vector2(root.size) * 0.5


func record(address: String, cols: int, rows: int) -> Dictionary:
	return { "address": address, "cols": cols, "rows": rows, "cwd": "/w/demo" }


func press(code: Key) -> void:
	var e := InputEventKey.new()
	e.keycode = code
	e.physical_keycode = code
	e.pressed = true
	e.ctrl_pressed = true
	root.push_input(e)


func settle() -> void:
	for i in 60:
		await process_frame


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
