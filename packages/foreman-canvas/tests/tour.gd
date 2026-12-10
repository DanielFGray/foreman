## Replays a recording (`tools/record.ts`) through the canvas and checks,
## after every Factory value and every Pipeline value of the line once both
## streams have spoken, each token stands inside the block foreman placed
## it at (its `node`, matched by block id or a composite's `covers`), a token
## at no block is not drawn, and each agent card on the line is the terminal
## a token at that block names, under that block. Then it tours the result in
## screenshots for a reader to check by eye.
##
## The canvas runs whole, with its UI client unconnected: each recorded value
## goes in as the Chunk the server would send, through the client's own
## parse-and-decode path, and each hc line through the terminal fold. A
## Pipeline stream gets the latest recorded value of its project when the
## canvas opens it, as the server pushes one at once.
##
## Run under a display (token places are read back from the rendered MultiMesh):
##   xvfb-run godot --path . --script res://tests/tour.gd -- <recording.jsonl> [<screenshot dir>]
extends SceneTree

const Terminals := preload("res://src/terminals.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const FactoryWorld := preload("res://src/factory_world.gd")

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
	root.add_child(canvas)
	await process_frame

	var latest_pipeline := {}
	var served := ""   # the Pipeline stream id the canvas has been sent a value on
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
				latest_pipeline[entry["project"]] = entry["value"]
				if entry["project"] == canvas.project and canvas._pipeline_stream != "":
					served = canvas._pipeline_stream
					await _send(served, entry["value"])
					await process_frame
					check_reading(latest_factory, entry["value"])
			"factory":
				await _send("1", entry["value"])
				# The canvas opens a Pipeline stream when its project changes.
				if canvas._pipeline_stream != served and latest_pipeline.has(canvas.project):
					served = canvas._pipeline_stream
					await _send(served, latest_pipeline[canvas.project])
				await process_frame
				latest_factory = entry["value"]
				if latest_pipeline.has(canvas.project):
					check_reading(latest_factory, latest_pipeline[canvas.project])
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


## The checks for one reading. The expected block comes from the recording
## alone: the token's `node` and the drawing's blocks.
func check_reading(factory: Dictionary, shown: Dictionary) -> void:
	var project: String = canvas.project
	if factory.is_empty():
		return
	readings += 1
	check("reading decoded", canvas.factory == factory, canvas.factory_note)
	check("drawing decoded", canvas.drawing == shown["drawing"], canvas.factory_note)
	var drawing: Dictionary = shown["drawing"]
	var box := {}
	for one in factory["boxes"]:
		if one["project"] == project:
			box = one
	canvas.belt.finish_move()
	var origin: Vector2 = canvas.belt.position
	var s := FactoryWorld.SCALE
	var by_terminal := {}
	for token in box["tokens"]:
		var block = _block(drawing, token["node"])
		var drawn: Vector2 = canvas.belt.token_position(token["key"])
		if token["node"] == null:
			tokens_off += 1
			check("token at no block is not drawn", drawn == Vector2.INF, token["key"])
			continue
		if block == null:
			check("drawing has the block of %s" % token["key"], false, token["node"])
			continue
		tokens_on_blocks += 1
		var rect := _scaled(block, s)
		check("token inside its block", drawn != Vector2.INF and rect.has_point(drawn),
			"%s at %s, block %s %s" % [token["key"], drawn, block["id"], rect])
		if token["terminal"] != null:
			by_terminal[token["terminal"]] = block
	# Every card on the line, in both directions.
	var on_line: Dictionary = canvas.belt_line.get("blocks", {})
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
		for leader in canvas.belt.leaders:
			if leader["block"] == block["id"] and _scaled(block, s).grow(1.0).has_point(leader["from"]):
				leader_ok = leader["to"].y <= card_rect.position.y - origin.y + 1.0
		check("a leader joins card %s to its block" % terminal, leader_ok)
	for terminal in on_line:
		check("card %s on the line is a token's terminal" % terminal, by_terminal.has(terminal),
			"no token of %s names it" % project)


## Zooms to the line's cards and checks that each card that goes live attaches
## to the terminal its token names.
func check_live_cards() -> void:
	var on_line: Dictionary = canvas.belt_line.get("blocks", {})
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


func tour(out: String) -> void:
	DirAccess.make_dir_recursive_absolute(out)
	canvas.fit(canvas._all_bounds(), true)
	await frames(30)
	shot(out, "1-all")
	for box in canvas.project_boxes:
		if box["name"] == canvas.project:
			canvas.fit(box["rect"], true)
	await frames(60)
	shot(out, "2-line")
	var line: Dictionary = canvas.belt_line.get("blocks", {})
	if not line.is_empty():
		canvas.fit(canvas.places[line.keys()[0]], true)
		await frames(90)
		shot(out, "3-card")


func shot(out: String, name: String) -> void:
	root.get_texture().get_image().save_png(out.path_join(name + ".png"))


func frames(n: int) -> void:
	for i in n:
		await process_frame
	canvas.rest_camera()


func _stub_feed() -> GDScript:
	var script := GDScript.new()
	script.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	script.reload()
	return script
