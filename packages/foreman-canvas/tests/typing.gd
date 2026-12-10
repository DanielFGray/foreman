## Types into a real hc terminal through the canvas, end to end: a click on
## the card's screen, keys through the viewport, and the program inside reads
## them. The test starts and removes a terminal of its own. Needs a display,
## hc and godotty (scripts/test runs it when all three are there).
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
	var out := OS.get_user_data_dir().path_join("typed.txt")
	DirAccess.remove_absolute(out)
	var name := "canvas-typing-test-%d" % OS.get_process_id()
	var started := []
	OS.execute("hc", PackedStringArray(["run", "--bg", "--json", "--no-parent", "--name", name, "--",
		"sh", "-c", "head -n 1 > '%s'; sleep 30" % out]), started)
	var record := hc_get(name)
	var address: String = record.get("address", "")
	check("test terminal started", address != "", started)

	canvas = load("res://src/canvas.tscn").instantiate()
	# A prefixed binding for the CRT look, to show it works while the card types.
	canvas.keys_file = OS.get_user_data_dir().path_join("typing-keys.json")
	var keys := FileAccess.open(canvas.keys_file, FileAccess.WRITE)
	keys.store_string(JSON.stringify({ "crt": "<prefix> c" }))
	keys.close()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	await process_frame
	stub.terminals = { address: record }
	stub.changed.emit(stub.terminals)
	await frames(30)
	var card = canvas.cards[address]
	canvas.fit(Rect2(card.position, card.size()), true)
	await frames(60)
	check("card is live", card.is_live())

	var screen_point: Vector2 = (card.position + card.size() * 0.5 - canvas.pos) * canvas.zoom + Vector2(root.size) * 0.5
	root.push_input(_click(screen_point, true))
	root.push_input(_click(screen_point, false))
	await frames(90)
	check("click starts typing", canvas.typing_card == address and card.typing, canvas.typing_card)

	for ch in "hi f":
		_press(OS.find_keycode_from_string(ch) if ch != " " else KEY_SPACE, ch.unicode_at(0))
	# The prefix and a prefixed key are the canvas's; the prefix twice is the
	# terminal's own Ctrl+A.
	_press(KEY_A, 0, true)
	_press(KEY_C, 0)
	check("a prefixed key works while the card types", canvas.crt and canvas.typing_card == address)
	_press(KEY_A, 0, true)
	_press(KEY_A, 0, true)
	_press(KEY_ENTER, 0)
	for i in 600:
		if FileAccess.get_file_as_string(out).ends_with("\n"):
			break
		await process_frame
	check("the program read the keys, and a real Ctrl+A from the prefix twice, and no C", FileAccess.get_file_as_string(out) == "hi f\u0001\n", FileAccess.get_file_as_string(out).to_utf8_buffer())
	check("typing did not resize the terminal", Vector2i(hc_get(name).get("cols", 0), hc_get(name).get("rows", 0)) == Vector2i(record["cols"], record["rows"]))

	var stop := InputEventKey.new()
	stop.keycode = KEY_ESCAPE
	stop.shift_pressed = true
	stop.pressed = true
	root.push_input(stop)
	await frames(30)
	check("shift+esc stops typing", canvas.typing_card == "" and not card.typing)
	check("card still watches", card.is_live())

	OS.execute("hc", PackedStringArray(["kill", address]))
	OS.execute("hc", PackedStringArray(["rm", address]))
	print("typing: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func hc_get(name: String) -> Dictionary:
	var out := []
	OS.execute("hc", PackedStringArray(["get", name, "--json"]), out)
	var parsed = JSON.parse_string(out[0] if out.size() > 0 else "")
	return parsed if typeof(parsed) == TYPE_DICTIONARY else {}


func _press(code: Key, unicode: int, ctrl := false) -> void:
	for down in [true, false]:
		var e := InputEventKey.new()
		e.keycode = code
		e.physical_keycode = code
		e.ctrl_pressed = ctrl
		e.unicode = unicode if down else 0
		e.pressed = down
		root.push_input(e)


func _click(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	return e


func frames(n: int) -> void:
	for i in n:
		await process_frame
	canvas.rest_camera()


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
