## Drives the canvas with real input events through the viewport, over stub
## terminals, and checks what the operator would see. Needs a display
## (scripts/test runs it under xvfb-run). The canvas has no foreman to talk to
## (its Ui node has no url), so a drag's places stay in `canvas.spots`.
extends SceneTree

const Bands := preload("res://src/bands.gd")
const Cell := preload("res://src/cell.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const Keymap := preload("res://src/keymap.gd")
const Terminals := preload("res://src/terminals.gd")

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
	# The operator's own keys.json stays out of the test.
	canvas.keys_file = OS.get_user_data_dir().path_join("keys.json")
	DirAccess.remove_absolute(canvas.keys_file)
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

	await hud_wheel_tests()
	await settle()
	wasd_tests()

	# Fit everything, then drag a title bar.
	canvas.fit(canvas._all_bounds(), true)
	await settle()
	var card = canvas.cards["s0"]
	var title_screen: Vector2 = world_to_screen(card.position + Vector2(200, Cell.TITLE_H * 0.5))
	var before: Vector2 = card.position
	send(button(title_screen, true))
	send(motion(title_screen + Vector2(120, 80), Vector2(120, 80)))
	send(button(title_screen + Vector2(120, 80), false))
	await settle()
	var moved_by: Vector2 = (card.position - before) * canvas.zoom
	# The card lands on the grid, so it moves to the nearest grid line, not by
	# exactly the pointer's distance.
	check("title drag moves the card", moved_by.length() > 2.0, moved_by)
	check("the dragged card lands on the grid", canvas.spots["terminals"]["s0@0"] == canvas.spots["terminals"]["s0@0"].round(), canvas.spots)
	var key := "s0@0"
	check("the drag is a place offset from the project's origin", canvas.spots["terminals"].has(key) and canvas.spots["projects"].has("demo"), canvas.spots)
	check("a place is whole numbers, as foreman keeps it", canvas.spots["terminals"][key] == canvas.spots["terminals"][key].round(), canvas.spots)

	# Drag the card far up and left of its project: the box grows to wrap it, and
	# the other cards stay where they are.
	var others_before: Vector2 = canvas.cards["s1"].position
	drag(world_to_screen(card.position + Vector2(200, Cell.TITLE_H * 0.5)), Vector2(-700, -500))
	await settle()
	var box: Rect2 = canvas.project_boxes[0]["rect"]
	check("the box wraps a card dragged out of it", box.encloses(Rect2(card.position, card.size())), [box, card.position])
	check("the box's header is above the topmost card", box.position.y <= card.position.y - FloorPlan.PROJECT_HEADER + 0.5, [box, card.position])
	check("the other cards do not move with it", canvas.cards["s1"].position == others_before, canvas.cards["s1"].position)
	var boxes_hold_all := true
	for address in canvas.cards:
		boxes_hold_all = boxes_hold_all and box.encloses(Rect2(canvas.cards[address].position, canvas.cards[address].size()))
	check("every card of the project is in the box", boxes_hold_all)

	# Drag the project's header: the box and every card move together.
	var card_before: Vector2 = card.position
	var box_before: Rect2 = canvas.project_boxes[0]["rect"]
	var rest_before := {}
	for address in canvas.cards:
		rest_before[address] = canvas.cards[address].position
	var header_at: Vector2 = world_to_screen(box_before.position + Vector2(300, 60))
	drag(header_at, Vector2(160, 90))
	await settle()
	# The box lands on the grid, so it moves by the grid line nearest the
	# pointer, not by exactly the pointer's distance.
	var shift: Vector2 = canvas.project_boxes[0]["rect"].position - box_before.position
	var together := true
	for address in canvas.cards:
		together = together and (canvas.cards[address].position - rest_before[address]).distance_to(shift) < 2.0
	check("a header drag moves every card of the project", together, canvas.cards["s1"].position - rest_before["s1"])
	check("a header drag moves the box with them", (canvas.project_boxes[0]["rect"].position - box_before.position).distance_to(shift) < 2.0, canvas.project_boxes[0]["rect"])
	check("a header drag keeps each card's offset", (card.position - card_before).distance_to(shift) < 2.0)
	check("the dragged box lands on the grid", canvas.spots["projects"]["demo"] == canvas.spots["projects"]["demo"].round(), canvas.spots)

	# Tidy: the button in the header forgets the places and the cards flow again.
	# The header may stand under the top bar after the drags; bring the button to the free rect's centre.
	var tidy_button := FloorPlan.tidy_rect(canvas.project_boxes[0]["rect"]).get_center()
	canvas.pan_to_point(tidy_button.x, tidy_button.y)
	canvas.rest_camera()
	await settle()
	var tidy_at: Vector2 = world_to_screen(tidy_button)
	send(button(tidy_at, true))
	send(button(tidy_at, false))
	await settle()
	check("the Tidy button forgets the project's places", canvas.spots["projects"].is_empty() and canvas.spots["terminals"].is_empty(), canvas.spots)
	var flowed: Dictionary = FloorPlan.arrange(canvas.feed.terminals, Cell.sizes_of(canvas.feed.terminals, canvas.font_size))["cards"]
	check("Tidy puts the cards back in rows", canvas.cards["s0"].position == flowed["s0"].position and canvas.cards["s2"].position == flowed["s2"].position, canvas.cards["s0"].position)
	check("a tidy project shows no Tidy button", not canvas._is_placed("demo"))

	# T tidies every project.
	drag(world_to_screen(canvas.cards["s0"].position + Vector2(200, Cell.TITLE_H * 0.5)), Vector2(90, 90))
	await settle()
	check("a drag places the project again", canvas._is_placed("demo"))
	var t := InputEventKey.new()
	t.keycode = KEY_T
	t.pressed = true
	send(t)
	await settle()
	check("T tidies every project", canvas.spots["projects"].is_empty() and canvas.spots["terminals"].is_empty(), canvas.spots)

	# A click on a title bar that does not move places nothing.
	var click_at: Vector2 = world_to_screen(canvas.cards["s1"].position + Vector2(200, Cell.TITLE_H * 0.5))
	send(button(click_at, true))
	send(button(click_at, false))
	await settle()
	check("a click on a title bar places nothing", canvas.spots["projects"].is_empty(), canvas.spots)

	# foreman's FloorLayout, as the stream delivers it, places the cards.
	canvas._on_layout({ "order": [], "canvas": { "projects": { "demo": { "x": 5000, "y": 4000 } }, "terminals": { "s1@0": { "x": 10, "y": 300 } } } })
	await settle()
	check("a FloorLayout value places the project", canvas.project_boxes[0]["origin"] == Vector2(5000, 4000), canvas.project_boxes[0])
	check("and its card at the offset from the origin", canvas.cards["s1"].position == Vector2(5010, 4300), canvas.cards["s1"].position)
	canvas._on_layout({ "order": [] })
	await settle()
	check("a FloorLayout value with no canvas places nothing", canvas.spots["projects"].is_empty())

	# The strip's keys act on the selected card's column and save the strip.
	var strip_before: Array = canvas.strips["demo"].duplicate(true)
	var mover: String = strip_before[0]["cards"][0]
	canvas.select(mover)
	tap(KEY_RIGHT, false, true)
	await settle()
	check("Shift+Right moves the selected card's column right", canvas.strips["demo"][1]["cards"] == strip_before[0]["cards"] and canvas.strips["demo"][0]["cards"] == strip_before[1]["cards"], canvas.strips)
	check("and saves the strip", canvas.spots["strips"]["demo"].size() == strip_before.size(), canvas.spots)
	check("its cards follow the strip", canvas.places[mover].position.x > canvas.places[strip_before[1]["cards"][0]].position.x)
	tap(KEY_COMMA)
	await settle()
	check("Comma takes a lone card into the column on its left", canvas.strips["demo"][0]["cards"] == [strip_before[1]["cards"][0], mover], canvas.strips)
	tap(KEY_PERIOD)
	await settle()
	check("Period puts it out into a column of its own", canvas.strips["demo"][1]["cards"] == [mover], canvas.strips)
	tap(KEY_V)
	await settle()
	check("V floats it out of the strip", canvas.spots["terminals"].has(Terminals.key_of(canvas.cards[mover].record)) and not canvas.strips["demo"].any(func(c): return c["cards"].has(mover)), canvas.strips)
	tap(KEY_V)
	await settle()
	check("V again puts it back in the strip", canvas.spots["terminals"].is_empty() and canvas.strips["demo"].any(func(c): return c["cards"].has(mover)), canvas.strips)
	# R and M set the column's width, and the card is held at that share of the window.
	var grid_before: Vector2i = canvas.cards[mover].grid()
	tap(KEY_R)
	await settle()
	var column_of_mover: Dictionary = canvas.strips["demo"].filter(func(c): return c["cards"].has(mover))[0]
	check("R sets the column to a third of the window", column_of_mover["width"] == "1/3", canvas.strips)
	check("and holds the card at that width", canvas.cards[mover].held != Vector2i.ZERO and canvas.cards[mover].held.x < canvas._grid_cap().x / 2, [canvas.cards[mover].held, canvas._grid_cap()])
	tap(KEY_M)
	await settle()
	check("M gives it the whole window", canvas.cards[mover].held.x == canvas._grid_cap().x, [canvas.cards[mover].held, canvas._grid_cap()])
	tap(KEY_M)
	await settle()
	check("M again lets the card go back to its own grid", canvas.cards[mover].held == Vector2i.ZERO and canvas.cards[mover].grid() == grid_before, canvas.cards[mover].held)
	# A new terminal opens right of the selected card's column.
	var grown: Dictionary = canvas.feed.terminals.duplicate()
	grown["s8"] = { "address": "s8", "cols": 80, "rows": 24, "cwd": "/w/demo" }
	stub.terminals = grown
	stub.changed.emit(grown)
	await settle()
	var after: Array = canvas.strips["demo"].map(func(c): return c["cards"])
	check("a new terminal opens right of the selected card's column", after.find(["s8"]) == after.find(after.filter(func(c): return c.has(mover))[0]) + 1, after)
	# A terminal back with a column in the saved strip keeps its place.
	var listed: Array = canvas.strips["demo"].map(func(c): return c["cards"])
	var s8_at := listed.find(["s8"])
	var elsewhere: Array = listed.filter(func(c): return not c.has("s8") and listed.find(c) != s8_at - 1)
	canvas.select(elsewhere[-1][0])
	var saved_before: Array = canvas.spots["strips"]["demo"].duplicate(true)
	var back: Dictionary = grown["s8"]
	grown.erase("s8")
	stub.terminals = grown
	stub.changed.emit(grown)
	await settle()
	grown["s8"] = back
	stub.terminals = grown
	stub.changed.emit(grown)
	await settle()
	check("a terminal whose card comes back keeps its saved column", canvas.spots["strips"]["demo"] == saved_before, [canvas.spots["strips"]["demo"], saved_before])
	# A new terminal of another project leaves this strip alone.
	grown["o9"] = { "address": "o9", "cols": 80, "rows": 24, "cwd": "/w/other" }
	stub.terminals = grown
	stub.changed.emit(grown)
	await settle()
	check("a new terminal of another project saves no strip", canvas.spots["strips"]["demo"] == saved_before and not canvas.spots["strips"].has("other"), canvas.spots["strips"])
	# Another client resizing a card whose column has a width wins: the width goes.
	canvas.select(mover)
	tap(KEY_R)
	await settle()
	check("R set a width again", canvas.cards[mover].held != Vector2i.ZERO)
	var resized: Dictionary = grown[mover].duplicate()
	resized["cols"] = 101
	grown[mover] = resized
	stub.terminals = grown
	stub.changed.emit(grown)
	await settle()
	var mover_column: Dictionary = canvas.strips["demo"].filter(func(c): return c["cards"].has(mover))[0]
	check("another client's resize takes the column's width away", mover_column["width"] == "" and canvas.cards[mover].held == Vector2i.ZERO and canvas.cards[mover].grid().x == 101, [mover_column, canvas.cards[mover].held])
	grown.erase("s8")
	grown.erase("o9")
	stub.terminals = grown
	stub.changed.emit(grown)
	canvas._on_layout({ "order": [] })
	await settle()
	canvas.fit(canvas._all_bounds(), true)
	await settle()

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

	await plugin_tests()
	await keymap_tests()

	print("input: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func wasd_tests() -> void:
	var start: Vector2 = canvas.camera.position
	send(key(KEY_W, true))
	canvas._process(0.1)
	var first: Vector2 = canvas.camera.position - start
	canvas._process(0.1)
	check("holding W pans up each frame", first.y < 0.0 and absf(first.x) < 0.01 and (canvas.camera.position - start).distance_to(first * 2.0) < 0.01, canvas.camera.position - start)
	send(key(KEY_D, true))
	start = canvas.camera.position
	canvas._process(0.1)
	var diagonal: Vector2 = canvas.camera.position - start
	check("holding W and D pans diagonally at the same speed", diagonal.x > 0.0 and is_equal_approx(diagonal.x, -diagonal.y) and is_equal_approx(first.length(), diagonal.length()), diagonal)
	send(key(KEY_W, false))
	send(key(KEY_D, false))
	start = canvas.pos
	canvas._process(0.1)
	check("releasing both pan keys stops the camera", canvas.pos.is_equal_approx(start), canvas.pos - start)

	var at_zoom: float = canvas.zoom
	canvas._zoom_at(2.0, Vector2(root.size) * 0.5)
	canvas.rest_camera()
	start = canvas.camera.position
	send(key(KEY_S, true))
	canvas._process(0.1)
	send(key(KEY_S, false))
	check("S pans down at the same speed in screen pixels after zooming", first.y < 0.0 and absf((canvas.camera.position.y - start.y) * canvas.zoom + first.y * at_zoom) < 0.01, canvas.camera.position - start)

	start = canvas.pos
	send(key(KEY_A, true))
	canvas.type_into("s0")
	canvas._process(0.1)
	send(key(KEY_A, false))
	send(key(KEY_W, true, false, "w"))
	canvas._process(0.1)
	send(key(KEY_W, false))
	canvas.type_into("")
	check("taking the keyboard into a terminal stops and prevents panning", canvas.pos.is_equal_approx(start), canvas.pos - start)


func hud_wheel_tests() -> void:
	var plugins = canvas.plugins
	var slot: ScrollContainer = plugins._slots["hud.left"]
	var patch := [
		{ "_tag": "Create", "id": 1, "tag": "button" },
		{ "_tag": "Text", "id": 2, "text": "HUD wheel target" },
		{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	]
	for name in ["hud.left", "hud.right", "hud.bottom", "hud.top", "hud.overlay"]:
		plugins._open({ "view": "wheel#1", "slot": name, "key": "wheel#1", "title": "wheel#1", "closable": false })
		var view = plugins.views["wheel#1"]
		view.apply(patch)
		await settle()
		var point: Vector2 = view._nodes[1].control.get_global_rect().get_center()
		var zoom_before: float = canvas.goal_zoom
		send(wheel(point, MOUSE_BUTTON_WHEEL_UP, true))
		check("%s consumes Ctrl+wheel without overflow" % name, is_equal_approx(canvas.goal_zoom, zoom_before))
		plugins._close("wheel#1")

	plugins._open({ "view": "wheel#1", "slot": "hud.left", "key": "wheel#1", "title": "wheel#1", "closable": false })
	var tall = plugins.views["wheel#1"]
	tall.apply(patch)
	tall.root.custom_minimum_size.y = float(root.size.y) * 2.0
	await settle()
	var point: Vector2 = tall._nodes[1].control.get_global_rect().get_center()
	var position_before: Vector2 = canvas.pos
	send(wheel(point, MOUSE_BUTTON_WHEEL_DOWN))
	await settle()
	check("wheel over a panel with overflow scrolls its slot", slot.scroll_vertical > 0)
	check("wheel over a scrolling HUD panel leaves the floor still", canvas.pos.is_equal_approx(position_before))
	plugins._close("wheel#1")
	await settle()
	var zoom_before: float = canvas.goal_zoom
	send(wheel(slot.get_global_rect().get_center(), MOUSE_BUTTON_WHEEL_UP, true))
	check("Ctrl+wheel over an empty edge slot zooms the floor", canvas.goal_zoom > zoom_before)


## What a plugin's views see of the operator's keys and of the floor: a key
## binding fires, an input with the keyboard takes the letters (a canvas
## shortcut such as T does not run), Escape and the open chord still reach the
## bindings while the input has the keyboard, and a card that is typing keeps
## every key. The canvas also tells the plugin host its floor, and flies to a
## point a plugin names.
func plugin_tests() -> void:
	var plugins = canvas.plugins
	var pressed := []
	plugins._open({ "view": "p#1", "slot": "hud.overlay", "key": "p#1", "title": "p#1", "closable": false })
	var view = plugins.views["p#1"]
	view.event.connect(func(_v, n, name, _payload): pressed.append([n, name]))
	view.apply([
		{ "_tag": "Create", "id": 1, "tag": "key" },
		{ "_tag": "Prop", "id": 1, "name": "chord", "value": "ctrl+k" },
		{ "_tag": "Listen", "id": 1, "events": ["press"] },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	await settle()
	check("a view of only key bindings shows nothing", not view.root.visible)
	send(key(KEY_K, true))
	await settle()
	check("a bare K is not the chord", pressed.is_empty(), pressed)
	send(key(KEY_K, true, true))
	await settle()
	check("Ctrl+K fires its binding", pressed == [[1, "press"]], pressed)
	check("the canvas does not also act on a chord a binding took", canvas.typing_card == "")

	# The panel opens: an escape binding, and an input that takes the keyboard.
	pressed.clear()
	view.apply([
		{ "_tag": "Create", "id": 2, "tag": "panel" },
		{ "_tag": "Create", "id": 3, "tag": "key" },
		{ "_tag": "Prop", "id": 3, "name": "chord", "value": "escape" },
		{ "_tag": "Listen", "id": 3, "events": ["press"] },
		{ "_tag": "Create", "id": 4, "tag": "input" },
		{ "_tag": "Prop", "id": 4, "name": "autofocus", "value": true },
		{ "_tag": "Listen", "id": 4, "events": ["change"] },
		{ "_tag": "Insert", "parent": 2, "id": 3, "before": null },
		{ "_tag": "Insert", "parent": 2, "id": 4, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 2, "before": null },
	])
	await settle()
	var edit: LineEdit = view._nodes[4].control
	check("the panel shows", view.root.visible)
	check("an autofocus input takes the keyboard when it appears", root.gui_get_focus_owner() == edit, root.gui_get_focus_owner())
	var crt_before: bool = canvas.crt
	send(key(KEY_C, true, false, "c"))
	await settle()
	check("a letter goes into the input", edit.text == "c", edit.text)
	check("and not to the canvas's own key (C toggles the CRT look)", canvas.crt == crt_before and pressed == [[4, "change"]], pressed)
	var at: Vector2 = canvas.pos
	send(key(KEY_A, true, false, "a"))
	canvas._process(0.1)
	send(key(KEY_A, false))
	await settle()
	check("a focused field types A without panning the floor", edit.text == "ca" and canvas.pos.is_equal_approx(at) and pressed == [[4, "change"], [4, "change"]], [edit.text, canvas.pos - at, pressed])
	pressed.clear()
	send(key(KEY_ESCAPE, true))
	await settle()
	check("Escape reaches its binding while the input has the keyboard", pressed == [[3, "press"]], pressed)
	pressed.clear()
	send(key(KEY_K, true, true))
	await settle()
	check("the open chord reaches its binding while the input has the keyboard", pressed == [[1, "press"]], pressed)

	# A card that is typing keeps every key.
	view.apply([{ "_tag": "Remove", "id": 2 }])
	await settle()
	check("removing the panel hides the view again", not view.root.visible)
	pressed.clear()
	canvas.type_into("s1")
	send(key(KEY_K, true, true))
	await settle()
	check("a typing card keeps Ctrl+K", pressed.is_empty(), pressed)
	canvas.type_into("")

	# The floor: the host is told the projects' boxes and the cards.
	canvas._relayout(canvas.feed.terminals)
	var floor: Dictionary = plugins._floor
	check("the canvas keeps the floor for the host", floor["projects"].size() == 1 and floor["projects"][0]["name"] == "demo", floor)
	var addresses: Array = floor["cards"].map(func(c): return c["address"])
	addresses.sort()
	check("every card is in it, with its project and a rectangle", addresses == ["s0", "s1", "s2", "s9"] and floor["cards"][0]["project"] == "demo" and floor["cards"][0]["rect"]["w"] > 0.0, floor)
	check("and the camera", plugins._camera["view"]["w"] > 0.0 and plugins._camera["zoom"] == canvas.zoom, plugins._camera)

	# A plugin's PanToPoint flies the camera over a point, at the zoom it has.
	var zoom_then: float = canvas.goal_zoom
	plugins.apply({ "_tag": "Command", "command": { "_tag": "PanToPoint", "x": 1234.0, "y": 567.0 } })
	await settle()
	check("PanToPoint stands the point at the free rect's centre", canvas.world_to_screen(Vector2(1234, 567)).distance_to(canvas.free_rect().get_center()) < 1.5, canvas.world_to_screen(Vector2(1234, 567)))
	check("PanToPoint leaves the zoom alone", is_equal_approx(canvas.goal_zoom, zoom_then))


## The keymap end to end: the prefix, bare and prefixed bindings with and
## without a typing card, the file's bad entries on screen, the pending wait
## and its timeout, and a plugin's chord rebound.
func keymap_tests() -> void:
	write_keys({ "crt": "<prefix> c", "bogus": "a", "pin": "<prefix> <prefix> p", "plugin:q:ctrl+j": "<prefix> j" })
	canvas.load_keys()
	check("each bad entry of keys.json is reported", canvas.keys_errors.size() == 2, canvas.keys_errors)
	canvas._update_hud()
	check("on screen, as notes", canvas.notes.text.contains("bogus: no such action") and canvas.notes.text.contains("pin: "), canvas.notes.text)
	check("and the action keeps its default", Keymap.resolve(canvas.keymap, false, key(KEY_P, true), false)["action"] == "pin")
	check("a prefixed key shows its prefix in the published table", Keymap.published(canvas.keymap).any(func(a): return a["name"] == "crt" and a["keys"] == ["ctrl+a c"]), str(Keymap.published(canvas.keymap)))

	# Not typing: the bare key is no longer C; the prefix then C is.
	var crt: bool = canvas.crt
	tap(KEY_C)
	check("the old bare key does nothing once rebound", canvas.crt == crt)
	tap(KEY_A, true)
	canvas._update_hud()
	check("the prefix waits, and the HUD says so", canvas.prefix_pending and canvas.hud.text.contains("ctrl+a …"), canvas.hud.text)
	tap(KEY_C)
	check("the prefixed key runs the action and ends the wait", canvas.crt != crt and not canvas.prefix_pending)
	tap(KEY_A, true)
	tap(KEY_C)
	check("so does the next one", canvas.crt == crt)

	# The wait ends by itself, and a key the prefix has nothing for is swallowed.
	tap(KEY_A, true)
	canvas._prefix_since -= Keymap.TIMEOUT_MS
	await process_frame
	check("a pending prefix times out", not canvas.prefix_pending)
	tap(KEY_C)
	check("and its key is then nothing", canvas.crt == crt)
	var zoom: float = canvas.goal_zoom
	tap(KEY_A, true)
	tap(KEY_EQUAL)
	check("a key with no prefixed binding is swallowed, and ends the wait", canvas.goal_zoom == zoom and not canvas.prefix_pending)
	tap(KEY_EQUAL)
	check("the bare key zooms while nothing types", canvas.goal_zoom > zoom, canvas.goal_zoom)
	canvas._zoom_at(zoom / canvas.goal_zoom, Vector2(800, 500))

	# Typing: a prefixed binding works, a bare one is the terminal's.
	canvas.type_into("s1")
	zoom = canvas.goal_zoom
	tap(KEY_EQUAL)
	check("a bare binding does not work while a card types", canvas.goal_zoom == zoom and canvas.typing_card == "s1")
	tap(KEY_A, true)
	tap(KEY_C)
	check("a prefixed binding does", canvas.crt != crt and canvas.typing_card == "s1" and not canvas.prefix_pending)
	canvas.crt = crt
	tap(KEY_A, true)
	tap(KEY_A, true)
	check("the prefix twice is for the terminal, and ends the wait", canvas.typing_card == "s1" and not canvas.prefix_pending and canvas.crt == crt)
	var font: int = canvas.font_size
	tap(KEY_EQUAL, true)
	check("the font keys work while a card types", canvas.font_size > font and canvas.typing_card == "s1", canvas.font_size)
	tap(KEY_0, true)
	check("and Ctrl+0 resets it", canvas.font_size == Cell.FONT_SIZE)
	tap(KEY_ESCAPE, false, true)
	check("Shift+Esc stops typing", canvas.typing_card == "")

	# A font change keeps each card's size and changes its rows and columns,
	# and the terminal is asked for the new grid (the card holds it).
	var card = canvas.cards["s0"]
	var size_before: Vector2 = card.size()
	var grid_before: Vector2i = card.grid()
	canvas.set_font_size(Cell.FONT_SIZE + 6)
	await settle()
	check("a larger font fits fewer columns and rows", card.grid().x < grid_before.x and card.grid().y < grid_before.y, [card.grid(), grid_before])
	check("a larger font keeps the card within its size", card.size().x <= size_before.x and card.size().y <= size_before.y, [card.size(), size_before])
	check("the card holds the new grid, so the terminal is resized to it", card.held == card.grid(), [card.held, card.grid()])
	canvas.set_font_size(Cell.FONT_SIZE)
	await settle()
	check("the font back again returns the card's size", card.size() == size_before and card.grid() == grid_before, [card.size(), card.grid()])
	check("and the terminal's own grid is no longer held", card.held == Vector2i.ZERO, card.held)
	canvas.set_font_size(Bands.FONT_MAX)
	await settle()
	check("at the largest font no card is larger than it was", canvas.cards.values().all(func(c): return c.size().x <= size_before.x and c.size().y <= size_before.y), card.size())
	canvas.set_font_size(Cell.FONT_SIZE)
	await settle()

	# A plugin's chord is rebindable: keys.json named it before the view opened.
	var fired := []
	canvas.plugins._open({ "view": "q#1", "slot": "hud.overlay", "key": "q#1", "title": "q#1", "closable": false })
	var view = canvas.plugins.views["q#1"]
	view.event.connect(func(_v, n, name, _payload): fired.append([n, name]))
	view.apply([
		{ "_tag": "Create", "id": 1, "tag": "key" },
		{ "_tag": "Prop", "id": 1, "name": "chord", "value": "ctrl+j" },
		{ "_tag": "Listen", "id": 1, "events": ["press"] },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	])
	check("a plugin's chord is an action of the keymap", canvas.keymap["actions"].any(func(a): return a["name"] == "plugin:q:ctrl+j"))
	tap(KEY_J, true)
	check("the chord it asked for is not bound once keys.json moved it", fired.is_empty(), fired)
	canvas.type_into("s1")
	tap(KEY_A, true)
	tap(KEY_J)
	check("its prefixed key fires it, even while a card types", fired == [[1, "press"]], fired)
	canvas.type_into("")
	view.apply([{ "_tag": "Remove", "id": 1 }])
	check("closing the binding takes the action away", not canvas.keymap["actions"].any(func(a): return a["name"] == "plugin:q:ctrl+j"))

	# An unreadable file is one line, and the defaults rule.
	var out := FileAccess.open(canvas.keys_file, FileAccess.WRITE)
	out.store_string("{ not json")
	out.close()
	canvas.load_keys()
	check("a file that is not JSON is reported", canvas.keys_errors.size() == 1 and canvas.keys_errors[0].begins_with("keys.json: not JSON"), canvas.keys_errors)
	check("and every default holds", Keymap.resolve(canvas.keymap, false, key(KEY_C, true), false)["action"] == "crt")
	DirAccess.remove_absolute(canvas.keys_file)
	canvas.load_keys()
	check("no file is no error", canvas.keys_errors.is_empty())


func write_keys(bindings: Dictionary) -> void:
	var out := FileAccess.open(canvas.keys_file, FileAccess.WRITE)
	out.store_string(JSON.stringify(bindings))
	out.close()


## A key pressed and released.
func tap(code: Key, ctrl := false, shift := false) -> void:
	for down in [true, false]:
		var e := key(code, down, ctrl)
		e.shift_pressed = shift
		send(e)


## A key press (or release) of `code`, with Ctrl and the character it types.
func key(code: Key, down: bool, ctrl := false, text := "") -> InputEventKey:
	var e := InputEventKey.new()
	e.keycode = code
	e.physical_keycode = code
	e.pressed = down
	e.ctrl_pressed = ctrl
	if text != "":
		e.unicode = text.unicode_at(0)
	return e


## A press at `from`, a move by `by` in one step, and the release.
func drag(from: Vector2, by: Vector2) -> void:
	send(button(from, true))
	send(motion(from + by, by))
	send(button(from + by, false))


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
	return canvas.world_to_screen(p)


func settle() -> void:
	# Camera easing uses fixed steps. Card slides run on the scene tree's
	# animation clock and must finish before the next hit test.
	canvas.rest_camera()
	while not get_processed_tweens().is_empty():
		await process_frame
	await RenderingServer.frame_post_draw
	await process_frame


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
