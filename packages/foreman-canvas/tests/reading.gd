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
const PluginView := preload("res://src/plugin_view.gd")
const Terminals := preload("res://src/terminals.gd")
const Bands := preload("res://src/bands.gd")
const PanelLayout := preload("res://src/panel_layout.gd")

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
	RenderingServer.render_loop_enabled = false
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
	check("the status omits the terminal totals, zoom percentage and font size", not ("terminals in" in canvas.hud.text or "%" in canvas.hud.text or "font " in canvas.hud.text), canvas.hud.text)
	check("the HUD carries no key help; the command card lists the keys", not ("ctrl+=" in canvas.hud.text), canvas.hud.text)
	await edge_layout_tests()
	await edge_grip_tests()
	await panel_drag_tests()
	await panel_menu_tests()
	await focus_tests()
	await zoom_tests(terminals)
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
	# world cells, about the centre of the free rect.
	look_at(0.93, canvas.pos)
	var middle: Vector2 = canvas.screen_to_world(canvas.free_rect().get_center())
	await settle()
	var snap := Bands.snap_zoom(0.93, 14, 1.0, canvas.MIN_ZOOM, canvas.MAX_ZOOM)
	check("a still camera snaps to a font's zoom", snap != 0.93 and is_equal_approx(canvas.zoom, snap), [canvas.zoom, snap])
	check("the point at the free rect's centre stays", canvas.screen_to_world(canvas.free_rect().get_center()).distance_to(middle) < 0.5, canvas.screen_to_world(canvas.free_rect().get_center()))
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
	canvas._update_hud()
	check("the status names the typing terminal and how to leave it", "typing into r0" in canvas.hud.text and "shift+esc to stop" in canvas.hud.text, canvas.hud.text)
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
	check("the font size is kept in settings, and no edge width", JSON.parse_string(saved) == { "font_size": 15.0 }, saved)
	canvas.queue_free()
	await process_frame
	canvas = make_canvas()
	await process_frame
	check("a new run reads it back", canvas.font_size == 15, canvas.font_size)
	check("a new run stands the left list at the default until foreman's layout arrives", is_equal_approx(canvas.plugins._slots["hud.left"].size.x, canvas.plugins.EDGE_WIDTH), canvas.plugins._slots["hud.left"].size)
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


## Settle the camera in fixed steps and let the card slides and containers
## finish before checking their geometry.
func settle() -> void:
	canvas.rest_camera()
	while not get_processed_tweens().is_empty():
		await process_frame
	await process_frame
	await process_frame


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s


## The HUD's edges: a top bar too wide for the screen wraps to a second line
## and ends where the status begins; the left and right lists keep their
## width and wrap their text to it; both stand between the top and bottom bars.
## The operator drags an edge list's grip: the list follows the pointer within
## its bounds, the floor between the lists keeps a share of the window, the
## width goes out as one edit of the panel layout (a share of the window), and
## a double click puts the default back, also as an edit.
func edge_grip_tests() -> void:
	var plugins = canvas.plugins
	for at in [["l#1", "hud.left"], ["r#1", "hud.right"]]:
		plugins._open({ "view": at[0], "slot": at[1], "key": at[0], "title": at[0], "closable": false })
		plugins.views[at[0]].apply([
			{ "_tag": "Create", "id": 1, "tag": "text" },
			{ "_tag": "Text", "id": 2, "text": "a list" },
			{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
			{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		])
	await settle()
	var window: Vector2 = root.get_visible_rect().size
	var left_grip: Control = plugins._grips["hud.left"]
	var right_grip: Control = plugins._grips["hud.right"]
	var left: Control = plugins._slots["hud.left"]
	var right: Control = plugins._slots["hud.right"]
	check("each list with a view has a grip on its inner side", left_grip.visible and right_grip.visible and is_equal_approx(left_grip.get_global_rect().position.x, left.get_global_rect().end.x) and is_equal_approx(right_grip.get_global_rect().end.x, right.get_global_rect().position.x), [left_grip.get_global_rect(), right_grip.get_global_rect()])
	var kept := []
	plugins.panels_edited.connect(func(edits): kept.append(edits))
	await drag(left_grip, 600.0)
	check("dragging the left grip moves the list's inner side to the pointer", is_equal_approx(left.size.x, 600.0 - plugins.GAP), left.size)
	check("the grip follows its list", is_equal_approx(left_grip.get_global_rect().position.x, left.get_global_rect().end.x), left_grip.get_global_rect())
	check("letting go sends the width as a share of the window", kept.size() == 1 and kept[0].size() == 1 and kept[0][0]["_tag"] == "EdgeSize" and kept[0][0]["edge"] == "left" and is_equal_approx(kept[0][0]["size"], (600.0 - plugins.GAP) / window.x), kept)
	await drag(left_grip, window.x)
	check("a list takes no more than its share of the window", is_equal_approx(left.size.x, window.x * plugins.EDGE_SHARE), left.size)
	await drag(right_grip, window.x - 10.0)
	check("a list keeps its least width", is_equal_approx(right.size.x, plugins.EDGE_MIN), right.size)
	await drag(right_grip, 0.0)
	var floor_between: float = right.get_global_rect().position.x - left.get_global_rect().end.x
	check("two lists at their widest leave the floor between them in view", left.get_global_rect().end.x < right.get_global_rect().position.x and floor_between >= window.x * 0.15, [left.get_global_rect(), right.get_global_rect()])
	var rects: Dictionary = plugins.slot_rects(Vector2(1280, 800), 60.0, 0.0, 5000.0, 5000.0)
	check("the notes keep room between two lists at their widest", rects["notes"].size.x > 0.0 and not rects["notes"].intersects(rects["hud.left"]) and not rects["notes"].intersects(rects["hud.right"]), rects)
	kept.clear()
	await double_click(right_grip)
	check("a double click puts the default width back", is_equal_approx(right.size.x, plugins.EDGE_WIDTH), right.size)
	check("and sends it as the default", kept.size() == 1 and kept[0] == [{ "_tag": "EdgeSize", "edge": "right", "size": null }], kept)
	await drag(left_grip, 520.0 + plugins.GAP)
	check("the layout holds the width as a share of the window", is_equal_approx(plugins.panels["edges"]["left"]["size"], 520.0 / window.x), plugins.panels)
	plugins.set_panels(null)
	await settle()
	check("a layout from foreman with no size puts the default back", is_equal_approx(left.size.x, plugins.EDGE_WIDTH), left.size)
	plugins._close("l#1")
	plugins._close("r#1")
	await settle()
	check("a list with no view shows no grip", not left_grip.visible and not right_grip.visible)


## Camera focus fits the free rect: the window less the top bar and the edges
## that show a view. A card the camera flies to is centred in it and fits inside
## it, with panels on each edge; moving or resizing a panel changes the rect, and
## the camera stays where it is until the next flight.
func focus_tests() -> void:
	var plugins = canvas.plugins
	var window: Vector2 = root.get_visible_rect().size
	var bar_end: float = plugins._slots["hud.top"].get_global_rect().end.y
	var gap: float = plugins.GAP
	var none: Rect2 = canvas.free_rect()
	check("with no panel the free rect is the window below the top bar", is_equal_approx(none.position.x, 0.0) and is_equal_approx(none.end.x, window.x) and is_equal_approx(none.position.y, bar_end + gap) and is_equal_approx(none.end.y, window.y), [none, bar_end])
	await fly_check("with no panel", none)
	var expected := none
	for slot in ["hud.left", "hud.right", "hud.bottom"]:
		plugins._open({ "view": "focus#" + slot, "slot": slot, "key": "focus/" + slot, "title": "panel", "closable": false })
		plugins.views["focus#" + slot].apply([
			{ "_tag": "Create", "id": 1, "tag": "text" },
			{ "_tag": "Text", "id": 2, "text": "a panel" },
			{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
			{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		])
		await settle()
		# Each edge takes its panel's rectangle and a gap off the free rect.
		var panel: Rect2 = plugins._slots[slot].get_global_rect()
		match slot:
			"hud.left": expected = Rect2(panel.end.x + gap, expected.position.y, expected.end.x - panel.end.x - gap, expected.size.y)
			"hud.right": expected = Rect2(expected.position.x, expected.position.y, panel.position.x - gap - expected.position.x, expected.size.y)
			"hud.bottom": expected = Rect2(expected.position.x, expected.position.y, expected.size.x, panel.position.y - gap - expected.position.y)
		check("a panel on %s takes its side of the free rect" % slot, canvas.free_rect().is_equal_approx(expected), [canvas.free_rect(), expected])
		await fly_check("with a panel on " + slot, canvas.free_rect())
	# Each edge shown at once.
	var all: Rect2 = canvas.free_rect()
	check("panels on every edge leave a rectangle inside the window with room for a card", Rect2(Vector2.ZERO, window).encloses(all) and all.size.x > 300.0 and all.size.y > 200.0, all)

	# Widening a docked panel narrows the rect; the camera does not move until the next flight.
	var camera_was: Vector2 = canvas.goal_pos
	var width_was: float = plugins.edge_width("hud.left", window.x)
	plugins._set_edge_size("hud.left", (width_was + 80.0) / window.x)
	await settle()
	var narrower: Rect2 = canvas.free_rect()
	check("widening a panel narrows the free rect", is_equal_approx(narrower.position.x, all.position.x + 80.0) and is_equal_approx(narrower.end.x, all.end.x), [all, narrower])
	check("the camera stays where it is", canvas.goal_pos == camera_was, [canvas.goal_pos, camera_was])
	await fly_check("with a widened left panel", narrower)
	plugins._set_edge_size("hud.left", width_was / window.x)

	# A minimap click puts the point at the free rect's centre.
	var target: Vector2 = canvas.places["r1"].get_center()
	canvas.pan_to_point(target.x, target.y)
	canvas.rest_camera()
	await settle()
	var landed: Vector2 = canvas.world_to_screen(target)
	check("a pan to a point puts it at the free rect's centre", landed.distance_to(canvas.free_rect().get_center()) < 1.5, [landed, canvas.free_rect().get_center()])

	# The Focus call names the project under the free rect's centre, not the
	# window's. Stand a point just inside the project's box at the free rect's
	# centre: the window's centre, which the panels put off to one side, is off
	# the box.
	plugins._set_edge_size("hud.left", 0.3)
	await settle()
	var box: Rect2 = canvas.project_boxes[0]["rect"]
	var inside := box.position + Vector2(10.0, box.size.y * 0.5)
	canvas.pan_to_point(inside.x, inside.y)
	canvas.rest_camera()
	await settle()
	var window_world: Vector2 = canvas.screen_to_world(Vector2(root.size) * 0.5)
	check("the window's centre is off the project's box here", canvas._project_under(window_world) == "", window_world)
	check("a camera at rest focuses the project under the free rect's centre", plugins._focus == canvas.project_boxes[0]["name"], [plugins._focus, canvas.project_boxes[0]["name"]])
	plugins._set_edge_size("hud.left", width_was / window.x)

	# Moving a panel to the other edge moves its side of the free rect.
	var before_move: Rect2 = canvas.free_rect()
	plugins.set_panels({ "edges": { "right": { "groups": [{ "panels": ["focus/hud.right", "focus/hud.left"] }] } } })
	await settle()
	var after_move: Rect2 = canvas.free_rect()
	check("a panel moved off the left edge gives the left side back", is_equal_approx(after_move.position.x, 0.0) and after_move.position.x < before_move.position.x, [before_move, after_move])
	plugins.set_panels(null)
	await settle()
	check("and back again takes it", canvas.free_rect().is_equal_approx(before_move), [canvas.free_rect(), before_move])

	# Closing a panel gives its side back.
	plugins._close("focus#hud.right")
	await settle()
	var wider: Rect2 = canvas.free_rect()
	check("closing a panel widens the free rect", is_equal_approx(wider.end.x, window.x) and wider.size.x > all.size.x, [all, wider])
	await fly_check("after closing the right panel", wider)
	for slot in ["hud.left", "hud.bottom"]:
		plugins._close("focus#" + slot)
	await settle()
	check("with no panel left the free rect is whole again", canvas.free_rect().is_equal_approx(none), [canvas.free_rect(), none])


## Flies to a terminal's card and checks it stands at the centre of `free` and
## inside it.
func fly_check(label: String, free: Rect2) -> void:
	canvas.fly_to_card("r0")
	canvas.rest_camera()
	await settle()
	var card: Rect2 = canvas.stacked["r0"]
	var corners := [card.position, Vector2(card.end.x, card.position.y), card.end, Vector2(card.position.x, card.end.y)].map(func(p): return canvas.world_to_screen(p))
	var spot: Vector2 = canvas.world_to_screen(card.get_center())
	check("focus %s centres the card in the free rect" % label, spot.distance_to(free.get_center()) < 1.5, [spot, free.get_center()])
	check("focus %s fits the card inside the free rect" % label, corners.all(func(c): return free.grow(1.0).has_point(c)), [corners, free])


## A panel's title bar is the handle to dock it on the other side edge. A press
## and a short motion is no drag; a drag shows a band on each edge, brighter
## under the pointer; a drop on a band docks the panel at the end of that edge
## and sends one edit; a drop elsewhere, or Escape, leaves everything; a layout
## from foreman that arrives during the drag waits for its end.
func panel_drag_tests() -> void:
	var plugins = canvas.plugins
	var window: Vector2 = root.get_visible_rect().size
	var views := [["a#1", "hud.left", "a/one", "One"], ["b#1", "hud.left", "b/two", "Two"], ["c#1", "hud.right", "c/three", "Three"]]
	for v in views:
		plugins._open({ "view": v[0], "slot": v[1], "key": v[2], "title": v[3], "closable": false })
		plugins.views[v[0]].apply([
			{ "_tag": "Create", "id": 1, "tag": "text" },
			{ "_tag": "Text", "id": 2, "text": "body " + v[3] },
			{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
			{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		])
	plugins.set_panels(null)
	await settle()
	var left: Control = plugins._lists["hud.left"]
	var right: Control = plugins._lists["hud.right"]
	var order := func(list: Control) -> Array:
		return list.get_children().map(func(c): return plugins.views.values().filter(func(v): return v.root == c)[0].key)
	var edits := []
	plugins.panels_edited.connect(func(e): edits.append(e))
	check("a panel on a side edge wears its title", plugins.views["a#1"]._bar.find_children("*", "Label", true, false)[0].text == "One")
	check("a panel with no title wears no bar", PluginView.new("x", "hud.top")._bar == null)
	check("an unlisted panel stands on its default edge, in key order", order.call(left) == ["a/one", "b/two"] and order.call(right) == ["c/three"], [order.call(left), order.call(right)])

	# Short of the threshold: no drag.
	var bar: Control = plugins.views["a#1"]._bar
	var from := bar.get_global_rect().get_center()
	root.push_input(mouse_button(from, true))
	root.push_input(motion(from + Vector2(2, 0)))
	check("a press and a small move is no drag", not plugins._dragging)
	root.push_input(mouse_button(from + Vector2(2, 0), false))
	await settle()
	check("and sends nothing", edits.is_empty(), edits)

	# Over the right band: the band under the pointer is the hot one.
	var inside_right := Vector2(window.x - 100.0, 400.0)
	root.push_input(mouse_button(from, true))
	root.push_input(motion(from + Vector2(30, 0)))
	root.push_input(motion(inside_right))
	check("past the threshold the panel is being dragged", plugins._dragging and plugins._drag_overlay.visible)
	check("the band under the pointer is the right edge's", plugins._drag_overlay.hot_edge() == "right")
	root.push_input(motion(Vector2(window.x * 0.5, 400.0)))
	check("over the floor no band is hot", plugins._drag_overlay.hot_edge() == "")
	# A layout from foreman during the drag waits.
	plugins.set_panels({ "edges": { "right": { "groups": [{ "panels": ["b/two"] }] } } })
	check("a layout that arrives during the drag is held", plugins.panels["edges"].is_empty(), plugins.panels)
	root.push_input(motion(inside_right))
	root.push_input(mouse_button(inside_right, false))
	await settle()
	check("a drop on the right band sends one move to the right edge", edits == [[{ "_tag": "Move", "key": "a/one", "to": { "_tag": "Dock", "edge": "right" } }]], edits)
	check("the panel stands on the right edge now, the held layout dropped", order.call(left) == ["b/two"] and order.call(right) == ["a/one", "c/three"], [order.call(left), order.call(right)])
	check("the drag is over", not plugins._dragging and not plugins._drag_overlay.visible and not plugins._panel_drag)

	# Dropped elsewhere: a plain release floats the panel, where the pointer let go.
	edits.clear()
	bar = plugins.views["b#1"]._bar
	from = bar.get_global_rect().get_center()
	var size_was: Vector2 = plugins.views["b#1"].root.size
	var drop := Vector2(window.x * 0.5, 500.0)
	root.push_input(mouse_button(from, true))
	root.push_input(motion(from + Vector2(40, 40)))
	root.push_input(motion(drop))
	check("over the floor the drop previews a float, no band is hot", plugins._drag_overlay.hot_edge() == "" and plugins._drag_overlay.preview().has_area(), plugins._drag_overlay.preview())
	root.push_input(mouse_button(drop, false))
	await settle()
	check("a drop on the floor sends one move that floats the panel", edits.size() == 1 and edits[0].size() == 1 and edits[0][0]["to"]["_tag"] == "Float", edits)
	var floated: Control = plugins._frames["b/two"]
	check("the panel floats at the size it had, held where the pointer held it", floated.size.is_equal_approx(PanelLayout.fit(Rect2(Vector2.ZERO, size_was), window).size) and floated.get_global_rect().has_point(drop), [floated.get_global_rect(), size_was])
	check("it stands out of the edge, in the float slot", order.call(left).is_empty() and plugins._slots["hud.float"].is_ancestor_of(plugins.views["b#1"].root), order.call(left))
	check("the layout holds its rectangle", plugins.panels["floating"].has("b/two"), plugins.panels)

	# Escape cancels, and applies the layout that came meanwhile.
	edits.clear()
	from = plugins.views["a#1"]._bar.get_global_rect().get_center()
	root.push_input(mouse_button(from, true))
	root.push_input(motion(from + Vector2(40, 40)))
	root.push_input(motion(inside_right))
	plugins.set_panels({ "edges": { "left": { "groups": [{ "panels": ["c/three"] }, { "panels": ["a/one"] }] } }, "floating": { "b/two": { "x": 0.25, "y": 0.5, "w": 0.25, "h": 0.25 } } })
	var escape := InputEventKey.new()
	escape.keycode = KEY_ESCAPE
	escape.pressed = true
	root.push_input(escape)
	await settle()
	check("Escape sends nothing", edits.is_empty(), edits)
	check("and the layout that waited is applied", order.call(left) == ["c/three", "a/one"] and order.call(right).is_empty() and plugins._frames.has("b/two"), [order.call(left), order.call(right)])
	root.push_input(mouse_button(inside_right, false))
	await settle()
	check("the release after Escape does nothing", edits.is_empty() and order.call(left) == ["c/three", "a/one"], [edits, order.call(left)])
	await float_tests(views)
	for v in views:
		plugins._close(v[0])
	plugins.set_panels(null)
	await settle()


## A panel's title bar has a Move to button, and a close button when its plugin
## gave a close handler. The close button sends a `close` event on node 0. The
## Move to menu moves the panel to the edge or the float it names, with one edit;
## the active panel is the one pressed or focused, wears an outline, and the
## keyboard actions open its menu, pass to the next panel and reset the layout.
## The menu's entries are chosen by `id_pressed`, which is what a click or Enter
## on one emits; the arrow keys and Escape are the PopupMenu's own.
func panel_menu_tests() -> void:
	var plugins = canvas.plugins
	var client := Node.new()
	var script := GDScript.new()
	script.source_code = "extends Node\nvar sent: Array = []\nfunc send_call(tag, payload) -> bool:\n\tsent.append([tag, payload])\n\treturn true\n"
	script.reload()
	client.set_script(script)
	root.add_child(client)
	plugins.client = client
	var views := [["a#1", "hud.left", "a/one", "One", true], ["b#1", "hud.left", "b/two", "Two", false], ["c#1", "hud.right", "c/three", "Three", false], ["d#1", "hud.right", "d/four", "Four", false]]
	for v in views:
		plugins._open({ "view": v[0], "slot": v[1], "key": v[2], "title": v[3], "closable": v[4] })
		# The last view draws nothing: it has no frame and takes no room.
		if v[0] != "d#1":
			plugins.views[v[0]].apply([
				{ "_tag": "Create", "id": 1, "tag": "text" },
				{ "_tag": "Text", "id": 2, "text": "body " + v[3] },
				{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
				{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
			])
	plugins.set_panels(null)
	await settle()
	var edits := []
	plugins.panels_edited.connect(func(e): edits.append(e))
	var order := func(list: Control) -> Array:
		return list.get_children().map(func(c): return plugins.views.values().filter(func(v): return v.root == c)[0].key)
	var click := func(button: Control) -> void:
		var at := button.get_global_rect().get_center()
		root.push_input(mouse_button(at, true))
		root.push_input(mouse_button(at, false))

	check("every panel's title bar has a Move to button", ["a#1", "b#1", "c#1"].all(func(id): return plugins.views[id]._bar.find_child("MoveTo", true, false) != null))
	check("a panel whose plugin gave a close handler has a close button", plugins.views["a#1"]._bar.find_child("Close", true, false) != null)
	check("a panel with no close handler has none", plugins.views["b#1"]._bar.find_child("Close", true, false) == null)
	check("a view with no title bar has neither", PluginView.new("x", "hud.top")._bar == null)

	click.call(plugins.views["a#1"]._bar.find_child("Close", true, false))
	var closes: Array = client.sent.filter(func(call): return call[0] == "Event")
	check("the close button sends one close event on node 0", closes.size() == 1 and closes[0][1] == { "view": "a#1", "node": 0, "event": "close", "payload": {} }, closes)
	check("and changes no layout", edits.is_empty() and plugins.panels["edges"].is_empty(), edits)

	# The menu: the button opens it under itself, with the places that exist.
	var menu: PopupMenu = plugins._menu
	click.call(plugins.views["a#1"]._bar.find_child("MoveTo", true, false))
	check("the Move to button opens the menu for its panel", menu.visible and plugins._menu_key == "a/one", plugins._menu_key)
	check("the menu offers the places the build has", range(menu.item_count).map(func(i): return menu.get_item_text(i)) == ["Left", "Right", "Float"])
	check("opening it makes its panel the active one", plugins.active_key() == "a/one", plugins.active_key())
	menu.id_pressed.emit(1)
	await settle()
	check("choosing Right docks the panel at the end of the right edge, with one edit", edits == [[{ "_tag": "Move", "key": "a/one", "to": { "_tag": "Dock", "edge": "right" } }]], edits)
	check("the panel stands at the end of the listed panels on the right edge, before the unlisted ones", order.call(plugins._lists["hud.left"]) == ["b/two"] and order.call(plugins._lists["hud.right"]) == ["a/one", "c/three", "d/four"], [order.call(plugins._lists["hud.left"]), order.call(plugins._lists["hud.right"])])
	edits.clear()
	plugins._open_menu(Vector2(100, 100), "a/one")
	menu.id_pressed.emit(1)
	await settle()
	check("choosing the edge the panel is on again changes nothing and sends nothing", edits.is_empty(), edits)
	plugins._open_menu(Vector2(100, 100), "b/two")
	menu.id_pressed.emit(2)
	await settle()
	var float_edit: Dictionary = edits[0][0] if not edits.is_empty() else {}
	check("choosing Float floats the panel at the rectangle it had", edits.size() == 1 and float_edit.get("to", {}).get("_tag") == "Float" and plugins._frames.has("b/two"), edits)
	menu.hide()

	# The active panel: the one pressed. It wears an outline, and one that
	# draws nothing is never active.
	var press_in := func(key: String) -> void:
		var at: Vector2 = plugins._view_of(key).root.get_global_rect().get_center()
		root.push_input(mouse_button(at, true))
		root.push_input(mouse_button(at, false))
	press_in.call("c/three")
	check("a press in a panel makes it active", plugins.active_key() == "c/three", plugins.active_key())
	check("the outline stands on the active panel", plugins._outline.visible and plugins._outline.get_global_rect().is_equal_approx(plugins.views["c#1"].root.get_global_rect()), plugins._outline.get_global_rect())
	check("a panel that draws nothing is not shown, so never active", not plugins._is_shown("d/four") and not plugins._shown_keys().has("d/four"), plugins._shown_keys())
	check("the panels stand in order: edges first, then floats", plugins._shown_keys() == ["a/one", "c/three", "b/two"], plugins._shown_keys())
	plugins.next_panel()
	check("next panel passes to the one after it", plugins.active_key() == "b/two", plugins.active_key())
	plugins.next_panel()
	plugins.next_panel()
	check("and wraps round to the first", plugins.active_key() == "c/three", plugins.active_key())
	check("the keymap action is the same call", canvas.keymap["actions"].any(func(a): return a["name"] == "panel_next"))
	canvas.run_command("panel_next", {})
	check("the action passes to the next panel", plugins.active_key() == "b/two", plugins.active_key())

	# The keyboard: the action opens the active panel's menu, under its title bar.
	menu.hide()
	canvas.run_command("panel_move_to", {})
	check("the open-menu action opens the active panel's menu", menu.visible and plugins._menu_key == "b/two", plugins._menu_key)
	var escape := InputEventKey.new()
	escape.keycode = KEY_ESCAPE
	escape.pressed = true
	root.push_input(escape)
	await settle()
	check("Escape closes the menu and changes nothing", not menu.visible and edits.size() == 1, edits)

	# Reset puts every panel back at its default and sends one edit.
	edits.clear()
	canvas.run_command("panels_reset", {})
	await settle()
	check("the reset action sends one reset edit", edits == [[{ "_tag": "Reset" }]], edits)
	check("every panel is back at its default place", plugins.panels["edges"].is_empty() and not plugins.panels.has("floating") and order.call(plugins._lists["hud.left"]) == ["a/one", "b/two"] and order.call(plugins._lists["hud.right"]) == ["c/three", "d/four"] and plugins._frames.is_empty(), plugins.panels)
	edits.clear()
	canvas.run_command("panels_reset", {})
	check("a reset of a layout that is the default sends nothing", edits.is_empty(), edits)

	for v in views:
		plugins._close(v[0])
	plugins.client = null
	client.queue_free()
	plugins.set_panels(null)
	await settle()


## A floating panel stands at the rectangle the layout gives it, over the edges;
## its title bar moves it, its border resizes it, a press puts it in front, and a
## window too small for it holds it inside. Dropped on an edge band it docks.
## Each hold ends in one edit, and a layout that did not move it does not.
func float_tests(views: Array) -> void:
	var plugins = canvas.plugins
	var window: Vector2 = root.get_visible_rect().size
	var edits := []
	plugins.panels_edited.connect(func(e): edits.append(e))
	var afloat := func(x: float, y: float) -> Dictionary: return { "x": x, "y": y, "w": 0.25, "h": 0.25 }
	plugins.set_panels(null)
	plugins.set_panels({ "edges": {}, "floating": { "a/one": afloat.call(0.1, 0.2), "b/two": afloat.call(0.2, 0.3) } })
	await settle()
	var frame_a: Control = plugins._frames["a/one"]
	var frame_b: Control = plugins._frames["b/two"]
	check("a float stands at its shares of the window", frame_a.get_global_rect().is_equal_approx(Rect2(0.1 * window.x, 0.2 * window.y, 0.25 * window.x, 0.25 * window.y)), frame_a.get_global_rect())
	check("floats stand in the layout's order, the last in front", frame_a.get_index() < frame_b.get_index() and plugins._front == ["a/one", "b/two"], plugins._front)
	check("the float slot stands over the grips and under the overlay", plugins._slots["hud.float"].get_index() > plugins._grips["hud.left"].get_index() and plugins._slots["hud.float"].get_index() < plugins._slots["hud.overlay"].get_index())
	check("a float's content scrolls inside it", plugins.views["a#1"]._scroll != null and plugins.views["a#1"]._scroll.is_ancestor_of(plugins.views["a#1"]._nodes[0].body))
	check("the float's room is its rectangle less the frame and the title bar", plugins._room_of(plugins.views["a#1"]).x < frame_a.size.x and plugins._room_of(plugins.views["a#1"]).y < frame_a.size.y and plugins._room_of(plugins.views["a#1"]).x > 0.0, plugins._room_of(plugins.views["a#1"]))

	# A press anywhere in a float puts it in front, and sends nothing.
	var behind := frame_a.get_global_rect().position + Vector2(20, 20)
	root.push_input(mouse_button(behind, true))
	root.push_input(mouse_button(behind, false))
	await settle()
	check("a press in a float brings it to the front", plugins._front == ["b/two", "a/one"] and frame_a.get_index() > frame_b.get_index(), plugins._front)
	check("and the order is not saved: no edit", edits.is_empty(), edits)

	# The title bar moves it: the float follows the pointer and one edit is sent.
	var bar: Control = plugins.views["a#1"]._bar
	var from := bar.get_global_rect().get_center()
	var to := from + Vector2(200, 100)
	root.push_input(mouse_button(from, true))
	root.push_input(motion(from + Vector2(20, 10)))
	root.push_input(motion(to))
	check("while the title is dragged the float itself follows the pointer", frame_a.get_global_rect().get_center().is_equal_approx(frame_a.get_global_rect().get_center()) and is_equal_approx(frame_a.position.x, 0.1 * window.x + 200.0), frame_a.position)
	check("the preview and the ghost are left out: the panel is the preview", not plugins._drag_overlay.preview().has_area())
	root.push_input(mouse_button(to, false))
	await settle()
	check("one edit moves the float to the shares it stands at", edits.size() == 1 and edits[0].size() == 1 and is_equal_approx(edits[0][0]["to"]["x"], 0.1 + 200.0 / window.x) and is_equal_approx(edits[0][0]["to"]["y"], 0.2 + 100.0 / window.y) and is_equal_approx(edits[0][0]["to"]["w"], 0.25), edits)
	check("the moved float is last in the layout, so it stands in front after a restart", plugins.panels["floating"].keys() == ["b/two", "a/one"], plugins.panels["floating"].keys())

	# Escape puts a moved float back.
	edits.clear()
	var rect_was := frame_a.get_global_rect()
	from = plugins.views["a#1"]._bar.get_global_rect().get_center()
	root.push_input(mouse_button(from, true))
	root.push_input(motion(from + Vector2(30, 30)))
	root.push_input(motion(from + Vector2(90, 90)))
	var escape := InputEventKey.new()
	escape.keycode = KEY_ESCAPE
	escape.pressed = true
	root.push_input(escape)
	await settle()
	check("Escape puts the float back and sends nothing", edits.is_empty() and frame_a.get_global_rect().is_equal_approx(rect_was), [edits, frame_a.get_global_rect(), rect_was])
	root.push_input(mouse_button(from + Vector2(90, 90), false))
	await settle()

	# The border resizes it: the bottom-right corner follows the pointer.
	var corner: Control = frame_a._handles["se"]
	var at := corner.get_global_rect().get_center()
	root.push_input(mouse_button(at, true))
	root.push_input(motion(at + Vector2(40, 30)))
	check("while a corner is dragged the float grows with it, and nothing is sent yet", frame_a.size.is_equal_approx(rect_was.size + Vector2(40, 30)) and edits.is_empty(), [frame_a.size, rect_was.size])
	check("a resize leaves the room unsent until it ends", plugins._panel_drag)
	root.push_input(mouse_button(at + Vector2(40, 30), false))
	await settle()
	check("one edit sets the new size, at the same corner", edits.size() == 1 and is_equal_approx(edits[0][0]["to"]["w"], (rect_was.size.x + 40.0) / window.x) and is_equal_approx(edits[0][0]["to"]["x"], rect_was.position.x / window.x), edits)
	edits.clear()
	var west: Control = frame_a._handles["w"]
	at = west.get_global_rect().get_center()
	root.push_input(mouse_button(at, true))
	root.push_input(motion(at + Vector2(-5000, 0)))
	check("a side dragged far stops at the window's edge", is_equal_approx(frame_a.position.x, 0.0) and is_equal_approx(frame_a.get_global_rect().end.x, rect_was.end.x + 40.0), [frame_a.position, frame_a.size])
	root.push_input(motion(at + Vector2(5000, 0)))
	check("and dragged the other way stops at the least size, its far side fixed", frame_a.size.x == PanelLayout.FLOAT_MIN.x and is_equal_approx(frame_a.get_global_rect().end.x, rect_was.end.x + 40.0), frame_a.size)
	root.push_input(mouse_button(at + Vector2(5000, 0), false))
	await settle()
	edits.clear()

	# A float dropped on an edge band docks, and leaves the layout's floats.
	var inside_left := Vector2(100.0, 400.0)
	from = plugins.views["b#1"]._bar.get_global_rect().get_center()
	root.push_input(mouse_button(from, true))
	root.push_input(motion(from + Vector2(30, 30)))
	root.push_input(motion(inside_left))
	check("over an edge band the float's drop is a dock", plugins._drag_overlay.hot_edge() == "left")
	root.push_input(mouse_button(inside_left, false))
	await settle()
	check("it docks with one edit and leaves the floats", edits == [[{ "_tag": "Move", "key": "b/two", "to": { "_tag": "Dock", "edge": "left" } }]] and not plugins._frames.has("b/two") and not plugins.panels["floating"].has("b/two"), edits)
	check("the docked panel's frame is back in the edge, without a scroller", plugins.views["b#1"].root.get_parent() == plugins._lists["hud.left"] and not plugins.views["b#1"]._scroll.is_ancestor_of(plugins.views["b#1"]._nodes[0].body))

	# A window too small for a float holds it inside: drawn only, never saved.
	plugins.set_panels({ "edges": {}, "floating": { "a/one": { "x": 0.9, "y": 0.9, "w": 0.5, "h": 0.5 } } })
	await settle()
	var drawn: Rect2 = plugins._frames["a/one"].get_global_rect()
	check("a float that would leave the window is drawn inside it", Rect2(Vector2.ZERO, window).encloses(drawn), [drawn, window])
	check("and its saved rectangle is the one the layout gave", plugins.panels["floating"]["a/one"]["x"] == 0.9, plugins.panels)
	# A closed float releases its holder.
	plugins._close("a#1")
	check("a closed panel's holder goes", not plugins._frames.has("a/one"))
	plugins._open({ "view": "a#2", "slot": "hud.left", "key": "a/one", "title": "One", "closable": false })
	check("a panel that mounts again floats where the layout puts it", plugins._frames.has("a/one"))
	plugins._close("a#2")
	plugins.set_panels(null)
	await settle()
	plugins._open({ "view": "a#1", "slot": "hud.left", "key": "a/one", "title": "One", "closable": false })
	plugins.views["a#1"].apply([
		{ "_tag": "Create", "id": 1, "tag": "text" },
		{ "_tag": "Text", "id": 2, "text": "body One" },
		{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	await settle()


func motion(at: Vector2) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = at
	e.global_position = at
	e.button_mask = MOUSE_BUTTON_MASK_LEFT
	return e


## Presses the left button on `grip`, moves the pointer to screen x `x`, and lets go.
func drag(grip: Control, x: float) -> void:
	var from := grip.get_global_rect().get_center()
	var to := Vector2(x, from.y)
	root.push_input(mouse_button(from, true))
	var motion := InputEventMouseMotion.new()
	motion.position = to
	motion.global_position = to
	motion.button_mask = MOUSE_BUTTON_MASK_LEFT
	root.push_input(motion)
	root.push_input(mouse_button(to, false))
	await settle()


func double_click(grip: Control) -> void:
	var at := grip.get_global_rect().get_center()
	var click := mouse_button(at, true)
	click.double_click = true
	root.push_input(click)
	root.push_input(mouse_button(at, false))
	await settle()


func mouse_button(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	e.position = at
	e.global_position = at
	return e


## Zoom: a card fills the window under the top bar, its terminal takes the
## grid that fits there, and the HUD keeps only the top bar; zoom again and
## the card, its place, the camera and the HUD come back. A card that showed
## its terminal's own grid is held at it after, so the terminal goes back too.
## A font change while zoomed keeps no hold of the zoom's; another client
## sizing the zoomed terminal ends the zoom.
func zoom_tests(terminals: Dictionary) -> void:
	var plugins = canvas.plugins
	var r0: Node2D = canvas.cards["r0"]
	var key: String = Terminals.key_of(r0.record)
	var before: Vector2i = r0.grid()
	var place: Vector2 = canvas.places["r0"].position
	var camera := [canvas.goal_zoom, canvas.goal_pos]
	canvas.run_command("zoom_card", { "_tag": "Card", "address": "r0" })
	await settle()
	var top: float = plugins.top_height()
	var window: Vector2 = canvas.get_viewport_rect().size
	var shown := Rect2(canvas.world_to_screen(r0.position), canvas.world_to_screen(r0.position + r0.size()) - canvas.world_to_screen(r0.position))
	var cell: Vector2 = Cell.cell_px(canvas.font_size) + Cell.PAD
	var zoomed: Vector2i = r0.grid()
	check("zoomed, the card's terminal takes more cols and rows", zoomed.x > before.x and zoomed.y > before.y and r0.held == zoomed, [before, zoomed])
	check("zoomed, the card fills the window under the top bar", top > 0.0 and absf(shown.position.x) < 1.0 and absf(shown.position.y - top) < 1.0 and shown.end.x <= window.x + 0.5 and shown.end.y <= window.y + 0.5 and shown.end.x > window.x - cell.x and shown.end.y > window.y - cell.y, [shown, top, window])
	var hidden: bool = ["hud.left", "hud.right", "hud.bottom"].all(func(n): return not plugins._slots[n].visible) and plugins._grips.values().all(func(g): return not g.visible)
	check("zoomed, the HUD keeps only the top bar", hidden and plugins._slots["hud.top"].visible and "zoomed" in canvas.hud.text, canvas.hud.text)
	check("the zoom keeps no hold of its own", not canvas.held.has(key))
	canvas.set_font_size(canvas.font_size + 1)
	await settle()
	check("a font change while zoomed fits the card again and keeps no hold", not canvas.held.has(key) and r0.grid() == canvas._zoom_grid() and absf(canvas.world_to_screen(r0.position).y - top) < 1.0, [r0.grid(), canvas._zoom_grid()])
	canvas.set_font_size(Cell.FONT_SIZE)
	await settle()
	canvas.run_command("zoom_card", { "_tag": "Card", "address": "r0" })
	await settle()
	check("unzoomed, the card has its grid back, held so its terminal goes back too", r0.grid() == before and canvas.held.get(key) == before, [r0.grid(), canvas.held.get(key)])
	check("unzoomed, the card stands where it stood and the camera too", canvas.places["r0"].position == place and canvas.goal_zoom == camera[0] and canvas.goal_pos == camera[1], [canvas.places["r0"].position, place])
	check("unzoomed, the HUD is back", ["hud.left", "hud.right", "hud.bottom"].all(func(n): return plugins._slots[n].visible) and not ("zoomed" in canvas.hud.text))
	# hc reports sizes in order, but late: the zoom's own size can reach the
	# card after it is back at its grid. That is the card's own resize, not
	# another client's, so the hold stays.
	for grid in [zoomed, before]:
		var late := terminals.duplicate()
		late["r0"] = record("r0", grid.x, grid.y)
		stub.terminals = late
		stub.changed.emit(late)
		await settle()
	check("the zoom's own size, reported after the zoom ended, keeps the hold", r0.held == before and canvas.held.get(key) == before, [r0.held, canvas.held.get(key)])
	# Another client sizes the zoomed terminal: the last to size it wins.
	canvas.run_command("zoom_card", { "_tag": "Card", "address": "r0" })
	await settle()
	var resized := terminals.duplicate()
	resized["r0"] = record("r0", 90, 30)
	stub.terminals = resized
	stub.changed.emit(resized)
	await settle()
	check("another client sizing the zoomed terminal ends the zoom, holding nothing", not plugins.zoomed and r0.grid() == Vector2i(90, 30) and not canvas.held.has(key), [r0.grid(), canvas.held.get(key)])
	stub.terminals = terminals
	stub.changed.emit(terminals)
	canvas._kept.clear()
	await settle()


func edge_layout_tests() -> void:
	var plugins = canvas.plugins
	var words := []
	for i in 60:
		words.append({ "_tag": "Create", "id": 100 + i, "tag": "text" })
		words.append({ "_tag": "Text", "id": 200 + i, "text": "meter %d" % i })
		words.append({ "_tag": "Insert", "parent": 100 + i, "id": 200 + i, "before": null })
		words.append({ "_tag": "Insert", "parent": 1, "id": 100 + i, "before": null })
	plugins._open({ "view": "bar#1", "slot": "hud.top", "key": "bar#1", "title": "bar#1", "closable": false })
	plugins.views["bar#1"].apply([{ "_tag": "Create", "id": 1, "tag": "flow" }, { "_tag": "Insert", "parent": 0, "id": 1, "before": null }] + words)
	plugins._open({ "view": "long#1", "slot": "hud.left", "key": "long#1", "title": "long#1", "closable": false })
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
	# The plugins share the width of the bar, with the status below.
	var top: Rect2 = plugins._lists["hud.top"].get_global_rect()
	var status: Rect2 = canvas.hud.get_global_rect()
	var line: float = canvas.hud.get_theme_font("font").get_height(canvas.hud.get_theme_font_size("font_size"))
	var frame: Control = plugins._slots["hud.top"]
	check("the top bar wraps across its width with the status below", is_equal_approx(top.size.x, status.size.x) and top.end.y <= status.position.y and top.size.y > 1.5 * line, [top, status])
	check("the top bar is as tall as its contents", is_equal_approx(frame.size.y, frame.get_combined_minimum_size().y), frame.size)
	var left: Rect2 = plugins._slots["hud.left"].get_global_rect()
	var right: Rect2 = plugins._slots["hud.right"].get_global_rect()
	var label: Label = plugins.views["long#1"].root.find_children("*", "Label", true, false).filter(func(l): return l.text.begins_with("a row"))[0]
	check("the left list keeps its width, with a wide select in it, and its text wraps to it", is_equal_approx(left.size.x, plugins.EDGE_WIDTH) and label.size.y > 1.5 * line, [left, label.size])
	check("the right list keeps its width", is_equal_approx(right.size.x, plugins.EDGE_WIDTH), right)
	var bottom: Rect2 = plugins._slots["hud.bottom"].get_global_rect()
	check("the side lists stand between the top and bottom bars", left.position.y >= top.end.y and right.position.y >= top.end.y and left.end.y <= bottom.position.y + 1.0, [left, right, top, bottom])
	# A line whose subject runs past the list cuts it, and keeps its figure.
	plugins._open({ "view": "row#1", "slot": "hud.left", "key": "row#1", "title": "row#1", "closable": false })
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
	plugins.views["row#1"].apply([{ "_tag": "Prop", "id": 1, "name": "wrap", "value": true }])
	await settle()
	var row_frame := row.get_global_rect()
	var text_height := subject.get_theme_font("font").get_height(subject.get_theme_font_size("font_size"))
	check("a wrapping line shows its subject and figure within the same width", subject.get_line_count() > 1 and subject.size.y >= 2.0 * text_height and row_frame.encloses(subject.get_global_rect()) and row_frame.encloses(age.get_global_rect()) and row.size.x <= plugins.EDGE_WIDTH + 0.5, [subject.size, age.get_global_rect(), row_frame])
	plugins._close("row#1")
	# Command cells in a flow stand as a grid: one width each, framed, their
	# keys before their text, a long text cut; `keys` taken back makes a plain button.
	plugins._open({ "view": "cells#1", "slot": "hud.bottom", "key": "cells#1", "title": "cells#1", "closable": false })
	var cells := [{ "_tag": "Create", "id": 1, "tag": "flow" }, { "_tag": "Insert", "parent": 0, "id": 1, "before": null }]
	for i in 3:
		cells.append_array([
			{ "_tag": "Create", "id": 10 + i, "tag": "button" },
			{ "_tag": "Prop", "id": 10 + i, "name": "keys", "value": ["p", "ctrl+a x", ""][i] },
			{ "_tag": "Text", "id": 20 + i, "text": ["pin the card", "a command whose text runs far past its cell", "deselect"][i] },
			{ "_tag": "Insert", "parent": 10 + i, "id": 20 + i, "before": null },
			{ "_tag": "Insert", "parent": 1, "id": 10 + i, "before": null },
		])
	plugins.views["cells#1"].apply(cells)
	await settle()
	var buttons: Array = plugins.views["cells#1"].root.find_children("*", "Button", true, false)
	var widths: Array = buttons.map(func(b): return b.size.x)
	check("command cells are one width and framed", buttons.size() == 3 and widths.all(func(w): return is_equal_approx(w, PluginView.COMMAND_WIDTH)) and buttons.all(func(b): return b.theme_type_variation == "HudCommand"), widths)
	var key: Label = buttons[1].find_children("*", "Label", true, false)[0]
	var key_end: float = key.get_global_rect().position.x + key.get_theme_font("font").get_string_size(key.text, HORIZONTAL_ALIGNMENT_LEFT, -1, key.get_theme_font_size("font_size")).x
	check("a cell's keys stand inside it, before its text", key.text == "ctrl+a x" and buttons[1].get_global_rect().encloses(key.get_global_rect()) and buttons[1].get_theme_stylebox("normal").content_margin_left > key_end - buttons[1].get_global_rect().position.x, [key.get_global_rect(), buttons[1].get_global_rect()])
	check("a long cell text is cut, not widening the cell", buttons[1].clip_text and buttons[1].text_overrun_behavior == TextServer.OVERRUN_TRIM_ELLIPSIS)
	check("a cell with no keys starts its text at its padding", is_equal_approx(buttons[2].get_theme_stylebox("normal").content_margin_left, PluginView.COMMAND_ACROSS))
	plugins.views["cells#1"].apply([{ "_tag": "Prop", "id": 10, "name": "keys", "value": null }])
	await settle()
	check("a button whose keys are taken back is plain again", buttons[0].theme_type_variation == "" and buttons[0].find_children("*", "Label", true, false).is_empty() and buttons[0].size.x < PluginView.COMMAND_WIDTH, buttons[0].size)
	plugins._close("cells#1")
	plugins._close("bar#1")
	plugins._close("long#1")
