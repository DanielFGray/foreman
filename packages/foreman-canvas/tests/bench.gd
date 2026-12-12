## Frame time of the canvas at its heaviest: the busiest Factory reading of a
## recording, with 12 live agent cards on the line.
##
## A recorded fleet seldom has 12 agents at once, so the bench starts 12
## scratch hc terminals of its own, each the size of an agent's pane, with no
## foreman labels (the fleet does not read them), and points 12 tokens of the
## busiest reading at them, running tokens at agent blocks first. The canvas reads terminals
## from the real `hc events` feed and gets the readings through its UI
## client's own parse-and-decode path. The busiest reading and the one before
## it alternate every READING_EVERY seconds, so the measured frames include
## readings arriving and tokens moving.
##
## Vsync is off, so a frame takes as long as it needs. Prints the GPU, p50,
## p99 and the worst frame, and the mean draw calls and primitives a frame
## takes: counts that do not vary with the load other programs put on the
## machine. Exits 1 when p99 reaches BUDGET_MS or when fewer than 12 cards
## went live.
##
## Run on a real GPU, in a 1920×1080 window (scripts/bench starts a headless
## weston of that size for it):
##   godot --resolution 1920x1080 --path . --script res://tests/bench.gd -- <recording.jsonl>
extends SceneTree

const Line := preload("res://src/line.gd")
const FloorPlan := preload("res://src/floor_plan.gd")

## What each bench terminal prints, by `--workload=`: `flood` 200 lines a
## second, `stream` 5 (about an agent writing its answer), `idle` none.
const WORKLOADS := {
	"flood": "while :; do date +%T.%N; ls -l /usr/bin | shuf -n 20; sleep 0.1; done",
	"stream": "while :; do date +%T.%N; sleep 0.2; done",
	"idle": "printf 'idle bench terminal\\n'; exec sleep 3600",
}

## Live cards; `--cards=N` measures another count, to see what one costs.
var CARDS := 12
var workload := "flood"
const WARM := 3.0
const MEASURE := 20.0
const READING_EVERY := 2.0
const BUDGET_MS := 16.7
## The grid of a typical agent terminal on this setup's panes.
const GRID := Vector2i(118, 56)

var canvas
var names := []         # addresses of the bench terminals, to end them


func _init() -> void:
	var args := OS.get_cmdline_user_args()
	if args.is_empty():
		printerr("usage: bench.gd -- <recording.jsonl>")
		quit(2)
		return
	for arg in args:
		if arg.begins_with("--cards="):
			CARDS = int(arg.trim_prefix("--cards="))
		elif arg.begins_with("--workload="):
			workload = arg.trim_prefix("--workload=")
	if not WORKLOADS.has(workload):
		printerr("--workload= takes one of ", WORKLOADS.keys())
		quit(2)
		return
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	RenderingServer.viewport_set_measure_render_time(root.get_viewport_rid(), true)
	Engine.max_fps = 0
	print("GPU: %s (%s), %s" % [RenderingServer.get_video_adapter_name(), RenderingServer.get_video_adapter_vendor(),
		RenderingServer.get_video_adapter_api_version()])

	var recorded := read(args[0])
	var addresses := start_terminals()
	if addresses.size() < CARDS:
		finish(1, "started %d of %d bench terminals" % [addresses.size(), CARDS])
		return
	var project := busiest_project(recorded["busiest"])
	var busiest := pointed(recorded["busiest"], project, recorded["drawings"][project], addresses)
	var before := pointed(recorded["before"], project, recorded["drawings"][project], addresses)

	canvas = load("res://src/canvas.tscn").instantiate()
	canvas.get_node("Ui").url = ""
	root.add_child(canvas)
	await process_frame
	await send("1", busiest)
	# The canvas opens a Pipeline stream per project; each gets its latest value.
	for name in canvas.pipelines:
		if recorded["pipelines"].has(name):
			await send(canvas.pipelines[name]["stream"], recorded["pipelines"][name])
	# Wait for hc to report the bench terminals, then for their cards to go live.
	var t0 := Time.get_ticks_msec()
	while not addresses.all(func(address): return canvas.dot_of.has(address)) and Time.get_ticks_msec() - t0 < 15000:
		await process_frame
	var rects := []
	canvas.show_dots(canvas.belts.get(project, {}).get("tokens", {}).keys())
	for address in addresses:
		if canvas.places.has(address):
			rects.append(canvas.places[address])
	canvas.fit(FloorPlan.bounds(rects).grow(100), true)
	while live() < CARDS and Time.get_ticks_msec() - t0 < 30000:
		await process_frame
	var live_cards := live()
	if live_cards < CARDS:
		print("godotty loaded: %s, zoom %.3f, view %s, window %s, cards %s" % [ClassDB.class_exists("Terminal"), canvas.zoom,
			canvas.view_rect(), canvas.get_viewport_rect().size, FloorPlan.bounds(rects)])
	print("project %s, workload %s: %d tokens, %d cards on the line, %d live" % [
		project, workload, Line.box_of(busiest, project)["tokens"].size(), rects.size(), live_cards])

	# The messages are written before measuring: writing 400 KB of JSON is the
	# server's work, not the canvas's.
	var messages := []
	for value in [before, busiest]:
		messages.append(JSON.stringify({ "_tag": "Chunk", "requestId": "1", "values": [value] }, "", true, true))
	var start := Time.get_ticks_usec()
	var last := start
	var next_reading := WARM
	var flip := false
	var times := PackedFloat64Array()
	var process_ms := 0.0
	var render_cpu_ms := 0.0
	var render_gpu_ms := 0.0
	var draw_calls := 0.0
	var primitives := 0.0
	var readings := 0
	while true:
		await process_frame
		var now := Time.get_ticks_usec()
		var elapsed := (now - start) / 1e6
		if elapsed >= WARM:
			times.append((now - last) / 1000.0)
			process_ms += Performance.get_monitor(Performance.TIME_PROCESS) * 1000.0
			render_cpu_ms += RenderingServer.get_frame_setup_time_cpu() + RenderingServer.viewport_get_measured_render_time_cpu(root.get_viewport_rid())
			render_gpu_ms += RenderingServer.viewport_get_measured_render_time_gpu(root.get_viewport_rid())
			draw_calls += Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME)
			primitives += Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME)
		last = now
		if elapsed >= next_reading:
			flip = not flip
			canvas.ui.receive(messages[0] if flip else messages[1])
			readings += 1
			next_reading += READING_EVERY
		if elapsed >= WARM + MEASURE:
			break
	times.sort()
	var p50 := times[int(times.size() * 0.5)]
	var p99 := times[int(times.size() * 0.99)]
	var over := 0
	for t in times:
		if t >= BUDGET_MS:
			over += 1
	print("%d frames over %.0f s, %d readings: p50 %.2f ms, p99 %.2f ms, worst %.2f ms, %d frames at or over %.1f ms" % [
		times.size(), MEASURE, readings, p50, p99, times[-1], over, BUDGET_MS])
	print("mean per frame: process %.2f ms, render CPU %.2f ms, render GPU %.2f ms (root viewport), %.0f draw calls, %.0f primitives" % [
		process_ms / times.size(), render_cpu_ms / times.size(), render_gpu_ms / times.size(), draw_calls / times.size(), primitives / times.size()])
	var ok := p99 < BUDGET_MS and live_cards >= CARDS
	finish(0 if ok else 1, "" if ok else "p99 %.2f ms, %d live cards" % [p99, live_cards])


## The busiest Factory reading (most tokens in its busiest project), the one
## recorded before it, and the latest Pipeline value of each project.
func read(path: String) -> Dictionary:
	var file := FileAccess.open(path, FileAccess.READ)
	var previous = null
	var out := { "busiest": {}, "before": {}, "pipelines": {}, "drawings": {} }
	var most := -1
	while not file.eof_reached():
		var text := file.get_line()
		if text == "":
			continue
		var entry: Dictionary = JSON.parse_string(text)
		if entry["feed"] == "pipeline":
			out["pipelines"][entry["project"]] = entry["value"]
			out["drawings"][entry["project"]] = entry["value"]["drawing"]
		elif entry["feed"] == "factory":
			var value: Dictionary = entry["value"]
			var tokens: int = Line.box_of(value, busiest_project(value))["tokens"].size()
			if tokens > most:
				most = tokens
				out["busiest"] = value
				out["before"] = previous if previous != null else value
			previous = value
	return out


## The project of `factory`'s box with the most tokens.
static func busiest_project(factory: Dictionary) -> String:
	var best := ""
	var most := -1
	for box in factory["boxes"]:
		if box["tokens"].size() > most:
			best = box["project"]
			most = box["tokens"].size()
	return best


## `reading` with CARDS tokens of `project` pointed at the bench terminals:
## running tokens at agent blocks first, then any token on a block.
func pointed(reading: Dictionary, project: String, drawing: Dictionary, addresses: Array) -> Dictionary:
	var out: Dictionary = reading.duplicate(true)
	var box = Line.box_of(out, project)
	var ranked := []
	for token in box["tokens"]:
		var block = Line.block_of(drawing, token["node"])
		if block == null:
			continue
		ranked.append([0 if token["state"] == "running" and block["kind"] == "agent" else 1, token])
	ranked.sort_custom(func(a, b): return a[0] < b[0])
	for token in box["tokens"]:
		token["terminal"] = null
	for i in mini(CARDS, ranked.size()):
		ranked[i][1]["terminal"] = addresses[i]
	return out


## Starts the bench terminals at an agent's usual grid. `hc run` has no size
## option and starts a terminal at 200×120, which no screen shows 12 of
## readably, so each is started through hc's API (`hc connect`), whose
## `terminal.run` takes a size.
func start_terminals() -> Array:
	var out := []
	DirAccess.make_dir_recursive_absolute(OS.get_user_data_dir())
	var request_file := OS.get_user_data_dir().path_join("bench-run.json")
	for i in CARDS:
		var request := { "jsonrpc": "2.0", "id": 1, "method": "terminal.run", "params": {
			"argv": [ProjectSettings.globalize_path("res://scripts/deadline"), "sh", "-c", WORKLOADS[workload]],
			"name": "canvas-bench-%d-%d" % [OS.get_process_id(), i],
			"cwd": OS.get_user_data_dir(),
			"size": { "cols": GRID.x, "rows": GRID.y },
		} }
		var file := FileAccess.open(request_file, FileAccess.WRITE)
		file.store_string(JSON.stringify(request) + "\n")
		file.close()
		var got := []
		# The user data path holds a space and no quote.
		OS.execute("sh", PackedStringArray(["-c", "hc connect < '%s' | head -n 1" % request_file]), got)
		var reply = JSON.parse_string("".join(got))
		if typeof(reply) == TYPE_DICTIONARY and typeof(reply.get("result")) == TYPE_DICTIONARY:
			names.append(reply["result"]["address"])
			out.append(reply["result"]["address"])
		else:
			printerr("terminal.run: ", "".join(got))
	return out


## How many cards on the lines are live.
func live() -> int:
	var n := 0
	for address in names:
		if canvas.cards.has(address) and canvas.cards[address].is_live():
			n += 1
	return n


func send(id: String, value) -> void:
	canvas.ui.receive(JSON.stringify({ "_tag": "Chunk", "requestId": id, "values": [value] }, "", true, true))
	while not canvas.ui.settled():
		await process_frame


func finish(code: int, why: String) -> void:
	# One budget for the whole teardown. Each workload also has its own
	# deadline in case the server stops answering before receiving a kill.
	if not names.is_empty():
		var cleanup := ProjectSettings.globalize_path("res://scripts/stop-bench-terminals")
		var args := ["--verbose", "--kill-after=1s", "5s", cleanup]
		var result := OS.execute("timeout", PackedStringArray(args + names))
		if result != 0:
			printerr("FAIL bench terminal cleanup exited ", result)
			code = 1
	if why != "":
		printerr("FAIL ", why)
	quit(code)
