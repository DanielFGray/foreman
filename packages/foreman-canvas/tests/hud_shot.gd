## Takes one screenshot of the HUD and checks its layout: the canvas whole,
## with a fixed floor (a stub feed) and no foreman serve, against the plugin
## host named by `--plugins-url=` (tools/hud-shot.ts starts one over a fixed
## fleet). It waits until at least `--views=N` views are open and no patch has
## arrived for a second, then saves the window to `--out=<file.png>`. It fails,
## saving nothing, when the views do not open in time, so a shot of a
## half-mounted HUD is never taken for the real one. It then checks that no two
## of the HUD's parts overlap and that no text runs out of its panel, and fails
## when one does; the shot is saved first, so the failure can be seen.
##
##   xvfb-run godot --path . --script res://tests/hud_shot.gd --resolution WxH -- --url= --plugins-url=ws://… --views=N --out=shot.png
extends SceneTree

const TIMEOUT := 30.0
## How long the views must stay unpatched before the shot.
const QUIET := 1.0

var canvas
var out := ""
var views := 1
var fixture := {}
var _last_patch := 0.0


func _init() -> void:
	RenderingServer.render_loop_enabled = false
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--out="):
			out = arg.trim_prefix("--out=")
		elif arg.begins_with("--views="):
			views = int(arg.trim_prefix("--views="))
		elif arg.begins_with("--fixture="):
			fixture = JSON.parse_string(arg.trim_prefix("--fixture="))
	canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	stub.terminals = fixture["terminals"]
	root.add_child(canvas)
	run()


func run() -> void:
	await process_frame
	canvas._on_factory(fixture["factory"])
	canvas.set_selection(fixture["selection"])
	var waited := 0.0
	while canvas.plugins.views.size() < views and waited < TIMEOUT:
		await create_timer(0.1).timeout
		waited += 0.1
	if canvas.plugins.views.size() < views:
		printerr("hud_shot: %d views open of the %d asked for: %s" % [canvas.plugins.views.size(), views, canvas.plugins.views.keys()])
		quit(1)
		return
	for view in canvas.plugins.views.values():
		view.patched.connect(func(): _last_patch = Time.get_ticks_msec() / 1000.0)
	_last_patch = Time.get_ticks_msec() / 1000.0
	while Time.get_ticks_msec() / 1000.0 - _last_patch < QUIET and waited < TIMEOUT:
		await create_timer(0.1).timeout
		waited += 0.1
	# Frames for the containers to lay the last patch out.
	for i in 10:
		await process_frame
	RenderingServer.force_draw()
	var image := root.get_texture().get_image()
	var err := image.save_png(out)
	if err != OK:
		printerr("hud_shot: could not save %s (%s)" % [out, error_string(err)])
		quit(1)
		return
	print("hud_shot: %s  %dx%d  %d views" % [out, image.get_width(), image.get_height(), canvas.plugins.views.size()])
	var faults := layout_faults()
	for fault in faults:
		printerr("hud_shot: FAIL %s" % fault)
	print("hud_shot: layout at %dx%d: %d faults" % [image.get_width(), image.get_height(), faults.size()])
	if faults.is_empty():
		faults = await dock_first_left_panel()
	quit(0 if faults.is_empty() else 1)


## Drags the title of the first panel on the left edge to the right edge, with
## real pointer events, saves a second shot (`<out>-docked.png`) and checks the
## layout again: a panel that moves must not break the HUD's layout. Faults, or
## none when no panel stands on the left.
func dock_first_left_panel() -> Array:
	var plugins = canvas.plugins
	var left: Control = plugins._lists["hud.left"]
	var bars: Array = plugins.views.values().filter(func(v): return v.root.get_parent() == left and v._bar != null and v._bar.is_visible_in_tree())
	if bars.is_empty():
		return []
	bars.sort_custom(func(a, b): return a.root.get_index() < b.root.get_index())
	var moved: String = bars[0].key
	var window := root.get_visible_rect().size
	# Grab the title where no float covers it: a float stands over the docked panels.
	var bar: Rect2 = bars[0]._bar.get_global_rect()
	var from := bar.get_center()
	for x in [24.0, bar.size.x * 0.25, bar.size.x * 0.5]:
		var at := Vector2(bar.position.x + x, bar.get_center().y)
		if not plugins._frames.values().any(func(frame): return frame.visible and frame.get_global_rect().has_point(at)):
			from = at
			break
	var to := Vector2(window.x - 120.0, window.y * 0.5)
	for event in [_button(from, true), _motion(from + Vector2(20, 0)), _motion(to), _button(to, false)]:
		root.push_input(event)
	for i in 10:
		await process_frame
	RenderingServer.force_draw()
	var docked := out.trim_suffix(".png") + "-docked.png"
	var err := root.get_texture().get_image().save_png(docked)
	if err != OK:
		return ["could not save %s (%s)" % [docked, error_string(err)]]
	var stands_right: bool = plugins.views.values().any(func(v): return v.key == moved and v.root.get_parent() == plugins._lists["hud.right"])
	print("hud_shot: %s  moved %s to the right edge: %s" % [docked, moved, stands_right])
	var faults := layout_faults()
	if not stands_right:
		faults.append("%s did not dock on the right edge" % moved)
	for fault in faults:
		printerr("hud_shot: FAIL (docked) %s" % fault)
	return faults


func _button(at: Vector2, down: bool) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.button_index = MOUSE_BUTTON_LEFT
	e.pressed = down
	e.position = at
	e.global_position = at
	return e


func _motion(at: Vector2) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = at
	e.global_position = at
	e.button_mask = MOUSE_BUTTON_MASK_LEFT
	return e


## What is wrong with the HUD's layout, one line per fault: a part outside
## the window, two parts that overlap, or a text that runs out of its panel.
## The parts are the top bar's plugin row and the canvas's status in it, the
## edge lists, the bottom strip and the notes. A view wider than the part of
## its slot that shows scrolls inside it, and counts as a fault too: what
## stands past the slot's edge cannot be read without scrolling.
func layout_faults() -> Array:
	var faults := []
	var window := Rect2(Vector2.ZERO, root.get_visible_rect().size)
	var plugins = canvas.plugins
	var parts := {
		"top bar": plugins._lists["hud.top"].get_global_rect(),
	}
	if canvas.hud.visible:
		parts["status"] = canvas.hud.get_global_rect()
	for name in ["hud.left", "hud.right", "hud.bottom"]:
		if plugins._slots[name].visible and plugins._lists[name].get_child_count() > 0:
			parts[name] = plugins._slots[name].get_global_rect()
	if canvas.notes.visible:
		parts["notes"] = canvas.notes.get_global_rect()
	if not window.encloses(plugins._slots["hud.top"].get_global_rect()):
		faults.append("the top bar %s leaves the window %s" % [plugins._slots["hud.top"].get_global_rect(), window])
	var names := parts.keys()
	for i in names.size():
		var a: Rect2 = parts[names[i]]
		if not window.encloses(a):
			faults.append("%s %s leaves the window %s" % [names[i], a, window])
		for j in range(i + 1, names.size()):
			var b: Rect2 = parts[names[j]]
			if a.intersects(b):
				faults.append("%s %s overlaps %s %s" % [names[i], a, names[j], b])
	for id in plugins.views:
		var view = plugins.views[id]
		if not view.slot.begins_with("hud.") or view.root == null or not view.root.is_visible_in_tree():
			continue
		var frame: Rect2 = view.root.get_global_rect().grow(0.5)
		# The slot it stands in: its own, unless the operator docked it elsewhere.
		var stands: String = view.slot
		for name in plugins._lists:
			if view.root.get_parent() == plugins._lists[name]:
				stands = name
		var slot: Rect2 = plugins._slots[stands].get_global_rect().grow(0.5)
		if stands != "hud.overlay" and (frame.position.x < slot.position.x or frame.end.x > slot.end.x):
			faults.append("%s %s runs out of its slot %s %s" % [id, frame, stands, slot])
		# A float scrolls its content (`scroll_content`): text below its frame is
		# reached by scrolling, so only a run out sideways is a fault there.
		var scrolls: bool = view._scroll != null and view._scroll.is_inside_tree()
		for text in view.root.find_children("*", "Label", true, false) + view.root.find_children("*", "Button", true, false):
			if not text.is_visible_in_tree():
				continue
			var rect: Rect2 = text.get_global_rect()
			var inside: bool = (frame.position.x <= rect.position.x and rect.end.x <= frame.end.x) if scrolls else frame.encloses(rect)
			if not inside:
				faults.append("%s: \"%s\" %s runs out of its panel %s" % [id, text.text.left(40), rect, frame])
	var labels: Array = canvas.labels.drawn
	for i in labels.size():
		var label: Dictionary = labels[i]
		var rect: Rect2 = label["rect"]
		if not window.encloses(rect):
			faults.append("%s %s leaves the floor" % [label["id"], rect])
		for j in range(i + 1, labels.size()):
			if rect.intersects(labels[j]["rect"]):
				faults.append("%s overlaps %s on the floor" % [label["id"], labels[j]["id"]])
	return faults


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
