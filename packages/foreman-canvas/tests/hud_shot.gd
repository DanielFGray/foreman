## Takes one screenshot of the HUD: the canvas whole, with no terminals (a
## stub feed) and no foreman serve, against the plugin host named by
## `--plugins-url=` (tools/hud-shot.ts starts one over a fixed fleet). It
## waits until at least `--views=N` views are open and no patch has arrived
## for a second, then saves the window to `--out=<file.png>`. It fails, saving
## nothing, when the views do not open in time, so a shot of a half-mounted HUD
## is never taken for the real one.
##
##   xvfb-run godot --path . --script res://tests/hud_shot.gd --resolution WxH -- --url= --plugins-url=ws://… --views=N --out=shot.png
extends SceneTree

const TIMEOUT := 30.0
## How long the views must stay unpatched before the shot.
const QUIET := 1.0

var canvas
var out := ""
var views := 1
var _last_patch := 0.0


func _init() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--out="):
			out = arg.trim_prefix("--out=")
		elif arg.begins_with("--views="):
			views = int(arg.trim_prefix("--views="))
	canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	run()


func run() -> void:
	await process_frame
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
	await RenderingServer.frame_post_draw
	var image := root.get_texture().get_image()
	var err := image.save_png(out)
	if err != OK:
		printerr("hud_shot: could not save %s (%s)" % [out, error_string(err)])
		quit(1)
		return
	print("hud_shot: %s  %dx%d  %d views" % [out, image.get_width(), image.get_height(), canvas.plugins.views.size()])
	quit(0)


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
