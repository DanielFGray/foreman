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
	quit(0 if faults.is_empty() else 1)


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
		var slot: Rect2 = plugins._slots[view.slot].get_global_rect().grow(0.5)
		if view.slot != "hud.overlay" and (frame.position.x < slot.position.x or frame.end.x > slot.end.x):
			faults.append("%s %s runs out of its slot %s %s" % [id, frame, view.slot, slot])
		for text in view.root.find_children("*", "Label", true, false) + view.root.find_children("*", "Button", true, false):
			if not text.is_visible_in_tree():
				continue
			var rect: Rect2 = text.get_global_rect()
			if not frame.encloses(rect):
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
