## Frame time of the whole canvas while the camera pans and zooms over the
## live floor: the scripted sweep of tests/fixtures/sweep.json, which a web
## front end can replay over the same floor to compare.
##
## The canvas runs whole against the running `foreman serve`, its plugin host
## and the real `hc events` feed, so it draws the operator's own projects and
## pipelines, and the cards the sweep passes go live by the canvas's own level
## of detail (`hc attach --observe`, which neither types nor resizes). It is
## read only: the foreman client drops every call (a CanvasPlace the canvas
## would send to forget a stale spot, say) and counts them, and the plugin
## client passes only the calls the host keeps per connection. It opens no terminal, and
## scripts/sweep gives it scratch config and data folders, so it reads none of
## the operator's saved views and writes none.
##
## Startup is timed from BAKEOFF_T0_MS (epoch ms, set just before godot
## starts) to the first frame that draws the floor, and to the first that
## draws a Factory reading. `--start-only`
## quits there, so a second run on the same data folder times a reload with
## Godot's shader cache warm.
##
## The camera stands where the sweep puts it at each frame's start, before the
## canvas's own _process runs, so each frame does the work an operator's pan
## or zoom does: labels placed again, plugin views moved, the tilt changed,
## cards going live or dark. Vsync stays on unless `--vsync=disabled`, which
## times each frame uncapped.
##
## Writes every frame to `--out=<file.json>`: its delta, its segment, the
## zoom, the process and render times Godot measures, and the live cards.
##   godot --path . --script res://tests/sweep.gd -- --out=<file> [--start-only] [--focus=<project>] [--vsync=disabled]
extends SceneTree

const FloorPlan := preload("res://src/floor_plan.gd")
const Bands := preload("res://src/bands.gd")
const ReadOnlyClient := preload("res://tests/read_only_client.gd")

## foreman serve can take tens of seconds to send its first Factory reading.
const SETTLE_TIMEOUT := 90.0
const QUIET := 1.0

var canvas
var out := ""
var start_only := false
var focus := ""
var t0_ms := 0


func _init() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--out="):
			out = arg.trim_prefix("--out=")
		elif arg == "--start-only":
			start_only = true
		elif arg.begins_with("--focus="):
			focus = arg.trim_prefix("--focus=")
		elif arg == "--vsync=disabled":
			DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
			Engine.max_fps = 0
	t0_ms = int(OS.get_environment("BAKEOFF_T0_MS"))
	if out == "" or t0_ms == 0:
		printerr("usage: BAKEOFF_T0_MS=<epoch ms> godot --script res://tests/sweep.gd -- --out=<file.json>")
		quit(2)
		return
	canvas = load("res://src/canvas.tscn").instantiate()
	for client in ["Ui", "PluginClient"]:
		var node: Node = canvas.get_node(client)
		var url: String = node.url
		var url_arg: String = node.url_arg
		node.set_script(ReadOnlyClient)
		node.url = url
		node.url_arg = url_arg
	# The plugin host keeps each connection's camera, floor, focus, selection
	# and actions apart; an Event (a press in a view) would reach a plugin.
	canvas.get_node("PluginClient").allowed = ["Floor", "Camera", "Focus", "Selection", "Actions", "Room"]
	root.add_child(canvas)
	run()


func run() -> void:
	RenderingServer.viewport_set_measure_render_time(root.get_viewport_rid(), true)
	# Two marks: the first frame that draws the floor (the terminals' boxes
	# come from hc before foreman answers), and the first that draws a Factory
	# reading, which waits on the server.
	var first_frame := -1
	var started := -1
	var waited := Time.get_ticks_msec()
	while Time.get_ticks_msec() - waited < SETTLE_TIMEOUT * 1000.0:
		await process_frame
		var since := int(Time.get_unix_time_from_system() * 1000.0) - t0_ms
		if first_frame < 0 and not canvas.project_boxes.is_empty():
			first_frame = since
		if not canvas.factory.is_empty() and not canvas.project_boxes.is_empty() and not canvas._scene.is_empty():
			started = since
			break
	if started < 0:
		finish(1, {}, "no Factory reading drawn in %.0f s; is foreman serve running?" % SETTLE_TIMEOUT)
		return
	print("first floor frame %d ms, first Factory frame %d ms after launch" % [first_frame, started])
	if start_only:
		finish(0, { "first_frame_ms": first_frame, "start_ms": started }, "")
		return
	await settle()
	if focus == "":
		focus = busiest()
	var sweep := load_sweep()
	var views := keyframes(sweep)
	if views.is_empty():
		finish(1, {}, "no project %s on the floor" % focus)
		return
	var counts := count()
	print("floor: %s; focus %s" % [JSON.stringify(counts), focus])

	var frames := []
	var start := Time.get_ticks_usec()
	var last := start
	var total := 0.0
	for view in views:
		total += view["seconds"]
	while true:
		await process_frame
		var now := Time.get_ticks_usec()
		var t := (now - start) / 1e6 - float(sweep["warm"])
		var at := camera_at(views, t)
		canvas.anchor = null
		canvas.zoom = at["zoom"]
		canvas.goal_zoom = at["zoom"]
		canvas.pos = at["pos"]
		canvas.goal_pos = at["pos"]
		# The camera never stands still long enough to snap to a font's zoom.
		canvas._still = 0.0
		if t >= 0.0:
			frames.append({
				"t": snappedf(t, 0.0001),
				"dt": (now - last) / 1000.0,
				"seg": at["seg"],
				"zoom": snappedf(at["zoom"], 0.0001),
				"process": Performance.get_monitor(Performance.TIME_PROCESS) * 1000.0,
				"render_cpu": RenderingServer.get_frame_setup_time_cpu() + RenderingServer.viewport_get_measured_render_time_cpu(root.get_viewport_rid()),
				"render_gpu": RenderingServer.viewport_get_measured_render_time_gpu(root.get_viewport_rid()),
				"draw_calls": Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME),
				"live": live_cards(),
				"labels": canvas.labels.drawn.size(),
			})
		last = now
		if t >= total:
			break
	var dts := PackedFloat64Array()
	for frame in frames:
		dts.append(frame["dt"])
	dts.sort()
	print("%d frames over %.1f s: p50 %.2f ms, p99 %.2f ms, max %.2f ms" % [
		dts.size(), total, dts[int(dts.size() * 0.5)], dts[int(dts.size() * 0.99)], dts[-1]])
	finish(0, {
		"first_frame_ms": first_frame, "start_ms": started, "focus": focus, "counts": counts, "frames": frames,
		"gpu": "%s (%s), %s" % [RenderingServer.get_video_adapter_name(), RenderingServer.get_video_adapter_vendor(), RenderingServer.get_video_adapter_api_version()],
		"window": [root.size.x, root.size.y],
		"dropped_calls": canvas.ui.dropped + canvas.get_node("PluginClient").dropped,
	}, "")


## Waits until every project's drawing has arrived and the plugins' views have
## stopped patching for QUIET seconds, then QUIET more for the cards to settle.
func settle() -> void:
	var waited := Time.get_ticks_msec()
	var last_patch := [Time.get_ticks_msec()]
	var watched := {}
	while Time.get_ticks_msec() - waited < SETTLE_TIMEOUT * 1000.0:
		await process_frame
		for view in canvas.plugins.views.values():
			if not watched.has(view):
				watched[view] = true
				view.patched.connect(func(): last_patch[0] = Time.get_ticks_msec())
		var drawn: bool = canvas.pipelines.values().all(func(p): return not p["drawing"].is_empty())
		if drawn and Time.get_ticks_msec() - last_patch[0] > QUIET * 1000.0:
			break
	var missing: Array = canvas.pipelines.keys().filter(func(name): return canvas.pipelines[name]["drawing"].is_empty())
	print("settled in %d ms; no drawing yet for %s; %d views" % [Time.get_ticks_msec() - waited, missing, canvas.plugins.views.size()])
	await create_timer(QUIET).timeout


## The project with the most cards: the sweep's close views go live there.
func busiest() -> String:
	var tally := {}
	for address in canvas.project_of:
		tally[canvas.project_of[address]] = tally.get(canvas.project_of[address], 0) + 1
	var best := ""
	for project in tally:
		if best == "" or tally[project] > tally[best]:
			best = project
	return best


func load_sweep() -> Dictionary:
	return JSON.parse_string(FileAccess.get_file_as_string("res://tests/fixtures/sweep.json"))


## Each view of the sweep as the camera's floor point and zoom, fitted by the
## canvas's own `fit` so the tilt at each zoom counts.
func keyframes(sweep: Dictionary) -> Array:
	var box: Dictionary = canvas._box_of(focus)
	if box.is_empty():
		return []
	# The close view frames one card, so the camera comes near enough for
	# cards to go live whatever size the project's terminals are.
	var card: Rect2 = box["rect"]
	var largest := ""
	for address in canvas.project_of:
		if canvas.project_of[address] != focus or not canvas.places.has(address):
			continue
		var r: Rect2 = canvas.places[address]
		var best: float = canvas.places[largest].get_area() if largest != "" else -1.0
		if r.get_area() > best or (r.get_area() == best and address < largest):
			largest = address
			card = r.grow(100)
	var targets := {
		"floor": canvas._all_bounds(),
		"project": box["rect"].grow(FloorPlan.PROJECT_MARGIN),
		"card": card,
	}
	var was := [canvas.pos, canvas.zoom, canvas.goal_pos, canvas.goal_zoom]
	var screen: Vector2 = canvas.get_viewport_rect().size
	var views := []
	for view in sweep["views"]:
		canvas.fit(targets[view["to"]], true)
		var z: float = canvas.goal_zoom * float(view.get("zoom", 1.0))
		var xf := Bands.floor_transform(Bands.tilt(z))
		var pan: Array = view.get("pan", [0.0, 0.0])
		var p: Vector2 = xf.affine_inverse() * (xf * canvas.goal_pos + Vector2(pan[0], pan[1]) * screen / z)
		views.append({ "name": view["name"], "seconds": float(view["seconds"]), "pos": p, "zoom": z })
	canvas.pos = was[0]
	canvas.zoom = was[1]
	canvas.goal_pos = was[2]
	canvas.goal_zoom = was[3]
	return views


## Where the camera stands `t` seconds into the sweep: the first view before
## it starts, the last after it ends, and between two views a smoothstep.
static func camera_at(views: Array, t: float) -> Dictionary:
	if t <= 0.0:
		return { "pos": views[0]["pos"], "zoom": views[0]["zoom"], "seg": "warm" }
	var from: Dictionary = views[0]
	var begin := 0.0
	for view in views:
		var end: float = begin + view["seconds"]
		if t < end:
			var s := smoothstep(0.0, 1.0, (t - begin) / view["seconds"])
			return {
				"pos": from["pos"].lerp(view["pos"], s),
				"zoom": exp(lerpf(log(from["zoom"]), log(view["zoom"]), s)),
				"seg": view["name"],
			}
		from = view
		begin = end
	return { "pos": from["pos"], "zoom": from["zoom"], "seg": "end" }


## What the floor holds, so two front ends can show they drew the same thing.
func count() -> Dictionary:
	var blocks := 0
	var tokens := 0
	for name in canvas.belts:
		blocks += canvas.belts[name]["drawing"]["blocks"].size()
		tokens += canvas.belts[name]["tokens"].size()
	return {
		"projects": canvas.project_boxes.size(), "lines": canvas.belts.size(), "blocks": blocks,
		"tokens": tokens, "cards": canvas.cards.size(), "labels": canvas._scene["labels"].size(),
		"plugin_views": canvas.plugins.world_views().size(),
	}


func live_cards() -> int:
	var n := 0
	for address in canvas.cards:
		if canvas.cards[address].is_live():
			n += 1
	return n


func finish(code: int, result: Dictionary, why: String) -> void:
	if not result.is_empty():
		var file := FileAccess.open(out, FileAccess.WRITE)
		file.store_string(JSON.stringify(result))
		file.close()
	if why != "":
		printerr("FAIL ", why)
	quit(code)
