## Replays a recording (`tools/record.ts`) through the canvas and checks,
## after every Factory value and every Pipeline value, for every project's
## line whose streams have both spoken, each token stands inside the block
## foreman placed it at (its `node`, matched by block id or a composite's `covers`), a token
## at no block is not drawn, and each agent card on the line is the terminal
## a token at that block names, under that block. Then it tours the result at
## each band (overview, floor, live, 1:1), at 1920x1080, and saves a screenshot
## of each. At every band no two drawn labels intersect; the floor is
## isometric at the first two bands and flat at the last two; the busiest
## block of any line is the tallest stack; a project with work stands higher than an idle one;
## and each `Factory.links` entry has one belt. The tour looks at the busiest
## project's line.
##
## The canvas runs whole, with its UI client unconnected: each recorded value
## goes in as the Chunk the server would send, through the client's own
## parse-and-decode path, and each hc line through the terminal fold. A
## Pipeline stream gets the latest recorded value of its project when the
## canvas opens it, as the server pushes one at once.
##
## Run under a display of at least 1920x1080 (the tokens are read back from the
## towers that draw them):
##   xvfb-run godot --path . --script res://tests/tour.gd -- <recording.jsonl> [<screenshot dir>]
extends SceneTree

const Terminals := preload("res://src/terminals.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const Line := preload("res://src/line.gd")
const Bands := preload("res://src/bands.gd")

var failures := 0
var count := 0
var readings := 0
var tokens_on_blocks := 0
var tokens_off := 0
var cards_checked := 0
var live_checked := 0
var canvas
var stub: Node


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		if failures <= 20:
			printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	# Positional arguments only: flags such as --url= are the canvas's own.
	var args := Array(OS.get_cmdline_user_args()).filter(func(a): return not a.begins_with("--"))
	if args.is_empty():
		printerr("usage: tour.gd -- <recording.jsonl> [<screenshot dir>]")
		quit(2)
		return
	root.size = Vector2i(1920, 1080)
	canvas = load("res://src/canvas.tscn").instantiate()
	stub = Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	canvas.get_node("Ui").url = ""
	root.add_child(canvas)
	await process_frame
	check("the window is 1920x1080", Vector2i(canvas.get_viewport_rect().size) == Vector2i(1920, 1080), canvas.get_viewport_rect().size)

	var latest_pipeline := {}
	var served := {}   # project -> the Pipeline stream id the canvas has been sent a value on
	var latest_factory := {}
	var file := FileAccess.open(args[0], FileAccess.READ)
	while not file.eof_reached():
		var text := file.get_line()
		if text == "":
			continue
		var entry: Dictionary = JSON.parse_string(text)
		match entry["feed"]:
			"hc":
				stub.terminals = Terminals.fold(stub.terminals, entry["line"])
				stub.changed.emit(stub.terminals)
			"pipeline":
				var name: String = entry["project"]
				latest_pipeline[name] = entry["value"]
				if canvas.pipelines.has(name):
					served[name] = canvas.pipelines[name]["stream"]
					await _send(served[name], entry["value"])
					await process_frame
					check_reading(latest_factory, name, entry["value"])
			"factory":
				await _send("1", entry["value"])
				# The canvas opens a Pipeline stream for each project that arrives.
				for name in canvas.pipelines:
					if served.get(name) != canvas.pipelines[name]["stream"] and latest_pipeline.has(name):
						served[name] = canvas.pipelines[name]["stream"]
						await _send(served[name], latest_pipeline[name])
				await process_frame
				latest_factory = entry["value"]
				for name in canvas.pipelines:
					if latest_pipeline.has(name):
						check_reading(latest_factory, name, latest_pipeline[name])
	check("checked at least one reading", readings > 0)
	check("checked at least one agent card", cards_checked > 0, "no token named a terminal the hc capture holds")
	await check_live_cards()
	if args.size() > 1:
		await tour(args[1])
	print("%d readings, %d tokens on blocks, %d tokens at no block, %d agent cards, %d of them live; %d checks, %d failed" % [
		readings, tokens_on_blocks, tokens_off, cards_checked, live_checked, count, failures])
	quit(1 if failures > 0 else 0)


## Hands one value to the canvas's client as the server's Chunk for stream
## `id`, and waits until the client has decoded and delivered it.
func _send(id: String, value) -> void:
	# Full precision: Godot's default writes floats short, and the check
	# compares the canvas's value with the recorded one.
	canvas.ui.receive(JSON.stringify({ "_tag": "Chunk", "requestId": id, "values": [value] }, "", true, true))
	while not canvas.ui.settled():
		await process_frame


## The checks for one reading, with the camera flat, where a token's flat place is its floor place.
## The expected block comes from the recording
## alone: the token's `node` and the drawing's blocks.
func check_reading(factory: Dictionary, project: String, shown: Dictionary) -> void:
	if factory.is_empty():
		return
	readings += 1
	check("reading decoded", canvas.factory == factory, canvas.factory_note)
	check("drawing of %s decoded" % project, canvas.pipelines[project]["drawing"] == shown["drawing"], canvas.factory_note)
	var drawing: Dictionary = shown["drawing"]
	var box := {}
	for one in factory["boxes"]:
		if one["project"] == project:
			box = one
	if box.is_empty():
		return
	look(0.5, canvas.pos)
	var line: Dictionary = canvas.belts.get(project, {})
	check("%s's line is laid out" % project, not line.is_empty())
	if line.is_empty():
		return
	var origin: Vector2 = line["origin"]
	var drawn_all: Dictionary = canvas.drawn_tokens()
	var s: float = line["scale"]
	check("%s's line fits its region" % project, s <= Line.SCALE and line["size"].x <= canvas._box_of(project)["rect"].size.x + 1.0, [s, line["size"], canvas._box_of(project)["rect"]])
	var by_terminal := {}
	for token in box["tokens"]:
		var block = _block(drawing, token["node"])
		var drawn: Vector2 = drawn_all[token["key"]]["at"] if drawn_all.has(token["key"]) else Vector2.INF
		if token["node"] == null:
			tokens_off += 1
			check("token at no block is not drawn", drawn == Vector2.INF, token["key"])
			continue
		if block == null:
			check("drawing has the block of %s" % token["key"], false, token["node"])
			continue
		tokens_on_blocks += 1
		var rect := _scaled(block, s)
		check("token inside its block", drawn != Vector2.INF and rect.has_point(drawn - origin),
			"%s at %s, block %s %s" % [token["key"], drawn, block["id"], rect])
		if token["terminal"] != null:
			by_terminal[token["terminal"]] = block
	# Every card on the line, in both directions.
	var on_line: Dictionary = line["blocks"]
	for terminal in by_terminal:
		if not stub.terminals.has(terminal):
			continue
		cards_checked += 1
		var block: Dictionary = by_terminal[terminal]
		check("card %s on the line" % terminal, on_line.has(terminal) and canvas.cards.has(terminal))
		if not on_line.has(terminal) or not canvas.cards.has(terminal):
			continue
		check("card %s at its token's block" % terminal, on_line[terminal]["block"] == block["id"],
			"%s, token at %s" % [on_line[terminal]["block"], block["id"]])
		var card_rect: Rect2 = canvas.places[terminal]
		check("card %s stands below the drawing" % terminal,
			card_rect.position.y >= origin.y + float(drawing["height"]) * s, card_rect)
		var leader_ok := false
		for leader in line["leaders"]:
			if leader["block"] == block["id"] and _scaled(block, s).grow(1.0).has_point(leader["from"]):
				leader_ok = leader["to"].y <= card_rect.position.y - origin.y + 1.0
		check("a leader joins card %s to its block" % terminal, leader_ok)
	for terminal in on_line:
		check("card %s on the line is a token's terminal" % terminal, by_terminal.has(terminal),
			"no token of %s names it" % project)


## Zooms to the toured line's cards and checks that each card that goes live
## attaches to the terminal its token names.
func check_live_cards() -> void:
	var on_line: Dictionary = canvas.belts.get(toured(), {}).get("blocks", {})
	if on_line.is_empty():
		return
	var rects := []
	for terminal in on_line:
		rects.append(canvas.places[terminal])
	canvas.fit(FloorPlan.bounds(rects), true)
	await frames(60)
	for terminal in on_line:
		var card = canvas.cards[terminal]
		if not card.is_live():
			continue
		live_checked += 1
		var script := FileAccess.get_file_as_string(card._terminal.shell)
		check("live card %s attaches to its token's terminal" % terminal, ("'%s'" % terminal) in script, script)


static func _block(drawing: Dictionary, node):
	if node == null:
		return null
	for block in drawing["blocks"]:
		if block["id"] == node or node in block.get("covers", []):
			return block
	return null


static func _scaled(block: Dictionary, s: float) -> Rect2:
	return Rect2(Vector2(block["x"], block["y"]) * s, Vector2(block["w"], block["h"]) * s)


## The project whose line the tour looks at: the one with the most tokens
## among those the canvas draws a line for.
func toured() -> String:
	var best := ""
	for box in canvas.factory.get("boxes", []):
		if canvas.belts.has(box["project"]) and (best == "" or box["tokens"].size() > Line.box_of(canvas.factory, best)["tokens"].size()):
			best = box["project"]
	return best


## The four bands, each with a zoom inside it.
func bands() -> Array:
	return [[Bands.OVERVIEW, 0.1], [Bands.FLOOR, 0.17], [Bands.LIVE, 0.3], [Bands.EXACT, canvas._snapped_zoom(1.0)]]


## Looks at the project's line from each band: what each band must show, and a
## screenshot to look at by eye.
func tour(out: String) -> void:
	DirAccess.make_dir_recursive_absolute(out)
	var factory: Dictionary = canvas.factory
	check_stands(factory)
	var project := toured()
	var centre: Vector2 = canvas._box_of(project).get("rect", Rect2()).get_center()
	var cards: Dictionary = canvas.belts.get(project, {}).get("blocks", {})
	var at_card: Vector2 = centre if cards.is_empty() else canvas.places[cards.keys()[0]].get_center()
	for one in bands():
		look(one[1], centre if one[0] in [Bands.OVERVIEW, Bands.FLOOR] else at_card)
		await frames(20)
		var band: String = one[0]
		var snapped: bool = band == Bands.EXACT
		check("%s: the zoom is in the band" % band, Bands.band_of(canvas.zoom, snapped) == band, canvas.zoom)
		if band in [Bands.OVERVIEW, Bands.FLOOR]:
			check("%s: the floor is isometric" % band, canvas.tilt == 1.0 and canvas.world.transform != Transform2D.IDENTITY, canvas.tilt)
		else:
			check("%s: the floor is flat" % band, canvas.tilt == 0.0 and canvas.world.transform == Transform2D.IDENTITY, canvas.tilt)
		check_labels(band, project)
		shot(out, "%d-%s" % [bands().find(one) + 1, band.replace(":", "to")])
	if not cards.is_empty():
		canvas.fit(canvas.places[cards.keys()[0]], true)
		await frames(90)
		shot(out, "5-card")
	await shoot_deck(out)


## At the floor band, the recording's largest strip deck (a column of three or
## more cards): its count is drawn, and a screenshot to look at by eye. A
## recording whose terminals make no such column has none to show.
func shoot_deck(out: String) -> void:
	var floor_zoom: float = bands().filter(func(one): return one[0] == Bands.FLOOR)[0][1]
	look(floor_zoom, canvas._box_of(toured()).get("rect", Rect2()).get_center())
	await frames(20)
	var largest := {}
	for deck in canvas.decks:
		if largest.is_empty() or deck["cards"].size() > largest["cards"].size():
			largest = deck
	if largest.is_empty() or largest["cards"].size() < 3:
		print("no deck of three or more cards in this recording")
		return
	look(floor_zoom, largest["rect"].get_center())
	await frames(20)
	var top: String = largest["cards"][-1]
	check("floor: a deck of %d cards shows its count" % largest["cards"].size(), canvas.labels.drawn.any(func(l): return l["id"] == "deck:" + top), top)
	shot(out, "6-deck")


## The tallest stack is foreman's queue; a project with work stands above an
## idle one; every link has one belt.
func check_stands(factory: Dictionary) -> void:
	var towers: Array = canvas._scene["towers"]
	var tallest := {}
	for tower in towers:
		if tallest.is_empty() or tower["height"] > tallest["height"]:
			tallest = tower
	# The busiest block of every line the canvas draws, counted from the
	# Factory and the drawings, not from what the canvas made of them.
	var at_block := {}
	for project in canvas.belts:
		for token in Line.box_of(factory, project)["tokens"]:
			var block = Line.block_of(canvas.pipelines[project]["drawing"], token["node"])
			if block != null:
				var id := "block:%s:%s" % [project, block["id"]]
				at_block[id] = at_block.get(id, 0) + 1
	var busiest := ""
	for id in at_block:
		if busiest == "" or at_block[id] > at_block[busiest]:
			busiest = id
	check("the lines have tokens on their blocks", busiest != "", canvas.belts.keys())
	check("the tallest stack is the block with the most work (%s, %d tokens)" % [busiest, at_block.get(busiest, 0)],
		tallest.get("kind") == "block" and tallest.get("id") == busiest, tallest.get("id"))
	var working := []
	var idle := []
	for tower in towers:
		if tower["kind"] != "project":
			continue
		if tower["state"] in ["working", "blocked"]:
			working.append(tower["height"])
		elif tower["state"] == "idle":
			idle.append(tower["height"])
	check("the recording has a working or needs-you project and an idle one", not working.is_empty() and not idle.is_empty(), [working.size(), idle.size()])
	check("every project with work stands higher than every idle one", not working.is_empty() and not idle.is_empty() and working.min() > idle.max(), [working, idle])
	var regions := {}
	for box in canvas.project_boxes:
		regions[box["name"]] = true
	var drawn := 0
	for link in factory["links"]:
		if not (regions.has(link["from"]) and regions.has(link["to"]) and link["from"] != link["to"]):
			continue
		drawn += 1
		var belts: Array = canvas._scene["belts"].filter(func(b): return b["from"] == link["from"] and b["to"] == link["to"])
		check("link %s waits for %s has one belt" % [link["from"], link["to"]], belts.size() == 1, belts.size())
	check("the recording has links to draw", drawn > 0)
	check("there is no belt but for a link", canvas._scene["belts"].size() == drawn, [canvas._scene["belts"].size(), drawn])


## No two labels on screen touch.
func check_labels(band: String, project: String) -> void:
	var drawn: Array = canvas.labels.drawn
	# A live card covers its own text; labels stand around it.
	var covered: bool = canvas.cards.values().any(func(c): return c.is_live())
	check("%s: labels are drawn" % band, not drawn.is_empty() or covered)
	var clashes := 0
	for i in drawn.size():
		for j in range(i + 1, drawn.size()):
			if drawn[i]["rect"].intersects(drawn[j]["rect"]):
				clashes += 1
				printerr("clash at %s: %s %s / %s %s" % [band, drawn[i]["id"], drawn[i]["rect"], drawn[j]["id"], drawn[j]["rect"]])
	check("%s: no two labels intersect" % band, clashes == 0, clashes)
	# Text the placer does not place is still text: the HUD's, and every plugin
	# world view's root (two views of one project at one spot are two roots the
	# placer sees as one merged rectangle).
	var under_hud := 0
	for hud_box in canvas._hud_boxes():
		for label in drawn:
			if label["rect"].intersects(hud_box):
				under_hud += 1
				printerr("label under the HUD at %s: %s %s / %s" % [band, label["id"], label["rect"], hud_box])
	check("%s: no label stands on the HUD's text" % band, under_hud == 0, under_hud)
	var roots := []
	var holders: Dictionary = canvas.plugins.world_views()
	for owner in holders:
		for child in canvas.plugins.world_list(holders[owner]).get_children():
			if child is Control and child.visible and holders[owner].visible:
				var xf: Transform2D = child.get_global_transform_with_canvas()
				roots.append(Rect2(xf.origin, child.size * xf.get_scale()))
	var stacked := 0
	for i in roots.size():
		for j in range(i + 1, roots.size()):
			if roots[i].intersects(roots[j]):
				stacked += 1
	check("%s: no two world views are drawn over each other" % band, stacked == 0, stacked)
	if band in [Bands.OVERVIEW, Bands.FLOOR]:
		# A plugin's world view, when placed, carries the project's name.
		# Unless the HUD stands over where the name goes: text never draws over text.
		var header: Rect2 = canvas.labels.screen_box(FloorPlan.header_rect(canvas._box_of(project)["rect"]), canvas.world_to_screen)
		var under: bool = canvas._hud_boxes().any(func(b): return b.intersects(header))
		check("%s: the project's name is drawn" % band, under or drawn.any(func(l): return l["id"] in ["name:" + project, "view:" + project]), drawn.map(func(l): return l["id"]))
	var stats := drawn.filter(func(l): return l["kind"] == "stats").map(func(l): return l["id"])
	check("%s: a project's stats row is drawn once" % band, stats.size() == len(Array(stats).filter(func(id): return stats.count(id) == 1)))


func shot(out: String, name: String) -> void:
	root.get_texture().get_image().save_png(out.path_join(name + ".png"))


## Puts the camera at `zoom` over floor point `at`, at once.
func look(zoom: float, at: Vector2) -> void:
	canvas.zoom = zoom
	canvas.goal_zoom = zoom
	canvas.pos = at
	canvas.goal_pos = at
	canvas.anchor = null
	canvas.rest_camera()


func frames(n: int) -> void:
	for i in n:
		await process_frame
	canvas.rest_camera()


func _stub_feed() -> GDScript:
	var script := GDScript.new()
	script.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	script.reload()
	return script
