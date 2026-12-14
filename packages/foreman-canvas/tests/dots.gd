## Hovering and clicking a pipeline dot, end to end on the real canvas scene
## with real mouse events: the tooltip names the task, and a click makes the
## task the one selection (a card the arrow keys chose gives it up), which the
## canvas tells the plugin host. The canvas has no foreman or plugin host
## (empty urls), so the readings are handed to it and the host is a stub that
## records the calls. Needs a display (scripts/test runs it under xvfb-run).
extends SceneTree

var failures := 0
var count := 0
var canvas
var sent := []


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	await process_frame
	var host := Node.new()
	host.set_script(_host_client())
	host.sent = sent
	canvas.plugins.client = host

	stub.terminals = { "s1": { "address": "s1", "cols": 80, "rows": 24, "cwd": "/w/demo" } }
	stub.changed.emit(stub.terminals)
	canvas._on_factory(_factory())
	canvas._on_pipeline("demo", { "drawing": _drawing() })
	await until("the line is drawn", func(): return canvas.drawn_tokens().size() == 2)
	canvas.fit(Rect2(canvas.belts["demo"]["origin"], canvas.belts["demo"]["size"]), true)
	canvas.rest_camera()
	await process_frame

	var first := dot_on_screen("ts-1")
	var second := dot_on_screen("ts-2")
	check("the two dots stand apart on screen", first.distance_to(second) > 4.0, [first, second])

	# Hover: the tooltip names the task, and goes when the pointer leaves.
	send(motion(first, Vector2(3, 0)))
	await until("the tooltip shows", func(): return canvas._tip.visible)
	var lines: PackedStringArray = canvas._tip.text.split("\n")
	check("the tooltip is the task's title, then its id, step and time in step", lines.size() == 2 and lines[0] == "Fix the belt" and lines[1].begins_with("ts-1 · step author · 2m"), canvas._tip.text)
	send(motion(second, Vector2(3, 0)))
	await until("the tooltip follows to the other dot", func(): return canvas._tip.text.begins_with("Write the docs"))
	send(motion(Vector2(8, 8), Vector2(-3, 0)))
	await until("the tooltip hides off the dots", func(): return not canvas._tip.visible)

	# Click: the task is the selection, and the host is told.
	send(button(first, true))
	send(button(first, false))
	await until("the click selects the task", func(): return canvas.selection.get("_tag") == "Task")
	check("the selection is the task and its project", canvas.selection == { "_tag": "Task", "id": "ts-1", "project": "demo" }, canvas.selection)
	check("the host got it as the contract's payload", sent.back() == { "selection": { "_tag": "Task", "id": "ts-1", "project": "demo" } }, sent)
	check("no card is selected while a task is", canvas.selected == "" and not canvas.cards["s1"].selected)

	# One selection: choosing a card gives the task up, and the host hears it.
	canvas.select("s1")
	check("a card replaces the task as the selection", canvas.selection == { "_tag": "Card", "address": "s1" } and canvas.selected == "s1" and canvas.cards["s1"].selected, canvas.selection)
	check("the host got the card", sent.back() == { "selection": { "_tag": "Card", "address": "s1" } }, sent.back())
	send(button(second, true))
	send(button(second, false))
	await until("a click on the other dot selects that task", func(): return canvas.selection.get("id") == "ts-2")
	check("the card lost its frame", not canvas.cards["s1"].selected)

	# A plugin's Select: a task is taken, a card the floor lacks is not, null clears.
	canvas.plugins.apply({ "_tag": "Command", "command": { "_tag": "Select", "selection": { "_tag": "Card", "address": "s1" } } })
	check("a plugin can select a card", canvas.selected == "s1" and canvas.cards["s1"].selected)
	canvas.plugins.apply({ "_tag": "Command", "command": { "_tag": "Select", "selection": { "_tag": "Card", "address": "nope" } } })
	check("a card the floor lacks cannot be selected", canvas.selected == "s1")
	canvas.plugins.apply({ "_tag": "Command", "command": { "_tag": "Select", "selection": { "_tag": "Task", "id": "ts-1", "project": "demo" } } })
	check("a plugin can select a task", canvas.selection.get("id") == "ts-1" and canvas.selected == "" and not canvas.cards["s1"].selected)
	canvas.plugins.apply({ "_tag": "Command", "command": { "_tag": "Select", "selection": null } })
	check("null clears the selection", canvas.selection.is_empty() and sent.back() == { "selection": null }, sent.back())

	canvas.plugins.apply({ "_tag": "Command", "command": { "_tag": "PanToTask", "project": "demo", "id": "ts-2" } })
	check("a plugin flies to the task and selects it", canvas.goal_pos.is_equal_approx(canvas._pos_holding(canvas.token_world_position("ts-2"), canvas.free_rect().get_center(), canvas.goal_zoom)) and canvas.selection.get("id") == "ts-2")

	# A card that goes away takes its selection with it.
	canvas.select("s1")
	stub.terminals = {}
	stub.changed.emit({})
	await until("the card is gone", func(): return not canvas.cards.has("s1"))
	check("a selected card that closes clears the selection", canvas.selection.is_empty(), canvas.selection)

	await decks(stub)
	print("%d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func decks(stub: Node) -> void:
	var author := { "address": "author", "cols": 80, "rows": 24, "cwd": "/w/demo", "status": { "state": "working" }, "labels": { "where": "demo / author", "fm.task": "ts-1" } }
	var reviewer := author.duplicate(true)
	reviewer["address"] = "reviewer"
	reviewer["labels"]["where"] = "demo / reviewer"
	reviewer["status"]["state"] = "blocked"
	stub.terminals = { "author": author, "reviewer": reviewer }
	stub.changed.emit(stub.terminals)
	check("a blocked reviewer opens both agents", canvas.cards.size() == 2 and canvas.dots.get("ts-1") == ["author", "reviewer"])
	var esc := InputEventKey.new()
	esc.keycode = KEY_ESCAPE
	esc.pressed = true
	send(esc)
	stub.changed.emit(stub.terminals)
	check("Esc hides the cards until attention changes, preserving the feed", canvas.cards.is_empty() and stub.terminals.size() == 2 and canvas.dots.size() == 1)
	canvas.fit(Rect2(canvas.belts["demo"]["origin"], canvas.belts["demo"]["size"]), true)
	canvas.rest_camera()
	await process_frame
	var at := dot_on_screen("ts-1")
	send(button(at, true))
	send(button(at, false))
	check("clicking the deck opens both cards, reviewer nearest the dot", canvas.places.has("reviewer") and canvas.places.has("author") and canvas.places.reviewer.end.x < canvas.places.author.position.x, canvas.places)
	check("opened cards stand above block towers", canvas.cards.has("reviewer") and canvas.cards.reviewer.z_index > canvas.towers.z_index)
	check("neither card entered a strip or saved place", canvas.strips.get("demo", []).is_empty() and canvas.spots.terminals.is_empty())
	send(button(Vector2(12, 850), true))
	send(button(Vector2(12, 850), false))
	check("clicking elsewhere closes the deck", canvas.cards.is_empty())
	check("J reopens the deck and fits the reviewer", canvas.attention.jump() and canvas.cards.size() == 2 and canvas.goal_pos.is_equal_approx(canvas._pos_holding(canvas.places.reviewer.get_center(), canvas.free_rect().get_center(), canvas.goal_zoom)))
	canvas.show_dots([])
	var tower: Vector2 = canvas.flat_to_screen(canvas.towers.tower("project:demo").position)
	send(button(tower, true))
	send(button(tower, false))
	check("a press on the project's tower reopens its deck", canvas.cards.size() == 2)
	canvas.show_dots([])
	author["status"]["state"] = "blocked"
	stub.changed.emit(stub.terminals)
	check("another agent can raise the same deck", canvas.cards.size() == 2)
	canvas.show_dots([])
	reviewer.status.state = "done"
	reviewer.turn = 2
	stub.changed.emit(stub.terminals)
	check("an unseen completed turn opens the deck again", canvas.cards.size() == 2)
	check("focus reaches the opened terminal", canvas.focus_terminal("author") and canvas.typing_card == "author")
	stub.terminals = { "replacement": { "address": "replacement", "cwd": "/w/demo" } }
	var reading := _factory()
	reading.boxes[0].tokens[0].terminal = "replacement"
	canvas._on_factory(reading)
	check("an open task follows its replacement terminal", canvas.opened.has("ts-1") and canvas.cards.keys() == ["replacement"] and canvas.typing_card == "")
	canvas._on_factory(_factory())
	check("no agent closes the deck and frees the terminal", canvas.opened.is_empty() and canvas.places.has("replacement"))


## Waits for `ready`, a bounded number of frames, and says what it waited for if it never came.
func until(what: String, ready: Callable) -> void:
	for i in 600:
		if ready.call():
			return
		await process_frame
	check("waited for: " + what, false)


## Where the dot of task `key` is on screen.
func dot_on_screen(key: String) -> Vector2:
	return canvas.flat_to_screen(canvas.drawn_tokens()[key]["at"])


func _drawing() -> Dictionary:
	return { "width": 400, "height": 100, "wires": [], "blocks": [
		{ "id": "author", "kind": "agent", "x": 20, "y": 20, "w": 120, "h": 60 },
		{ "id": "review", "kind": "agent", "x": 200, "y": 20, "w": 120, "h": 60 },
	] }


func _factory() -> Dictionary:
	var started := Time.get_datetime_string_from_unix_time(int(Time.get_unix_time_from_system()) - 125) + "Z"
	return { "running": 1, "slots": 2, "boxes": [{ "project": "demo", "tokens": [
		_token("ts-1", "Fix the belt", "author", started),
		_token("ts-2", "Write the docs", "review", null),
	] }] }


func _token(key: String, label: String, node: String, started) -> Dictionary:
	return { "key": key, "label": label, "project": "demo", "node": node, "state": "working", "terminal": null, "startedAt": started, "actions": [], "url": null }


func send(e: InputEvent) -> void:
	root.push_input(e)


func button(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = at
	e.global_position = at
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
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


## The plugin host: records the payload of each `Selection` call.
func _host_client() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nvar sent: Array\nfunc send_call(tag, payload) -> bool:\n\tif tag == \"Selection\":\n\t\tsent.append(payload)\n\treturn true\n"
	s.reload()
	return s
