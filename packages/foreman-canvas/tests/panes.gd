## Resizes and closes real hc terminals through the canvas, end to end, on
## terminals the test starts itself, with hc's own event stream (filtered to
## those terminals) feeding the canvas. Needs a display, hc, python3 and
## godotty (scripts/test runs it when they are there).
extends SceneTree

const Cell := preload("res://src/cell.gd")
const Terminals := preload("res://src/terminals.gd")
const HcFeed := preload("res://src/hc_feed.gd")

var failures := 0
var count := 0
var canvas
var stub
var mine := []


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	var tag := str(OS.get_process_id())
	var idle := start("canvas-panes-idle-" + tag, ["sleep", "300"])
	# A shell whose foreground program is not the one it started, as when an
	# interactive shell runs a command in its own process group.
	var busy := start("canvas-panes-busy-" + tag, ["sh", "-c", "exec sleep 300"])
	mine = [idle, busy]
	check("test terminals started", idle != "" and busy != "")
	for i in 50:
		if hc_get(busy).get("foreground", {}).get("name") == "sleep":
			break
		await create_timer(0.1).timeout

	canvas = load("res://src/canvas.tscn").instantiate()
	stub = Node.new()
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	stub.set_script(s)
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	# hc's real events, narrowed to this test's terminals.
	var feed: Node = HcFeed.new()
	feed.changed.connect(_forward)
	root.add_child(feed)
	await until(func(): return canvas.cards.has(idle) and canvas.cards.has(busy), 10.0)
	var card = canvas.cards[idle]

	# Resize twice, then type and stop typing: the hold, and hc's size, survive
	# each step, because the held attach never detaches.
	for target in [Vector2i(100, 30), Vector2i(120, 36)]:
		await drag_corner(card, target)
		await until(func(): return grid_of(hc_get(idle)) == target, 5.0)
		check("resize to %s holds" % target, card.held == target and card.size() == Cell.card_size(target, canvas.font_size), card.held)
		check("hc reports %s" % target, grid_of(hc_get(idle)) == target, grid_of(hc_get(idle)))
	var saved = read_saved()
	check("the hold is saved under the terminal's key", saved.get("held", {}).has(Terminals.key_of(card.record)), saved)

	var body: Vector2 = to_screen(card.position + Vector2(40, Cell.TITLE_H + 40))
	root.push_input(click(body, true))
	root.push_input(click(body, false))
	await create_timer(1.5).timeout
	check("typing keeps the hold", canvas.typing_card == idle and card.held == Vector2i(120, 36) and grid_of(hc_get(idle)) == Vector2i(120, 36), [canvas.typing_card, card.held, grid_of(hc_get(idle))])
	root.push_input(key(KEY_ESCAPE, true))
	await create_timer(1.5).timeout
	check("stopping typing keeps the hold", canvas.typing_card == "" and card.held == Vector2i(120, 36) and grid_of(hc_get(idle)) == Vector2i(120, 36), [canvas.typing_card, card.held, grid_of(hc_get(idle))])

	# Zoom resizes the terminal itself to fill the window, and zooming back
	# gives it the grid it had: the held one, or, for a card that followed
	# its terminal, the grid it stood at, which it then holds.
	var zoomed: Vector2i = canvas._zoom_grid()
	for each in [[idle, Vector2i(120, 36)], [busy, grid_of(hc_get(busy))]]:
		var address: String = each[0]
		var before: Vector2i = each[1]
		canvas.toggle_zoom(address)
		await until(func(): return grid_of(hc_get(address)) == zoomed, 5.0)
		check("zoom sizes %s to the window" % address, zoomed != before and grid_of(hc_get(address)) == zoomed, [before, zoomed, grid_of(hc_get(address))])
		canvas.toggle_zoom(address)
		# hc's reports reach the canvas late: wait until the card has had
		# them all, so a late one cannot arrive after the check.
		await until(func(): return grid_of(hc_get(address)) == before and Terminals.grid_of(canvas.cards[address].record) == before, 10.0)
		check("zooming back sizes %s as before, and holds it" % address, grid_of(hc_get(address)) == before and canvas.cards[address].held == before, [before, grid_of(hc_get(address)), canvas.cards[address].held])

	# Another client attaches at its own size: the newest attach wins, and the
	# card lets go and follows.
	var other := OS.create_process("python3", PackedStringArray(["-I", "-c", OTHER_CLIENT, idle]))
	await until(func(): return card.held == Vector2i.ZERO and card.grid() == Vector2i(90, 25), 6.0)
	check("another client's size releases the hold", card.held == Vector2i.ZERO and card.grid() == Vector2i(90, 25), [card.held, card.grid()])
	check("the release is saved", not read_saved().get("held", {}).has(Terminals.key_of(card.record)), read_saved())
	OS.kill(other)

	# An idle program closes at the first click.
	canvas.fit(Rect2(card.position, card.size()), true)
	await frames(30)
	var x: Vector2 = to_screen(card.position + card.close_rect().get_center())
	root.push_input(click(x, true))
	root.push_input(click(x, false))
	await until(func(): return not is_live(idle), 5.0)
	check("an idle program closes at once", not is_live(idle), hc_get(idle).get("state"))

	# Running work: a double-click does not close it; a second click does.
	var busy_card = canvas.cards[busy]
	canvas.fit(Rect2(busy_card.position, busy_card.size()), true)
	await frames(30)
	x = to_screen(busy_card.position + busy_card.close_rect().get_center())
	root.push_input(click(x, true))
	root.push_input(click(x, false))
	var second := click(x, true)
	second.double_click = true
	root.push_input(second)
	root.push_input(click(x, false))
	await create_timer(1.0).timeout
	check("a double-click only arms the ×", busy_card.is_armed() and is_live(busy), hc_get(busy).get("state"))
	root.push_input(click(x, true))
	root.push_input(click(x, false))
	await until(func(): return not is_live(busy), 5.0)
	check("a second click closes it", not is_live(busy), hc_get(busy).get("state"))

	for address in mine:
		OS.execute("hc", PackedStringArray(["kill", address]))
		OS.execute("hc", PackedStringArray(["rm", address]))
	print("panes: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## A second plain client, 90 columns by 25 rows, attached for ten seconds.
const OTHER_CLIENT := """
import os, pty, sys, time, struct, fcntl, termios, select
pid, fd = pty.fork()
if pid == 0:
    os.execvp("hc", ["hc", "attach", sys.argv[1]])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 25, 90, 0, 0))
end = time.time() + 10
while time.time() < end:
    if select.select([fd], [], [], 0.2)[0]:
        try: os.read(fd, 65536)
        except OSError: break
os.kill(pid, 9)
"""


func _forward(all: Dictionary) -> void:
	var some := {}
	for address in mine:
		if all.has(address):
			some[address] = all[address]
	stub.terminals = some
	stub.changed.emit(some)


func drag_corner(card, target: Vector2i) -> void:
	canvas.fit(Rect2(card.position, Cell.card_size(Vector2i(130, 40), canvas.font_size)), true)
	await frames(30)
	var corner: Vector2 = to_screen(card.position + card.size() - Vector2(6, 6))
	var drop: Vector2 = to_screen(card.position + Vector2(0, Cell.TITLE_H) + Cell.term_size(target, canvas.font_size) + Vector2(4, 4))
	root.push_input(click(corner, true))
	root.push_input(motion(drop))
	await frames(5)
	check("the drag previews %s" % target, card.preview == target, card.preview)
	root.push_input(click(drop, false))


func start(name: String, argv: Array) -> String:
	var args := PackedStringArray(["run", "--bg", "--json", "--no-parent", "--name", name, "--"])
	args.append_array(argv)
	OS.execute("hc", args)
	return hc_get(name).get("address", "")


func hc_get(name: String) -> Dictionary:
	var out := []
	OS.execute("hc", PackedStringArray(["get", name, "--json"]), out)
	# A removed terminal prints nothing; JSON.new() parses it quietly.
	var json := JSON.new()
	if out.is_empty() or json.parse(out[0]) != OK or typeof(json.data) != TYPE_DICTIONARY:
		return {}
	return json.data


func read_saved() -> Dictionary:
	var json := JSON.new()
	if json.parse(FileAccess.get_file_as_string("user://layout.json")) != OK or typeof(json.data) != TYPE_DICTIONARY:
		return {}
	return json.data


func is_live(address: String) -> bool:
	return hc_get(address).get("state") == "live"


func grid_of(record: Dictionary) -> Vector2i:
	return Vector2i(int(record.get("cols", 0)), int(record.get("rows", 0)))


func to_screen(p: Vector2) -> Vector2:
	return canvas.world_to_screen(p)


func click(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	return e


func motion(at: Vector2) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = at
	e.global_position = at
	return e


func key(code: Key, shift := false) -> InputEventKey:
	var e := InputEventKey.new()
	e.keycode = code
	e.physical_keycode = code
	e.shift_pressed = shift
	e.pressed = true
	return e


func until(ready: Callable, seconds: float) -> void:
	var end := Time.get_ticks_msec() + int(seconds * 1000.0)
	while not ready.call() and Time.get_ticks_msec() < end:
		await create_timer(0.1).timeout


func frames(n: int) -> void:
	for i in n:
		await process_frame
	canvas.rest_camera()
