## A world slot's view stands at its project's place on the floor, and takes
## part in label placement: views that would draw over each other or over a
## label are dropped by priority, and a shown view stands in for its project's
## name and stats labels.
##
## Drives the real canvas scene over stub terminals: a plugin opens a view in
## the world's slot of a project, and the view stands in that project's header
## band and moves when the project's box moves. Needs a display
## (scripts/test runs it under xvfb-run).
extends SceneTree

const FloorPlan := preload("res://src/floor_plan.gd")

var failures := 0
var count := 0
var canvas
var stub


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	canvas = load("res://src/canvas.tscn").instantiate()
	stub = Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	canvas.get_node("Ui").url = ""
	canvas.get_node("PluginClient").url = ""
	root.add_child(canvas)
	await process_frame

	var terminals := {
		"a0": { "address": "a0", "cols": 80, "rows": 24, "cwd": "/w/alpha" },
		"a1": { "address": "a1", "cols": 80, "rows": 24, "cwd": "/w/alpha" },
	}
	stub.terminals = terminals
	stub.changed.emit(terminals)
	await settle()
	canvas.fit(canvas._all_bounds(), true)
	await settle()

	check("the project has a box", canvas.project_boxes.size() == 1, canvas.project_boxes.size())
	var box: Rect2 = canvas.project_boxes[0]["rect"]
	var name: String = canvas.project_boxes[0]["name"]
	check("the project is named alpha", name == "alpha", name)

	# A plugin opens a view in the world's slot of that project.
	canvas.plugins.apply({ "_tag": "Opened", "view": "card/alpha#1", "slot": "world.project:alpha", "key": "card/test", "title": "Card", "closable": false })
	canvas.plugins.apply({ "_tag": "Patch", "view": "card/alpha#1", "ops": [
		{ "_tag": "Create", "id": 1, "tag": "text" },
		{ "_tag": "Text", "id": 2, "text": "alpha · 2 terminals" },
		{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	] })
	await settle()

	var world: Node2D = canvas.plugins.world
	check("a world view is in the world", world.get_child_count() == 1, world.get_child_count())
	var holder: Node2D = world.get_child(0)
	check("the holder is named for its project", holder.name == "World_alpha", holder.name)
	check("the view is in the holder's list", canvas.plugins.world_list(holder).get_child_count() == 1, canvas.plugins.world_list(holder).get_child_count())

	# The holder stands in the project's header band.
	var header := Vector2(box.position.x + 60.0, box.position.y + 30.0)
	check("a world view stands in the project's header band", holder.position == header, [holder.position, header])

	# The card is at the project's place on the screen: its top-left in screen
	# pixels is the project's header band in screen pixels.
	var card: Control = canvas.plugins.world_list(holder).get_child(0)
	var screen_at: Vector2 = canvas.world_to_screen(holder.position)
	var band_at: Vector2 = canvas.world_to_screen(header)
	check("a world view is at its project's place on the screen", screen_at.distance_to(band_at) < 1.0, [screen_at, band_at])
	canvas.zoom = 0.2
	canvas.goal_zoom = 0.2
	await settle()

	# A card being typed into stays live at any zoom, so the floor lies flat
	# for it: a live terminal is never drawn skewed.
	check("the floor is isometric far out", canvas.tilt == 1.0, canvas.tilt)
	canvas.typing_card = "a0"
	await settle()
	check("the floor is flat while a card is typed into", canvas.tilt == 0.0 and canvas.world.transform == Transform2D.IDENTITY, canvas.tilt)
	canvas.typing_card = ""
	await settle()
	check("the floor tilts again when typing ends", canvas.tilt == 1.0, canvas.tilt)

	# The canvas does not draw the project's name over the view, which carries
	# the name itself.
	check("the canvas knows the project has a world view", canvas.plugins.world_views().has("alpha"), canvas.plugins.world_views().keys())

	# The card scales with the floor, as the project it stands in does: far
	# out, where its text would not read, it is hidden and the project's name
	# stands in for it.
	canvas.zoom = 0.2
	canvas.goal_zoom = 0.2
	await settle()
	check("a world view is drawn at the floor's scale for views", is_equal_approx(holder.scale.x, FloorPlan.VIEW_SCALE), holder.scale)
	check("a world view too small to read is hidden", not holder.visible, holder.visible)
	check("its project's name stands in for it", canvas.labels.shows("name:alpha"), canvas.labels.drawn.map(func(d): return d["id"]))
	canvas.zoom = 1.0
	canvas.goal_zoom = 1.0
	await settle()
	check("a world view keeps its floor scale at another zoom", is_equal_approx(holder.scale.x, FloorPlan.VIEW_SCALE), holder.scale)
	check("a world view that reads is shown", holder.visible, holder.visible)

	# The project moves, so the view moves with it. The project is placed by
	# dragging it; here the spot is what the operator's drag leaves behind.
	canvas.spots["projects"]["alpha"] = Vector2(3000, 2000)
	canvas._relayout(terminals)
	await settle()
	var moved: Rect2 = _box("alpha")
	check("a world view follows its project's box", holder.position == Vector2(moved.position.x + 60.0, moved.position.y + 30.0), [holder.position, moved])

	# A closed view leaves no empty place behind.
	canvas.plugins.apply({ "_tag": "Closed", "view": "card/alpha#1" })
	await settle()
	check("a closed view leaves no holder behind", world.get_child_count() == 0, world.get_child_count())

	await two_views_one_place()
	await dead_connection_frames()
	await crowded_views(terminals)

	print("world: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## Two views in one project's world slot share its place without drawing over
## each other: they stand one under the other, as a HUD slot's views do, and
## the header band grows to hold both. Their text wears a halo of the floor's
## colour, so it reads over a tower or a belt.
func two_views_one_place() -> void:
	for id in ["card/alpha#2", "power/alpha#3"]:
		canvas.plugins.apply({ "_tag": "Opened", "view": id, "slot": "world.project:alpha", "key": "card/test", "title": "Card", "closable": false })
		canvas.plugins.apply({ "_tag": "Patch", "view": id, "ops": [
			{ "_tag": "Create", "id": 1, "tag": "text" },
			{ "_tag": "Text", "id": 2, "text": "%s · 205 tasks · 98M" % id },
			{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
			{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		] })
	canvas.zoom = 1.0
	canvas.goal_zoom = 1.0
	await settle()
	var a: Control = canvas.plugins.views["card/alpha#2"].root
	var b: Control = canvas.plugins.views["power/alpha#3"].root
	var ra := _screen_rect(a)
	var rb := _screen_rect(b)
	check("two views of one project do not draw over each other", ra.size.y > 0.0 and rb.size.y > 0.0 and not ra.intersects(rb), [ra, rb])
	var items: Array = canvas._world_view_items()
	var item: Dictionary = items.filter(func(v): return v["id"] == "view:alpha")[0] if items.any(func(v): return v["id"] == "view:alpha") else {}
	check("the placer's item for the place holds both views", not item.is_empty() and item["rect"].grow(1.0).encloses(ra.merge(rb)), [item, ra, rb])
	var header: Vector2 = canvas.plugins.world_headers().get("alpha", Vector2.ZERO)
	check("the header band holds both views", header.y >= (ra.size.y + rb.size.y) / canvas.zoom - 1.0, [header, ra.size.y + rb.size.y])
	var text: Label = _first_label(a)
	check("a world view's text wears a halo", text != null and text.get_theme_constant("outline_size") > 0, text)
	var bare := a.get_theme_stylebox("hover", "Button")
	check("a world view's button has no frame, as the floor's text has no panel", bare is StyleBoxEmpty, bare)
	for id in ["card/alpha#2", "power/alpha#3"]:
		canvas.plugins.apply({ "_tag": "Closed", "view": id })
	await settle()


## A frame that was on its way when the plugin host's connection dropped
## belongs to a server that no longer holds the view: the canvas closed every
## view at the drop, and a late `Opened` must not stand a card back up that no
## `Patch` or `Closed` will ever reach.
func dead_connection_frames() -> void:
	var client: Node = canvas.get_node("PluginClient")
	var views_id := ""
	for id in client._streams:
		if client._streams[id]["tag"] == "Views":
			views_id = id
	check("the plugins stream Views", views_id != "", client._streams.keys())
	client.receive(JSON.stringify({ "_tag": "Chunk", "requestId": views_id, "values": [
		{ "_tag": "Opened", "view": "card/alpha#9", "slot": "world.project:alpha", "key": "card/test", "title": "Card", "closable": false },
	] }))
	client._lost("the host went away")
	await settle()
	check("a frame of a dropped connection opens no view", not canvas.plugins.views.has("card/alpha#9"), canvas.plugins.views.keys())
	if canvas.plugins.views.has("card/alpha#9"):
		canvas.plugins.apply({ "_tag": "Closed", "view": "card/alpha#9" })


## A Control's rectangle on the screen, through the camera and the holder's scale.
func _screen_rect(control: Control) -> Rect2:
	var xf := control.get_global_transform_with_canvas()
	return Rect2(xf.origin, control.size * xf.get_scale())


func _first_label(node: Node) -> Label:
	if node is Label:
		return node
	for child in node.get_children():
		var found := _first_label(child)
		if found != null:
			return found
	return null


## Four projects, each with a wide world view. From far out no view reads, so
## none is shown and the names stand in. Nearer, each view stands in its own
## header band: nothing drawn touches anything else drawn, and a shown view's
## project has no name or stats label of its own.
func crowded_views(terminals: Dictionary) -> void:
	var names := ["alpha", "bravo", "charlie", "delta"]
	for name in names:
		for i in 2:
			terminals["%s%d" % [name, i]] = { "address": "%s%d" % [name, i], "cols": 80, "rows": 24, "cwd": "/w/" + name }
	stub.terminals = terminals
	stub.changed.emit(terminals)
	canvas.spots = FloorPlan.no_spots()
	await settle()
	for name in names:
		var id := "facts/%s#1" % name
		canvas.plugins.apply({ "_tag": "Opened", "view": id, "slot": "world.project:" + name, "key": "card/test", "title": "Card", "closable": false })
		canvas.plugins.apply({ "_tag": "Patch", "view": id, "ops": [
			{ "_tag": "Create", "id": 1, "tag": "text" },
			{ "_tag": "Text", "id": 2, "text": "%s · 12 queued · 3 writing · 4 blocked · a long line of facts" % name },
			{ "_tag": "Insert", "parent": 1, "id": 2, "before": null },
			{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
		] })
	canvas.fit(canvas._all_bounds(), true)
	canvas.zoom = 0.05
	canvas.goal_zoom = 0.05
	await settle()
	var holders: Dictionary = canvas.plugins.world_views()
	check("no view is shown from far out", names.all(func(n): return not holders[n].visible), names.map(func(n): return holders[n].visible))
	canvas.zoom = 0.4
	canvas.goal_zoom = 0.4
	await settle()
	var drawn: Array = canvas.labels.drawn
	var shown := names.filter(func(n): return holders[n].visible)
	check("views that read are shown", not shown.is_empty(), shown)
	check("the views shown are the ones the placer placed", names.all(func(n): return holders[n].visible == drawn.any(func(d): return d["id"] == "view:" + n)), drawn.map(func(d): return d["id"]))
	var clashes := 0
	for i in drawn.size():
		for j in range(i + 1, drawn.size()):
			if drawn[i]["rect"].intersects(drawn[j]["rect"]):
				clashes += 1
	check("no view or label touches another", clashes == 0, clashes)
	check("a shown view's project draws no name or stats of its own", shown.all(func(n): return not drawn.any(func(d): return d["id"] in ["name:" + n, "stats:" + n])), drawn.map(func(d): return d["id"]))
	# A view with nothing to show hides its own root, and takes no place.
	canvas.plugins.apply({ "_tag": "Opened", "view": "keys/alpha#1", "slot": "world.project:echo", "key": "card/test", "title": "Card", "closable": false })
	canvas.plugins.apply({ "_tag": "Patch", "view": "keys/alpha#1", "ops": [
		{ "_tag": "Create", "id": 1, "tag": "key" },
		{ "_tag": "Prop", "id": 1, "name": "chord", "value": "ctrl+k" },
		{ "_tag": "Insert", "parent": 0, "id": 1, "before": null },
	] })
	await settle()
	check("a hidden view takes no place among the labels", not canvas._world_view_items().any(func(v): return v["id"] == "view:echo"), canvas._world_view_items().map(func(v): return v["id"]))
	canvas.plugins.apply({ "_tag": "Closed", "view": "keys/alpha#1" })

	# Only a placed view stands in for its project's name: one the placer
	# drops (here, off the screen) leaves the name to be placed like any label.
	canvas.fit(_box("alpha"), true)
	await settle()
	var name_label: Dictionary = canvas._scene["labels"].filter(func(l): return l["id"] == "name:alpha")[0]
	var gone := { "id": "view:alpha", "kind": "view", "rect": Rect2(-9000, -9000, 100, 20), "priority": 100, "covers": ["name:alpha", "stats:alpha"] }
	canvas.labels.place([gone, name_label], canvas.world_to_screen, Rect2(Vector2.ZERO, canvas.get_viewport_rect().size), [])
	check("a dropped view leaves its project's name to the placer", canvas.labels.shows("name:alpha") and not canvas.labels.shows("view:alpha"), canvas.labels.drawn.map(func(d): return d["id"]))


func _box(project: String) -> Rect2:
	for box in canvas.project_boxes:
		if box["name"] == project:
			return box["rect"]
	return Rect2()


func settle() -> void:
	for i in 30:
		await process_frame


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
