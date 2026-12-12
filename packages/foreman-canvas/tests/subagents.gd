## Sub-agents, pins and peeks through the canvas, end to end on real hc
## terminals: a terminal started with `--parent` stands under its parent, P pins
## the hovered card through herdr-app's label, and Ctrl+click on an address
## printed in another terminal's screen flies to that terminal. hc's real events,
## narrowed to this test's terminals, feed the canvas. Needs a display, hc and
## godotty (scripts/test runs it when they are there).
extends SceneTree

const Terminals := preload("res://src/terminals.gd")
const Cell := preload("res://src/cell.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const HcFeed := preload("res://src/hc_feed.gd")

var failures := 0
var count := 0
var canvas
var stub
var mine := []
var tag := str(OS.get_process_id())


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	var dir := OS.get_user_data_dir().path_join("family-" + tag)
	DirAccess.make_dir_recursive_absolute(dir)
	var parent := start(["--no-parent"], "fam-parent-" + tag, dir, "sleep 120")
	var kid := start(["--parent", parent], "fam-kid-" + tag, dir, "sleep 120")
	# The reader prints the parent's address, so its screen names a live terminal.
	var reader := start(["--no-parent"], "fam-reader-" + tag, dir, "printf 'see %s here\\n'; sleep 120" % parent)
	mine = [parent, kid, reader]
	check("test terminals started", "" not in mine, mine)
	check("hc records the parent", hc_get(kid).get("parent") == parent, hc_get(kid).get("parent"))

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
	await process_frame
	var feed: Node = HcFeed.new()
	feed.changed.connect(_forward)
	root.add_child(feed)
	await until(func(): return canvas.cards.size() == 3, 10.0)

	# The overview is tilted, where a strip column is a deck.
	var decks: Array = canvas.decks.map(func(d): return d["cards"])
	check("tilted, the sub-agent lies in its parent's deck", decks.size() == 1 and decks[0].has(parent) and decks[0].has(kid), decks)
	check("in the parent's project", canvas.project_of[kid] == canvas.project_of[parent])
	# Flying to a card in a deck flattens the floor, which stacks the deck, so
	# the camera must end on the card's stacked place, not its deck place.
	check("a sub-agent's card is found from the tilted floor", canvas.fly_to_card(kid))
	await frames(60)
	check("flying to a decked card ends on its stacked place", canvas.tilt == 0.0 and canvas.view_rect().encloses(canvas.places[kid]), [canvas.tilt, canvas.view_rect(), canvas.places[kid]])
	canvas.fit(canvas._all_bounds(), true)
	await frames(30)

	# Peek: the reader's screen names the parent.
	canvas.fit(Rect2(canvas.cards[reader].position, canvas.cards[reader].size()), true)
	await frames(60)
	var card = canvas.cards[reader]
	await until(func(): return card.is_live() and canvas.peek_reader.call(reader).contains(parent), 10.0)
	check("the reader's card is live", card.is_live())
	var p: Rect2 = canvas.places[parent]
	var k: Rect2 = canvas.places[kid]
	check("flat, the sub-agent stands under its parent", canvas.tilt == 0.0 and k.position.y >= p.end.y and k.position.x == p.position.x + FloorPlan.INDENT, [canvas.tilt, p, k])
	var at: Vector2 = cell_point(card, 6, 0)
	push(button(at, true, true))
	push(button(at, false, true))
	var parent_card = canvas.cards[parent]
	await until(func(): return canvas.goal_pos.distance_to(parent_card.position + parent_card.frame_size() * 0.5) < 600.0, 10.0)
	check("Ctrl+click on an address flies to that terminal", canvas.goal_pos.distance_to(parent_card.position + parent_card.frame_size() * 0.5) < 600.0, canvas.goal_pos)
	check("the click did not start typing", canvas.typing_card == "", canvas.typing_card)

	# Pin: P over the sub-agent writes herdr-app's label; the card then stands alone.
	canvas.fit(Rect2(canvas.cards[kid].position, canvas.cards[kid].size()), true)
	await frames(30)
	var over: Vector2 = to_screen(canvas.cards[kid].position + Vector2(60, 60))
	root.warp_mouse(over)
	root.push_input(motion(over))
	await frames(3)
	root.push_input(key(KEY_P))
	await until(func(): return Terminals.is_pinned(canvas.cards[kid].record), 6.0)
	check("P pins through herdr-app's label", Terminals.is_pinned(canvas.cards[kid].record) and hc_get(kid).get("labels", {}).get("herdr.pinned", "") != "", hc_get(kid).get("labels"))
	await frames(3)
	check("a pinned sub-agent leaves the column", canvas.places[kid].position.x != canvas.places[parent].position.x + FloorPlan.INDENT, [canvas.places[kid], canvas.places[parent]])
	canvas.fit(Rect2(canvas.cards[kid].position, canvas.cards[kid].size()), true)
	await frames(30)
	over = to_screen(canvas.cards[kid].position + Vector2(60, 60))
	root.warp_mouse(over)
	root.push_input(motion(over))
	await frames(3)
	root.push_input(key(KEY_P))
	await until(func(): return not Terminals.is_pinned(canvas.cards[kid].record), 6.0)
	check("P again unpins", not Terminals.is_pinned(canvas.cards[kid].record), hc_get(kid).get("labels"))
	await frames(3)
	check("the sub-agent returns under its parent", canvas.places[kid].position.x == canvas.places[parent].position.x + FloorPlan.INDENT)

	for address in mine:
		OS.execute("hc", PackedStringArray(["kill", address]))
		OS.execute("hc", PackedStringArray(["rm", address]))
	OS.execute("rm", PackedStringArray(["-rf", dir]))
	print("subagents: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## Starts `script` in a shell as terminal `name` in `cwd`, with hc's `flags`;
## returns its address.
func start(flags: Array, name: String, cwd: String, script: String) -> String:
	var args := ["run", "--bg", "--json", "--name", name, "--cwd", cwd]
	args.append_array(flags)
	args.append_array(["--", "sh", "-c", script])
	OS.execute("hc", PackedStringArray(args))
	return hc_get(name).get("address", "")


func _forward(all: Dictionary) -> void:
	var some := {}
	for address in mine:
		if all.has(address):
			some[address] = all[address]
	stub.terminals = some
	stub.changed.emit(some)


func hc_get(name: String) -> Dictionary:
	var out := []
	OS.execute("hc", PackedStringArray(["get", name, "--json"]), out)
	var parsed = JSON.parse_string(out[0] if not out.is_empty() else "")
	return parsed if typeof(parsed) == TYPE_DICTIONARY else {}


func to_screen(p: Vector2) -> Vector2:
	return canvas.world_to_screen(p)


## The screen point over the middle of a terminal cell (as tests/mouse.gd does).
func cell_point(card, col: int, row: int) -> Vector2:
	var texel: Vector2 = (Vector2(Cell.TERM_PAD, Cell.TERM_PAD) + (Vector2(col, row) + Vector2(0.5, 0.5)) * Cell.cell_px(card._font))
	return canvas.world_to_screen(card.position + card._sprite.position + texel * card._sprite.scale)


func push(event: InputEvent) -> void:
	root.push_input(event)


func button(at: Vector2, down: bool, ctrl := false) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	e.ctrl_pressed = ctrl
	e.button_mask = MOUSE_BUTTON_MASK_LEFT if down else 0
	return e


func motion(at: Vector2) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = at
	e.global_position = at
	return e


func key(code: Key) -> InputEventKey:
	var e := InputEventKey.new()
	e.keycode = code
	e.physical_keycode = code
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
