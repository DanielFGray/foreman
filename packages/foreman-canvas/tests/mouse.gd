## The mouse inside a typing card, end to end on real hc terminals: a click
## starts typing, then a drag selects and Ctrl+Shift+C copies, the wheel
## scrolls the terminal's history (and pans the canvas anywhere else), and a
## program that asks for mouse reporting is told the cell under a click. The
## test starts and removes terminals of its own. Needs a display, hc and
## godotty (scripts/test runs it when all three are there).
extends SceneTree

const Layout := preload("res://src/layout.gd")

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
	var pid := OS.get_process_id()
	var reported := OS.get_user_data_dir().path_join("reported.txt")
	DirAccess.remove_absolute(reported)
	# Rows of "row N" fill the screen and scroll the rows above it into the
	# card's Terminal, which keeps only what scrolls off while it is attached
	# (older history stays in hc). So the rows wait for a line typed into the
	# card: a key reaches the program only through the attach, so the rows
	# always scroll through an attached Terminal, however slow the attach.
	var history := start("canvas-mouse-history-%d" % pid, "stty -echo; read go; seq -f 'row %g' 1 300; sleep 60")
	# Raw mode, mouse reporting on (press and release, SGR coordinates); the
	# first nine bytes read are one press report.
	var tracking := start("canvas-mouse-tracking-%d" % pid,
		"stty raw -echo; printf '\\033[?1000h\\033[?1006h'; head -c 9 > '%s'; sleep 60" % reported)
	var addresses := [history.get("address", ""), tracking.get("address", "")]
	check("test terminals started", "" not in addresses, addresses)

	canvas = load("res://src/canvas.tscn").instantiate()
	stub = Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	await process_frame
	stub.terminals = { addresses[0]: history, addresses[1]: tracking }
	stub.changed.emit(stub.terminals)
	await frames(30)

	await history_card(addresses[0])
	await tracking_card(addresses[1], reported)

	for address in addresses:
		OS.execute("hc", PackedStringArray(["kill", address]))
		OS.execute("hc", PackedStringArray(["rm", address]))
	print("mouse: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func history_card(address: String) -> void:
	var card = await focus(address)
	await click(card, Vector2(0.5, 0.5))
	check("a click starts typing", canvas.typing_card == address and card.typing, canvas.typing_card)
	# Typing re-attaches, which starts a fresh Terminal. Enter releases the
	# rows through that attach; wait until they have drawn and settled.
	var blank := screen_hash(card)
	enter()
	check("the rows scroll through the attached card", await settled(card, blank, 30.0))

	# Selecting: drag along one row, copy with Ctrl+Shift+C.
	DisplayServer.clipboard_set("")
	var before := screen_hash(card)
	var a := cell_point(card, 0, 2)
	var b := cell_point(card, 5, 2)
	push(button(a, true))
	push(motion(b, MOUSE_BUTTON_MASK_LEFT))
	push(motion(b + Vector2(1, 0), MOUSE_BUTTON_MASK_LEFT))
	push(button(b, false))
	await frames(20)
	check("dragging selects", screen_hash(card) != before)
	chord(KEY_C)
	await frames(10)
	var copied := DisplayServer.clipboard_get()
	check("Ctrl+Shift+C copies the selected text", copied.begins_with("row ") and copied.length() >= 5, copied)
	check("selecting kept the card typing", canvas.typing_card == address)

	# The wheel over the typing card scrolls its history, not the canvas.
	var goal: Vector2 = canvas.goal_pos
	before = screen_hash(card)
	for i in 5:
		push(wheel(cell_point(card, 10, 5), MOUSE_BUTTON_WHEEL_UP))
	await frames(20)
	check("the wheel over a typing card scrolls its history", screen_hash(card) != before)
	check("the wheel over a typing card does not pan the canvas", canvas.goal_pos == goal, canvas.goal_pos)
	# Ctrl+wheel still zooms the canvas.
	var zoom: float = canvas.goal_zoom
	var ctrl := wheel(cell_point(card, 10, 5), MOUSE_BUTTON_WHEEL_UP)
	ctrl.ctrl_pressed = true
	push(ctrl)
	await frames(5)
	check("ctrl+wheel over a typing card zooms the canvas", canvas.goal_zoom > zoom, canvas.goal_zoom)
	canvas.fit(Rect2(card.position, card.size()), true)
	await frames(60)

	# Elsewhere the wheel pans the canvas and leaves the terminal alone.
	goal = canvas.goal_pos
	before = screen_hash(card)
	var floor_point := Vector2(root.size) - Vector2(4, 4)
	check("the corner is off the card", not card.over_screen(canvas.screen_to_world(floor_point)))
	push(wheel(floor_point, MOUSE_BUTTON_WHEEL_DOWN))
	await frames(10)
	check("the wheel elsewhere pans the canvas", canvas.goal_pos != goal)
	check("the wheel elsewhere leaves the terminal", screen_hash(card) == before)


func tracking_card(address: String, reported: String) -> void:
	var card = await focus(address)
	await click(card, Vector2(0.5, 0.5))
	check("tracking card types", canvas.typing_card == address, canvas.typing_card)
	await create_timer(0.5).timeout
	# The cell under the pointer; reports count cells from one.
	var cell := Vector2i(7, 4)
	var at := cell_point(card, cell.x, cell.y)
	push(button(at, true))
	push(button(at, false))
	await create_timer(1.0).timeout
	var got := FileAccess.get_file_as_string(reported)
	var want := "\u001b[<0;%d;%dM" % [cell.x + 1, cell.y + 1]
	check("a program that asks for mouse reports gets the cell under a click",
		got == want, got.c_escape() + " vs " + want.c_escape())


## Flies to the card, lets the camera settle, and returns it.
func focus(address: String):
	var card = canvas.cards[address]
	canvas.fit(Rect2(card.position, card.size()), true)
	await frames(60)
	check("card is live", card.is_live(), address)
	return card


## The screen point over the middle of a terminal cell: the texture's pixels
## start TERM_PAD in, and each cell is the render font's, drawn at the sprite's
## scale.
func cell_point(card, col: int, row: int) -> Vector2:
	var texel: Vector2 = (Vector2(Layout.TERM_PAD, Layout.TERM_PAD) + (Vector2(col, row) + Vector2(0.5, 0.5)) * Layout.cell_px(card._font))
	var world: Vector2 = card.position + card._sprite.position + texel * card._sprite.scale
	return (world - canvas.pos) * canvas.zoom + Vector2(root.size) * 0.5


func click(card, fraction: Vector2) -> void:
	var world: Vector2 = card.position + card.frame_size() * fraction
	var at: Vector2 = (world - canvas.pos) * canvas.zoom + Vector2(root.size) * 0.5
	push(button(at, true))
	push(button(at, false))
	await frames(60)


func screen_hash(card) -> int:
	return card._viewport.get_texture().get_image().get_data().hex_encode().hash()


func push(event: InputEvent) -> void:
	root.push_input(event)


func enter() -> void:
	for down in [true, false]:
		var e := InputEventKey.new()
		e.keycode = KEY_ENTER
		e.physical_keycode = KEY_ENTER
		e.pressed = down
		push(e)


## Whether the card's screen moved off `from` and then held still for 30
## frames, within `limit` seconds.
func settled(card, from: int, limit: float) -> bool:
	var end := Time.get_ticks_msec() + int(limit * 1000.0)
	var last := from
	var still := 0
	while Time.get_ticks_msec() < end:
		await process_frame
		var now := screen_hash(card)
		still = still + 1 if now == last else 0
		last = now
		if now != from and still >= 30:
			return true
	return false


func chord(code: Key) -> void:
	for down in [true, false]:
		var e := InputEventKey.new()
		e.keycode = code
		e.physical_keycode = code
		e.ctrl_pressed = true
		e.shift_pressed = true
		e.pressed = down
		push(e)


func button(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	e.button_mask = MOUSE_BUTTON_MASK_LEFT if down else 0
	return e


func motion(at: Vector2, mask: int) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = at
	e.global_position = at
	e.button_mask = mask
	return e


func wheel(at: Vector2, index: MouseButton) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = index
	e.pressed = true
	e.factor = 1.0
	return e


func start(name: String, script: String) -> Dictionary:
	var out := []
	OS.execute("hc", PackedStringArray(["run", "--bg", "--json", "--no-parent", "--name", name, "--", "sh", "-c", script]), out)
	var got := []
	OS.execute("hc", PackedStringArray(["get", name, "--json"]), got)
	var parsed = JSON.parse_string(got[0] if got.size() > 0 else "")
	return parsed if typeof(parsed) == TYPE_DICTIONARY else {}


func frames(n: int) -> void:
	for i in n:
		await process_frame
	canvas.rest_camera()


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
