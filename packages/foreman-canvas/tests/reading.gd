## The font size, through real key events over stub terminals: Ctrl+= and
## Ctrl+- step it, Ctrl+0 returns it; the cards grow and shrink at the same zoom
## and the camera stays (also while typing into a card); the HUD says so; it is
## kept in user://settings.json for the next run; a settled camera eases to a
## zoom at which a font's cells are the world cells; and a terminal that
## appears larger than the window keeps its grid: only the operator's own
## resize is capped. Needs a display and a scratch XDG_DATA_HOME (scripts/test
## provides both).
extends SceneTree

const Cell := preload("res://src/cell.gd")
const Bands := preload("res://src/bands.gd")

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
	check("the font size starts at the layout's", canvas.font_size == Cell.FONT_SIZE)
	check("the HUD shows the font size", "font 14" in canvas.hud.text, canvas.hud.text)
	check("the HUD carries no key help; the command card lists the keys", not ("ctrl+=" in canvas.hud.text), canvas.hud.text)
	check("the status is one line, in the top bar's right end", not ("\n" in canvas.hud.text) and canvas.hud.get_global_rect().position.y < 40, canvas.hud.text)
	await edge_layout_tests()
	look_at(1.0, canvas.cards["r1"].position + Vector2(300, 300))
	await settle()
	var zoom_was: float = canvas.zoom
	var pos_was: Vector2 = canvas.pos
	var size_was: Vector2 = canvas.cards["r1"].size()
	var box_was: Rect2 = canvas.project_boxes[0]["rect"]

	press(KEY_EQUAL)
	check("the camera is not moved by the key", canvas.goal_zoom == zoom_was and canvas.goal_pos == pos_was, [canvas.goal_zoom, canvas.goal_pos])
	await process_frame
	await process_frame
	check("a note announces the new font size and the keys, outside the status", "font size 15" in canvas.notes.text and "ctrl+-" in canvas.notes.text and not ("font size 15" in canvas.hud.text), [canvas.notes.text, canvas.hud.text])
	await settle()
	var note: Rect2 = canvas.notes.get_global_rect()
	var bar: Rect2 = canvas.plugins._slots["hud.top"].get_global_rect()
	check("the note stands under the top bar, one row per line of its text", note.position.y >= bar.end.y and canvas.notes.get_line_count() == canvas.notes.text.split("\n").size(), [note, bar, canvas.notes.get_line_count()])
	check("ctrl+= steps the font size up", canvas.font_size == 15, canvas.font_size)
	var grown: Vector2i = canvas.cards["r1"].grid()
	check("a card keeps its size and takes the grid that fits at the font", grown.x <= 200 and grown.y < 60 and canvas.cards["r1"].size() == Cell.card_size(grown, 15), [grown, canvas.cards["r1"].size()])
	check("a card is no larger against the floor at the same zoom", canvas.cards["r1"].size().x <= size_was.x and canvas.cards["r1"].size().y <= size_was.y and canvas.zoom == zoom_was, [size_was, canvas.cards["r1"].size(), canvas.zoom])
	check("the project box does not grow", canvas.project_boxes[0]["rect"].size.y <= box_was.size.y, [box_was, canvas.project_boxes[0]["rect"]])
	check("the camera stays put", canvas.pos == pos_was, canvas.pos)
	press(KEY_MINUS)
	press(KEY_MINUS)
	await settle()
	check("ctrl+- steps it down", canvas.font_size == 13, canvas.font_size)
	check("a smaller font fits more rows in the same size", canvas.cards["r1"].grid().y > 60 and canvas.cards["r1"].size().y <= size_was.y, canvas.cards["r1"].grid())
	press(KEY_0)
	await settle()
	check("ctrl+0 returns to the layout font", canvas.font_size == Cell.FONT_SIZE and canvas.cards["r1"].size() == size_was, [canvas.font_size, canvas.cards["r1"].size()])

	# The cap is what fits the window at the font size.
	check("the cap is what fits the window", canvas._grid_cap() == Cell.fit_grid(Vector2(1600, 1000), 14, Cell.TITLE_H), canvas._grid_cap())
	press(KEY_EQUAL)
	press(KEY_EQUAL)
	press(KEY_EQUAL)
	await settle()
	var larger: Vector2i = canvas._grid_cap()
	check("a larger font size caps lower", larger.x < 176 and larger.y < 47, larger)
	press(KEY_0)
	await settle()

	# A still camera eases to the nearest zoom at which a font's cells are the
	# world cells, about the middle of the window.
	look_at(0.93, canvas.pos)
	var middle: Vector2 = canvas.screen_to_world(Vector2(root.size) * 0.5)
	await settle()
	var snap := Bands.snap_zoom(0.93, 14, 1.0, canvas.MIN_ZOOM, canvas.MAX_ZOOM)
	check("a still camera snaps to a font's zoom", snap != 0.93 and is_equal_approx(canvas.zoom, snap), [canvas.zoom, snap])
	check("the point at the window's middle stays", canvas.screen_to_world(Vector2(root.size) * 0.5).distance_to(middle) < 0.5, canvas.screen_to_world(Vector2(root.size) * 0.5))
	var font: int = Bands.render_font(Cell.cell_px(14) * canvas.zoom, Vector2i(80, 24))["font"]
	check("some font's cell is as high as the world cell on screen", is_equal_approx(Cell.cell_px(font).y, Cell.cell_px(14).y * canvas.zoom), font)

	var more := terminals.duplicate()
	more["r2"] = record("r2", 200, 60)
	more["r3"] = record("r3", 100, 30)
	stub.terminals = more
	stub.changed.emit(more)
	await settle()
	check("a terminal that appears too large keeps its grid", canvas.cards["r2"].held == Vector2i.ZERO and canvas._grid_cap().x < 200, [canvas.cards["r2"].held, canvas._grid_cap()])
	check("one that fits is left alone", canvas.cards["r3"].held == Vector2i.ZERO, canvas.cards["r3"].held)
	check("the one seen at the start stays as it was", canvas.cards["r1"].held == Vector2i.ZERO)

	# Keys go to a typing card, but not Ctrl+=.
	canvas.type_into("r0")
	var card = canvas.cards["r0"]
	var at_was: Vector2 = canvas.goal_pos
	var goal_was: float = canvas.goal_zoom
	press(KEY_EQUAL)
	check("the camera is not moved by the key while typing", canvas.goal_zoom == goal_was and canvas.goal_pos == at_was, [canvas.goal_zoom, canvas.goal_pos])
	await settle()
	check("ctrl+= steps the font size while typing", canvas.font_size == 15 and canvas.typing_card == "r0", canvas.font_size)
	check("the card keeps its size at the font", card.grid().y < 24 and card.size().x <= Cell.card_size(Vector2i(80, 24), 14).x, [card.grid(), card.size()])
	canvas.type_into("")

	# The font size survives a restart.
	var saved := FileAccess.get_file_as_string("user://settings.json")
	check("the font size is kept in settings", JSON.parse_string(saved) == { "font_size": 15.0 }, saved)
	canvas.queue_free()
	await process_frame
	canvas = make_canvas()
	await process_frame
	check("a new run reads it back", canvas.font_size == 15, canvas.font_size)
	check("layout.json is not where it lives", not FileAccess.file_exists("user://layout.json") or "font" not in FileAccess.get_file_as_string("user://layout.json"))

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


## Puts the camera, still, at `zoom` over `at`.
func look_at(zoom: float, at: Vector2) -> void:
	canvas.anchor = null
	canvas.zoom = zoom
	canvas.goal_zoom = zoom
	canvas.pos = at
	canvas.goal_pos = at


func record(address: String, cols: int, rows: int) -> Dictionary:
	return { "address": address, "cols": cols, "rows": rows, "cwd": "/w/demo" }


func press(code: Key) -> void:
	var e := InputEventKey.new()
	e.keycode = code
	e.physical_keycode = code
	e.pressed = true
	e.ctrl_pressed = true
	root.push_input(e)


## Long enough, in time as well as frames, for the camera to ease and snap.
func settle() -> void:
	for i in 5:
		await process_frame
	await create_timer(1.2).timeout


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s


## The HUD's edges: a top bar too wide for the screen wraps to a second line
## and ends where the status begins; the left and right lists keep their
## width and wrap their text to it; both stand between the top and bottom bars.
func edge_layout_tests() -> void:
	var plugins = canvas.plugins
	var words := []
	for i in 60:
		words.append({ "_tag": "Create", "id": 100 + i, "tag": "text" })
		words.append({ "_tag": "Text", "id": 200 + i, "text": "meter %d" % i })
		words.append({ "_tag": "Insert", "parent": 100 + i, "id": 200 + i, "before": null })
		words.append({ "_tag": "Insert", "parent": 1, "id": 100 + i, "before": null })
	plugins._open("bar#1", "hud.top")
	plugins.views["bar#1"].apply([{ "_tag": "Create", "id": 1, "tag": "flow" }, { "_tag": "Insert", "parent": 0, "id": 1, "before": null }] + words)
	plugins._open("long#1", "hud.left")
	plugins.views["long#1"].apply([
		{ "_tag": "Create", "id": 1, "tag": "text" },
		{ "_tag": "Text", "id": 2, "text": "a row whose text runs on ".repeat(12) },
		{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		{ "_tag": "Create", "id": 3, "tag": "select" },
		{ "_tag": "Prop", "id": 3, "name": "options", "value": ["an option far wider than the list ".repeat(5)] },
		{ "_tag": "Insert", "parent": 0, "id": 3, "before": null },
	])
	await settle()
	# The plugins' part of the top bar, beside the status in the same bar.
	var top: Rect2 = plugins._lists["hud.top"].get_global_rect()
	var status_left: float = canvas.hud.get_global_rect().position.x
	var line: float = canvas.hud.get_theme_font("font").get_height(canvas.hud.get_theme_font_size("font_size"))
	check("a top bar wider than the screen wraps, and ends where the status begins", top.end.x <= status_left and top.size.y > 1.5 * line, [top, status_left])
	var left: Rect2 = plugins._slots["hud.left"].get_global_rect()
	var right: Rect2 = plugins._slots["hud.right"].get_global_rect()
	var label: Label = plugins.views["long#1"].root.find_children("*", "Label", true, false)[0]
	check("the left list keeps its width, with a wide select in it, and its text wraps to it", is_equal_approx(left.size.x, plugins.EDGE_WIDTH) and label.size.y > 1.5 * line, [left, label.size])
	check("the right list keeps its width", is_equal_approx(right.size.x, plugins.EDGE_WIDTH), right)
	var bottom: Rect2 = plugins._slots["hud.bottom"].get_global_rect()
	check("the side lists stand between the top and bottom bars", left.position.y >= top.end.y and right.position.y >= top.end.y and left.end.y <= bottom.position.y + 1.0, [left, right, top, bottom])
	# A line whose subject runs past the list cuts it, and keeps its figure.
	plugins._open("row#1", "hud.left")
	plugins.views["row#1"].apply([
		{ "_tag": "Create", "id": 1, "tag": "line" },
		{ "_tag": "Prop", "id": 1, "name": "mark", "value": "status_blocked" },
		{ "_tag": "Prop", "id": 1, "name": "word", "value": "demo" },
		{ "_tag": "Prop", "id": 1, "name": "text", "value": "a subject far longer than the list is wide ".repeat(4) },
		{ "_tag": "Prop", "id": 1, "name": "figure", "value": "34m" },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	await settle()
	var row: Control = plugins.views["row#1"].root
	var parts: Array = row.find_children("*", "Label", true, false)
	var subject: Label = parts.filter(func(l): return l.text.begins_with("a subject"))[0]
	var age: Label = parts.filter(func(l): return l.text == "34m")[0]
	var full: float = subject.get_theme_font("font").get_string_size(subject.text, HORIZONTAL_ALIGNMENT_LEFT, -1, subject.get_theme_font_size("font_size")).x
	check("a long line keeps one row, cuts its subject, and keeps its figure in the panel", subject.size.x > 40.0 and subject.size.x < full and subject.get_line_count() == 1 and row.get_global_rect().encloses(age.get_global_rect()) and row.size.x <= plugins.EDGE_WIDTH + 0.5, [subject.size, full, age.get_global_rect(), row.get_global_rect()])
	plugins._close("row#1")
	plugins._close("bar#1")
	plugins._close("long#1")
