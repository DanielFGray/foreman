## Takes screenshots of a fixed floor (tools/floor-shot.ts serves the plugin
## host and passes the fixture): the whole floor, one project, that project's
## line up close, a project with one card, and the whole floor with the
## pointer over one project. The canvas runs whole, with a stub terminal feed
## and no foreman serve: the reading and each project's drawing go in as the
## UI client would hand them over. It waits until at least `--views=N` views
## are open and quiet, as hud_shot.gd does. No card goes live: the level of
## detail never runs, so no `hc attach` starts for the fixture's made-up
## addresses, whatever the zoom.
##
## At each shot it checks that no item draws over another: no two drawn labels
## or world views touch, and inside each project the tower, the line, the
## cards and the world view stand clear of each other. It saves each shot
## before it checks, so a failure can be seen.
##
##   xvfb-run godot --path . --script res://tests/floor_shot.gd --resolution WxH -- --url= --plugins-url=ws://… --views=N --fixture=<json> --out=<dir> [--prefix=p]
extends SceneTree

const FloorPlan := preload("res://src/floor_plan.gd")
const TIMEOUT := 30.0
const QUIET := 1.0

var canvas
var out := ""
var prefix := ""
var views := 1
var fixture := {}
var failures := 0
var _last_patch := 0.0


func _init() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--out="):
			out = arg.trim_prefix("--out=")
		elif arg.begins_with("--prefix="):
			prefix = arg.trim_prefix("--prefix=")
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
	root.add_child(canvas)
	run(stub)


func run(stub: Node) -> void:
	RenderingServer.render_loop_enabled = false
	await process_frame
	# The level of detail starts a live terminal per card in view; it never runs here.
	canvas._lod_wait = INF
	canvas._on_factory(fixture["factory"])
	for box in fixture["factory"]["boxes"]:
		canvas._on_pipeline(box["project"], { "drawing": fixture["drawing"] })
	stub.terminals = fixture["terminals"]
	canvas._on_terminals(fixture["terminals"])
	var waited := 0.0
	while canvas.plugins.views.size() < views and waited < TIMEOUT:
		await create_timer(0.1).timeout
		waited += 0.1
	if canvas.plugins.views.size() < views:
		printerr("floor_shot: %d views open of the %d asked for" % [canvas.plugins.views.size(), views])
		quit(1)
		return
	for view in canvas.plugins.views.values():
		view.patched.connect(func(): _last_patch = Time.get_ticks_msec() / 1000.0)
	_last_patch = Time.get_ticks_msec() / 1000.0
	while Time.get_ticks_msec() / 1000.0 - _last_patch < QUIET and waited < TIMEOUT:
		await create_timer(0.1).timeout
		waited += 0.1
	var focus: String = fixture["focus"]
	await fit(func(): return canvas._all_bounds())
	shoot("1-floor")
	expect(canvas.world.hovered == "", "with no project under the pointer, no belt is drawn")
	await fit(func(): return canvas._box_of(focus)["rect"].grow(FloorPlan.PROJECT_MARGIN))
	shoot("2-project")
	await fit(func(): return Rect2(canvas.belts[focus]["origin"], canvas.belts[focus]["size"]))
	shoot("3-close")
	await fit(func(): return canvas._box_of(fixture["narrow"])["rect"].grow(FloorPlan.PROJECT_MARGIN))
	shoot("4-narrow")
	await fit(func(): return canvas._all_bounds())
	var over: Rect2 = canvas._box_of(fixture["hovered"])["rect"]
	point_at(canvas.world_to_screen(over.get_center()))
	await settle()
	shoot("5-hover")
	expect(canvas.world.hovered == fixture["hovered"], "the project under the pointer has its belts drawn")
	# Over the project's own card the project is still hovered; the card is part of it.
	await fit(func(): return canvas._box_of(fixture["focus"])["rect"].grow(FloorPlan.PROJECT_MARGIN))
	var card: Rect2 = canvas.labels.drawn.filter(func(d): return d["id"] == "view:" + focus)[0]["rect"]
	point_at(card.get_center())
	await settle()
	expect(canvas.world.hovered == focus, "over a project's own world view, that project is hovered")
	# A camera that moves under a still pointer moves the hover with it.
	await fit(func(): return canvas._box_of(fixture["narrow"])["rect"].grow(FloorPlan.PROJECT_MARGIN))
	expect(canvas.world.hovered == fixture["narrow"], "a camera move under a still pointer moves the hover")
	quit(0 if failures == 0 else 1)


func expect(ok: bool, what: String) -> void:
	if not ok:
		failures += 1
		printerr("floor_shot: FAIL: " + what)


## Fits the camera to the rect `area` answers.
func fit(area: Callable) -> void:
	canvas.fit(area.call(), true)
	await settle()


## Frames for the camera and the label placer to settle.
func settle() -> void:
	for i in 30:
		await process_frame
	canvas.rest_camera()
	for i in 5:
		await process_frame


## Moves the display's pointer to `at`, as the operator's hand would: the
## canvas reads where the pointer is, so a pushed event alone does not move it.
func point_at(at: Vector2) -> void:
	Input.warp_mouse(at)


func shoot(name: String) -> void:
	RenderingServer.force_draw()
	var file := out.path_join("%sfloor-%s.png" % [prefix, name])
	var err := root.get_texture().get_image().save_png(file)
	if err != OK:
		printerr("floor_shot: could not save %s (%s)" % [file, error_string(err)])
		failures += 1
		return
	print("floor_shot: %s  zoom %.3f  at %.1fs" % [file, canvas.zoom, Time.get_ticks_msec() / 1000.0])
	for fault in faults():
		failures += 1
		printerr("floor_shot: FAIL at %s: %s" % [name, fault])


## What the floor must not show at any zoom: two placed labels or world views
## that touch, and, inside one project, two of its parts that overlap on
## screen: its tower (with its height), its line, its cards and its world
## view. Parts are compared as the polygons they cover on screen, so two
## rectangles of the tilted floor that only share a bounding box do not count.
func faults() -> Array:
	var out_faults := []
	var drawn: Array = canvas.labels.drawn
	for i in drawn.size():
		for j in range(i + 1, drawn.size()):
			if drawn[i]["rect"].intersects(drawn[j]["rect"]):
				out_faults.append("%s overlaps %s" % [drawn[i]["id"], drawn[j]["id"]])
	for box in canvas.project_boxes:
		var parts := parts_of(box["name"])
		var names := parts.keys()
		for i in names.size():
			for j in range(i + 1, names.size()):
				if not Geometry2D.intersect_polygons(parts[names[i]], parts[names[j]]).is_empty():
					out_faults.append("%s: %s overlaps %s" % [box["name"], names[i], names[j]])
	return out_faults


## The screen polygons of one project's parts, by name, each shrunk by a pixel
## so parts that only touch do not count.
func parts_of(project: String) -> Dictionary:
	var parts := {}
	var tower = canvas.towers.tower("project:" + project)
	if tower != null and tower.visible:
		var points := PackedVector2Array()
		for p in tower._base:
			points.append(canvas.flat_to_screen(tower.position + p))
			points.append(canvas.flat_to_screen(tower.position + p - Vector2(0, tower.lift())))
		parts["tower"] = _shrunk(Geometry2D.convex_hull(points))
	if canvas.belts.has(project):
		var line: Dictionary = canvas.belts[project]
		parts["line"] = _on_screen(Rect2(line["origin"], line["size"]))
	# A deck's cards lie on each other by design; its top card stands for it.
	var under := {}
	for deck in canvas.decks:
		for address in deck["cards"].slice(0, -1):
			under[address] = true
	for address in canvas.places:
		if canvas.project_of.get(address) == project and not canvas.dot_of.has(address) and not under.has(address):
			parts["card " + address] = _on_screen(canvas.places[address])
	for label in canvas.labels.drawn:
		if label["id"] == "view:" + project:
			var r: Rect2 = label["rect"]
			parts["view"] = _shrunk(PackedVector2Array([r.position, Vector2(r.end.x, r.position.y), r.end, Vector2(r.position.x, r.end.y)]))
	return parts


## A floor rectangle's corners on screen.
func _on_screen(area: Rect2) -> PackedVector2Array:
	var points := PackedVector2Array()
	for corner in [area.position, Vector2(area.end.x, area.position.y), area.end, Vector2(area.position.x, area.end.y)]:
		points.append(canvas.world_to_screen(corner))
	return _shrunk(points)


static func _shrunk(polygon: PackedVector2Array) -> PackedVector2Array:
	var out := Geometry2D.offset_polygon(polygon, -1.0)
	return out[0] if not out.is_empty() else PackedVector2Array()


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
