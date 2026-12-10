## Agent attention through the canvas, end to end, on real hc terminals that
## report their own state (OSC 7501): status colours per terminal and project,
## alerts for blocked and done, the `herdr.seen` label, settling a card away,
## and the J cycle. hc's real events, narrowed to this test's terminals, feed
## the canvas. Needs a display, hc, python3 and godotty (scripts/test runs it
## when they are there).
extends SceneTree

const Terminals := preload("res://src/terminals.gd")
const Attention := preload("res://src/attention.gd")
const HcFeed := preload("res://src/hc_feed.gd")
const Colours := preload("res://src/theme.gd")

var failures := 0
var count := 0
var canvas
var stub
var mine := []
var notes := []
var tag := str(OS.get_process_id())
var control_dir := ""


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


## A program that reports whatever state a line appended to its control file
## names ("state=working", "state=blocked:kind=permission").
const REPORTER := """
import os, sys, time
path, seen = sys.argv[1], 0
while True:
    time.sleep(0.05)
    try: lines = open(path).read().splitlines()
    except OSError: continue
    for line in lines[seen:]:
        sys.stdout.write(chr(27) + "]7501;" + line + chr(7)); sys.stdout.flush()
    seen = len(lines)
"""


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	control_dir = OS.get_user_data_dir().path_join("attention-" + tag)
	var alpha_dir := control_dir.path_join("att-alpha")
	var beta_dir := control_dir.path_join("att-beta")
	DirAccess.make_dir_recursive_absolute(alpha_dir)
	DirAccess.make_dir_recursive_absolute(beta_dir)
	var a1 := start("att-a1-" + tag, alpha_dir)
	var a2 := start("att-a2-" + tag, alpha_dir)
	var b1 := start("att-b1-" + tag, beta_dir)
	mine = [a1, a2, b1]
	check("test terminals started", a1 != "" and a2 != "" and b1 != "")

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
	var attention = canvas.attention
	# The notifier would reach the desktop's notification daemon.
	attention.notifier = func(title: String, body: String): notes.append([title, body])
	var feed: Node = HcFeed.new()
	feed.changed.connect(_forward)
	root.add_child(feed)
	await until(func(): return canvas.cards.has(a1) and canvas.cards.has(a2) and canvas.cards.has(b1), 10.0)
	await create_timer(0.5).timeout
	check("terminals that report nothing need nobody", not Attention.needs_operator(canvas.cards[a1].record) and attention.summary() == "", attention.summary())

	# Working: no alert, a project colour.
	report(a1, "state=working")
	report(b1, "state=working")
	await until(func(): return Attention.state_of(canvas.cards[a1].record) == "working" and Attention.state_of(canvas.cards[b1].record) == "working", 6.0)
	await frames(3)
	check("working raises nothing", notes.is_empty() and attention.last_sound == "", [notes, attention.last_sound])
	check("the project shows working", attention._states.get("att-alpha", {}).get("state") == "working", attention._states)

	# Blocked: an alert, a tone, and the project takes the stronger state.
	report(a2, "state=blocked:kind=permission")
	await until(func(): return not notes.is_empty(), 6.0)
	check("blocked raises one notification", notes.size() == 1 and "needs you" in notes[0][0], notes)
	check("blocked sounds its tone", attention.last_sound == "blocked", attention.last_sound)
	await frames(3)
	var alpha: Dictionary = attention._states.get("att-alpha", {})
	check("blocked outranks working in the project", alpha.get("state") == "blocked" and alpha.get("needs") == 1, alpha)
	check("the blocked card needs the operator", Attention.needs_operator(canvas.cards[a2].record))
	await create_timer(0.3).timeout
	var blocked_ms := int(canvas.cards[a2].record.get("status_ms", 0) if canvas.cards[a2].record.get("status_ms") != null else 0)
	check("the blocked terminal has a time", blocked_ms > 0, blocked_ms)

	# Done: a turn the operator has not seen.
	await create_timer(0.3).timeout
	report(b1, "state=done")
	await until(func(): return notes.size() == 2, 6.0)
	check("done raises a second notification", notes.size() == 2 and "finished" in notes[1][0], notes)
	check("done sounds its tone", attention.last_sound == "done", attention.last_sound)
	await frames(3)
	var beta: Dictionary = attention._states.get("att-beta", {})
	check("done is the beta project's state", beta.get("state") == "done" and beta.get("needs") == 1, beta)
	check("hc counted a turn for the done", Attention.turn_of(canvas.cards[b1].record) >= 1 and Attention.is_unseen(canvas.cards[b1].record), canvas.cards[b1].record.get("turn"))
	check("the summary counts both", attention.summary().begins_with("2 need you"), attention.summary())

	# The cycle: oldest first (the block began before the done), marking a card seen on arrival.
	canvas.fit(canvas._all_bounds(), true)
	await frames(5)
	root.push_input(key(KEY_J))
	await frames(2)
	check("J flies to the oldest first", attention._cursor != null and attention._cursor["id"] == a2, attention._cursor)
	var card = canvas.cards[a2]
	check("the camera went to that card", canvas.goal_pos.distance_to(card.position + card.frame_size() * 0.5) < 400.0, [canvas.goal_pos, card.position])
	root.push_input(key(KEY_J))
	await frames(2)
	check("J goes to the next one", attention._cursor["id"] == b1, attention._cursor)
	# Arriving at the done writes its turn to herdr.seen, which hc then reports.
	var turn := Attention.turn_of(canvas.cards[b1].record)
	await until(func(): return str(hc_get(b1).get("labels", {}).get("herdr.seen", "")) == str(turn), 6.0)
	check("arriving writes herdr.seen", str(hc_get(b1).get("labels", {}).get("herdr.seen", "")) == str(turn), hc_get(b1).get("labels"))
	await until(func(): return not Attention.needs_operator(canvas.cards[b1].record), 6.0)
	check("the canvas reads the seen label back", Attention.state_of(canvas.cards[b1].record) == "idle", canvas.cards[b1].record.get("labels"))
	await frames(3)
	check("the seen done no longer colours its project", attention._states.get("att-beta", {}).get("state") == "idle", attention._states)
	check("the summary drops it", attention.summary().begins_with("1 need you"), attention.summary())
	root.push_input(key(KEY_J))
	await frames(2)
	check("J wraps to what still waits", attention._cursor["id"] == a2, attention._cursor)
	check("a seen done raised no second alert", notes.size() == 2, notes)

	# Typing into an unseen done also marks it seen.
	report(b1, "state=working")
	await until(func(): return Attention.state_of(canvas.cards[b1].record) == "working", 6.0)
	report(b1, "state=done")
	await until(func(): return Attention.needs_operator(canvas.cards[b1].record), 6.0)
	check("a new done is unseen again and alerts", notes.size() == 3, notes)
	var next_turn := Attention.turn_of(canvas.cards[b1].record)
	canvas.type_into(b1)
	await until(func(): return str(hc_get(b1).get("labels", {}).get("herdr.seen", "")) == str(next_turn), 6.0)
	check("typing writes herdr.seen", str(hc_get(b1).get("labels", {}).get("herdr.seen", "")) == str(next_turn), hc_get(b1).get("labels"))
	canvas.type_into("")

	# Settling: a quiet card leaves the floor, and returns when it needs the operator.
	var quiet = canvas.cards[a1]
	canvas.fit(Rect2(quiet.position, quiet.frame_size()), true)
	await frames(30)
	var over: Vector2 = to_screen(quiet.position + Vector2(60, 60))
	root.warp_mouse(over)
	root.push_input(motion(over))
	await frames(3)
	root.push_input(key(KEY_S))
	await frames(5)
	check("S settles the hovered card", not canvas.cards.has(a1), canvas.cards.keys())
	check("the HUD counts it", attention.summary().contains("1 settled"), attention.summary())
	check("the settled set is saved in the canvas file", read_saved().get("settled", {}).size() == 1, read_saved())
	check("the other cards stay", canvas.cards.has(a2) and canvas.cards.has(b1))
	var before := notes.size()
	report(a1, "state=blocked")
	await until(func(): return canvas.cards.has(a1), 6.0)
	check("a settled terminal comes back when it needs you", canvas.cards.has(a1))
	check("and alerts", notes.size() == before + 1, notes)
	check("it is no longer settled, in memory or in the file", attention.settled.is_empty() and read_saved().get("settled", {}).is_empty(), read_saved())

	# Shift+S brings every settled card back.
	report(a1, "state=working")
	await until(func(): return Attention.state_of(canvas.cards[a1].record) == "working", 6.0)
	over = to_screen(canvas.cards[a1].position + Vector2(60, 60))
	canvas.fit(Rect2(canvas.cards[a1].position, canvas.cards[a1].frame_size()), true)
	await frames(30)
	over = to_screen(canvas.cards[a1].position + Vector2(60, 60))
	root.warp_mouse(over)
	root.push_input(motion(over))
	await frames(3)
	root.push_input(key(KEY_S))
	await frames(5)
	check("settled again", not canvas.cards.has(a1))
	root.push_input(key(KEY_S, true))
	await frames(5)
	check("shift+S brings settled cards back", canvas.cards.has(a1) and attention.settled.is_empty(), attention.settled)

	for address in mine:
		OS.execute("hc", PackedStringArray(["kill", address]))
		OS.execute("hc", PackedStringArray(["rm", address]))
	OS.execute("rm", PackedStringArray(["-rf", control_dir]))
	print("attention: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


func start(name: String, cwd: String) -> String:
	var control := control_dir.path_join(name)
	FileAccess.open(control, FileAccess.WRITE).close()
	var script := control_dir.path_join("reporter.py")
	var file := FileAccess.open(script, FileAccess.WRITE)
	file.store_string(REPORTER)
	file.close()
	var args := PackedStringArray(["run", "--bg", "--json", "--no-parent", "--name", name, "--cwd", cwd, "--", "python3", "-I", script, control])
	OS.execute("hc", args)
	return hc_get(name).get("address", "")


## Appends a line to the control file of the terminal at `address`.
func report(address: String, line: String) -> void:
	var control := control_dir.path_join(hc_get(address).get("name", ""))
	var file := FileAccess.open(control, FileAccess.READ_WRITE)
	file.seek_end()
	file.store_line(line)
	file.close()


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
	var json := JSON.new()
	if out.is_empty() or json.parse(out[0]) != OK or typeof(json.data) != TYPE_DICTIONARY:
		return {}
	return json.data


func read_saved() -> Dictionary:
	var json := JSON.new()
	if json.parse(FileAccess.get_file_as_string("user://layout.json")) != OK or typeof(json.data) != TYPE_DICTIONARY:
		return {}
	return json.data


func to_screen(p: Vector2) -> Vector2:
	return (p - canvas.pos) * canvas.zoom + Vector2(root.size) * 0.5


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
