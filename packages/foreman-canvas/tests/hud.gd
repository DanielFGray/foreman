## The command card and the minimap in the bottom slot, against a real plugin
## host (tools/hud-check.ts starts it, with a keys.json that rebinds `crt` to
## the prefix then `x`). At the window size `--size=WxH` (1600x1000 by default;
## godot's `--resolution` makes the window that size) every control must be
## inside the window, with a card selected and with the keys overlay open: a
## real click on a button runs its action, on the card that was selected when
## it was pressed. Needs a display.
extends SceneTree

const TIMEOUT := 20.0
const PIN := "pin the card"

var failures := 0
var count := 0
var canvas
var size := Vector2(1600, 1000)
## The size the window started at, for the summary line.
var started := size


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL [%dx%d] " % [size.x, size.y], name, "  ", detail)


func _init() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--size="):
			var wh := arg.trim_prefix("--size=").split("x")
			size = Vector2(int(wh[0]), int(wh[1]))
			started = size
	canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	canvas.get_node("Ui").url = ""
	root.add_child(canvas)
	run()


func run() -> void:
	await process_frame
	check("the window is the size asked for", Vector2(root.size) == size, root.size)
	var help = await wait_for(func(): return button("keys"))
	check("the card's ? button is there", help != null, labels())
	if help == null:
		finish()
		return
	var mounted = await wait_for(func(): return true if view_root("minimap") != null and view_root("command-card") != null else null)
	check("the minimap and the card are both mounted in the bottom slot", mounted != null, slot().get_children())
	if mounted == null:
		finish()
		return
	await settle_layout()
	check("both views have a size on screen", view_root("minimap").get_global_rect().has_area() and view_root("command-card").get_global_rect().has_area())
	# An action that always applies acts on no selection: `?` lists it, and
	# the card has no button for it.
	var shown: Array = controls(view_root("command-card")).filter(func(c): return c is Button and c.is_visible_in_tree()).map(func(c): return c.text)
	check("with nothing selected the card holds only its keys cell", shown == ["keys"], shown)
	dashboard_check()
	laid_out("with nothing selected")
	# A stack holds its views in view-id order whichever plugin answered first
	# (needs-you's slot, hud.left, is asserted in foreman-plugins' server test).
	var ids: Array = canvas.plugins._lists["hud.bottom"].get_children().map(func(c): return String(c.get_meta("view_id", "")))
	var sorted_ids: Array = ids.duplicate()
	sorted_ids.sort()
	check("the bottom views stand in view-id order", ids == sorted_ids and ids.size() >= 2, ids)

	# Pin, pressed on the card, acts on the card that was selected when the
	# button was pressed: not on one selected while the command was on its way,
	# and on nothing when that card is gone by then.
	var pinned := []
	var ran := []
	canvas.attention.labeller = func(address, _label, _value): pinned.append(address)
	canvas.plugins.run_action.connect(func(name, _selection): ran.append(name))
	show_terminals(["a0", "b0"])
	await process_frame
	canvas.apply_selection({ "_tag": "Card", "address": "a0" })
	var pin = await wait_for(func(): return button(PIN))
	check("a selected card gets a pin button", pin != null)
	if pin:
		await settle_layout()
		laid_out("with a card selected")
		click(pin)
		canvas.apply_selection({ "_tag": "Card", "address": "b0" })
		await wait_for(func(): return true if not ran.is_empty() else null)
		check("the pin button pins the card selected when it was pressed", pinned == ["a0"], str(pinned))

		canvas.apply_selection({ "_tag": "Card", "address": "a0" })
		pin = await wait_for(func(): return button(PIN) if canvas.plugins._selection.get("address") == "a0" else null)
		await settle_layout()
		ran.clear()
		pinned.clear()
		click(pin)
		show_terminals(["b0"])
		canvas.apply_selection({ "_tag": "Card", "address": "b0" })
		await wait_for(func(): return true if not ran.is_empty() else null)
		check("the command came back", ran == ["pin"], str(ran))
		check("a pin button acts on nothing once its card is gone", pinned.is_empty(), str(pinned))

	await keys_check()
	await offers_check()
	await tasks_check()
	finish()


## The keys overlay: `?` on the card opens it, Escape closes it, and the `?`
## key opens and closes it; it lists the rebound key beside its action and
## fits the window, also once the window narrows.
func keys_check() -> void:
	# The last selection rebuilds the command card over the wire, and its
	# cells move as they arrive: click once the card is the selection's.
	var title := "card %s" % canvas.plugins._selection.get("address")
	check("the command card names the selected card", await wait_for(func(): return label(title)) != null, title)
	await settle_layout()
	click(button("keys"))
	var opened = await wait_for(func(): return key_label("ctrl+a x"))
	check("? opens the keys overlay with the rebound key and its prefix", opened != null, key_labels())
	if opened == null:
		return
	await settle_layout()
	# The overlay's columns take a few frames to settle after it opens.
	var level = await wait_for(func(): return true if key_label("CRT look") != null and key_label("ctrl+a x") != null and absf(key_label("CRT look").get_global_rect().position.y - key_label("ctrl+a x").get_global_rect().position.y) < 1.0 else null)
	check("the rebound key stands beside its action", level != null)
	check("the overlay names a mouse gesture", key_label("wheel") != null and key_label("pan") != null)
	keys_fit("with a card selected")
	laid_out("with the keys open and a card selected")
	# The operator narrows the window with all of it showing: the bar and the
	# overlay are laid out again for the new width.
	if size.x > 1280:
		size = Vector2(1280, size.y)
		root.size = Vector2i(size)
		await settle_layout()
		check("the window narrowed", Vector2(root.size) == size, root.size)
		keys_fit("after the window narrowed")
		laid_out("after the window narrowed")
	press(KEY_ESCAPE)
	var closed = await wait_for(func(): return true if key_label("ctrl+a x") == null else null)
	check("Escape closes the keys overlay", closed != null)
	press(KEY_SLASH, true)
	check("the ? key opens it", await wait_for(func(): return key_label("ctrl+a x")) != null)
	press(KEY_SLASH, true)
	check("the ? key closes it again", await wait_for(func(): return true if key_label("ctrl+a x") == null else null) != null)


## Every label and button of the overlay slot lies inside the window.
func keys_fit(state: String) -> void:
	var bad := []
	for c in controls(overlay()):
		if (c is Button or c is Label) and c.is_visible_in_tree() and not window().encloses(c.get_global_rect()):
			bad.append([c.get("text"), c.get_global_rect()])
	check("the keys overlay fits the window " + state, bad.is_empty(), str(bad.slice(0, 4)))


func overlay() -> Control:
	return canvas.plugins._lists.get("hud.overlay", Control.new())


func key_label(text: String):
	for c in controls(overlay()):
		if c is Label and c.text == text and c.is_visible_in_tree():
			return c
	return null


func key_labels() -> Array:
	return controls(overlay()).filter(func(c): return c is Label).map(func(c): return c.text)


## A real key press and release through the window's input.
func press(keycode: Key, shift := false) -> void:
	for pressed in [true, false]:
		var e := InputEventKey.new()
		e.keycode = keycode
		e.physical_keycode = keycode
		e.shift_pressed = shift
		e.pressed = pressed
		if keycode == KEY_SLASH:
			e.unicode = 63 if shift else 47
		root.push_input(e)


func dashboard_check() -> void:
	# The host has already reconnected twice. A fresh canvas receives only
	# the current dashboard and reserves exactly one card's height for it.
	var holder = canvas.plugins.world_views().get("demo")
	check("the dashboard is mounted", holder != null)
	if holder != null:
		var list: Control = canvas.plugins.world_list(holder)
		check("startup mounts one project card after reconnects", list.get_child_count() == 1, list.get_child_count())
		var height: float = list.get_child(0).get_combined_minimum_size().y
		var header: float = canvas.plugins.world_headers().get("demo", 0.0)
		var padding: float = 2 * preload("res://src/floor_plan.gd").PROJECT_HEADER_Y
		check("reconnects leave a single card's header", height > 0 and is_equal_approx(header, height / canvas.zoom + padding), [header, height])


## The status moves a plugin offers on a selected task stand on the command
## card: one the tracker cannot make is greyed and does nothing when pressed,
## one it can make runs.
func offers_check() -> void:
	canvas.apply_selection({ "_tag": "Task", "id": "ts-offer", "project": "demo" })
	var start = await wait_for(func(): return button("status: start"))
	check("a selected task's offers are buttons on the command card", start != null, labels())
	if start == null:
		return
	var propose = button("status: propose")
	check("a move the tracker cannot make is shown greyed", propose != null and propose.disabled and not start.disabled)
	await settle_layout()
	check("the offers fit the window", window().encloses(start.get_global_rect()) and (propose == null or window().encloses(propose.get_global_rect())), start.get_global_rect())
	if propose != null:
		click(propose)
	click(start)
	check("an offer that can run does", await wait_for(func(): return label("ran status: start")) != null, labels())
	check("a greyed one does not", label("ran status: propose") == null, labels())


func tasks_button(title: String):
	for control in controls(canvas.plugins):
		if control is Button and control.text == title:
			return control
	return null


## The tasks panel: open and floating from the start, a List and a Graph view in one frame, a button in the top bar that closes and reopens it.
func tasks_check() -> void:
	var trigger = await wait_for(func(): return tasks_button("tasks"))
	check("the tasks button stands in the top bar", trigger != null and canvas.plugins._slots["hud.top"].is_ancestor_of(trigger))
	if not trigger:
		return
	check("launcher inside window", window().encloses(trigger.get_global_rect()), trigger.get_global_rect())
	check("the tasks panel is open from the start", await wait_for(func(): return true if tasks_shown() else null) != null)
	var parent = canvas.plugins._slots["hud.float"]
	for title in ["Graph", "List"]:
		var target = await wait_for(func(): return tasks_button(title))
		check("tasks view " + title, target != null)
		if not target:
			return
		click(target)
		# The button of the view that shows is the disabled one.
		await wait_for(func(): return true if tasks_button(title).disabled else null)
		await settle_layout()
		check("tasks slot " + title, parent.is_ancestor_of(tasks_button(title)))
		check("tasks visible " + title, window().encloses(tasks_button(title).get_global_rect()), [tasks_button(title).get_global_rect(), parent.get_global_rect()])
		var dropdowns := controls(parent).filter(func(c): return c is OptionButton)
		# The project picker, the four filters, and in the graph the ready queue.
		var expected := 6 if title == "Graph" else 5
		check("filters keep their labels as options load (" + title + ")", dropdowns.size() == expected and dropdowns.filter(func(c): return c.selected == 0).size() == expected, dropdowns.map(func(c): return c.selected))
		var folder := OS.get_environment("TASKS_SCREENSHOTS")
		if folder != "":
			await RenderingServer.frame_post_draw
			var path := folder.path_join(title.to_lower() + ".png")
			check("save " + path, root.get_texture().get_image().save_png(path) == OK)
	check("the tasks panel floats by default, with no dock button", tasks_button("Dock") == null and tasks_button("Float") == null)
	check("the plugin draws no Close button of its own", tasks_button("Close") == null)
	var close = canvas.plugins.views.values().filter(func(v): return v.view_id.begins_with("tasks/tasks#"))[0]._bar.find_child("Close", true, false)
	check("the frame's title bar has the close button", close != null and window().encloses(close.get_global_rect()), close)
	click(close)
	check("the close button hides the tasks panel", await wait_for(func(): return true if not tasks_shown() else null) != null)
	click(trigger)
	check("the top bar's button opens it again", await wait_for(func(): return true if tasks_shown() else null) != null)


## Whether the tasks view draws anything, as a float.
func tasks_shown() -> bool:
	return canvas.plugins.views.keys().any(func(id): return id.begins_with("tasks/tasks#") and canvas.plugins.views[id].root.visible)


func finish() -> void:
	print("hud %dx%d: %d checks, %d failed" % [started.x, started.y, count, failures])
	quit(1 if failures > 0 else 0)


## The list the bottom slot's views stand in.
func slot() -> Control:
	return canvas.plugins._lists.get("hud.bottom", Control.new())


## The root Control of the plugin `plugin`'s view in the bottom slot, or null.
func view_root(plugin: String):
	for id in canvas.plugins.views:
		var view = canvas.plugins.views[id]
		if id.get_slice("/", 0) == plugin and view.root.get_parent() == slot():
			return view.root
	return null


func show_terminals(addresses: Array) -> void:
	var terminals := {}
	for address in addresses:
		terminals[address] = { "address": address, "cols": 80, "rows": 24, "cwd": "/w/" + address }
	canvas.feed.terminals = terminals
	canvas.feed.changed.emit(terminals)


## A few frames for the containers to lay the views out again.
func settle_layout() -> void:
	for i in 10:
		await process_frame


func window() -> Rect2:
	return Rect2(Vector2.ZERO, size)


## Every button and label of the bottom slot lies inside the window, and the
## two views do not cover one another.
func laid_out(state: String) -> void:
	var bad := []
	for c in controls(slot()):
		if (c is Button or c is Label) and c.is_visible_in_tree() and not window().encloses(c.get_global_rect()):
			bad.append([c.get("text"), c.get_global_rect()])
	check("every control can be seen " + state, bad.is_empty(), str(bad.slice(0, 4)))
	var a: Rect2 = view_root("minimap").get_global_rect()
	var b: Rect2 = view_root("command-card").get_global_rect()
	check("the views do not overlap " + state, not a.intersects(b), [a, b])


func controls(node: Node) -> Array:
	var out := []
	for c in node.get_children():
		if c is Control:
			out.append(c)
		out.append_array(controls(c))
	return out


func button(text: String):
	for c in controls(slot()):
		if c is Button and c.text == text:
			return c
	return null


func label(text: String):
	for c in controls(slot()):
		if c is Label and c.text == text:
			return c
	return null


func labels() -> Array:
	return controls(slot()).filter(func(c): return c is Button or c is Label).map(func(c): return c.text)


## A real pointer press and release on the control's centre, through the window's input.
func click(c: Control) -> void:
	var at := c.get_global_rect().get_center()
	var move := InputEventMouseMotion.new()
	move.position = at
	move.global_position = at
	root.push_input(move)
	for pressed in [true, false]:
		var e := InputEventMouseButton.new()
		e.button_index = MOUSE_BUTTON_LEFT
		e.pressed = pressed
		e.position = at
		e.global_position = at
		root.push_input(e)


## Polls `probe` until it answers something other than null, up to TIMEOUT seconds.
func wait_for(probe: Callable):
	var waited := 0.0
	while waited < TIMEOUT:
		var got = probe.call()
		if got != null:
			return got
		await create_timer(0.1).timeout
		waited += 0.1
	return null


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
