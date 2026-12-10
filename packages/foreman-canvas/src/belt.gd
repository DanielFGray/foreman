## A project's pipeline drawn on the canvas as a production line: its blocks
## and wires where foreman laid them out (scaled by FactoryWorld.SCALE), its
## tasks as tokens in one MultiMesh, and a leader from each block down to the
## cards of the agents working there.
##
## Each reading moves the tokens from where they stand to their new places
## over MOVE seconds, so a task visibly travels from block to block.
extends Node2D

const FactoryWorld := preload("res://src/factory_world.gd")
const Fonts := preload("res://src/fonts.gd")
const Colours := preload("res://src/theme.gd")

const MOVE := 0.6

var drawing := {}
var leaders := []

var _mesh := MultiMeshInstance2D.new()
## key -> instance index, and where each token moves from and to.
var _index := {}
var _from := {}
var _to := {}
var _side := {}
var _moved := 0.0


func _ready() -> void:
	var quad := QuadMesh.new()
	quad.size = Vector2.ONE
	var multimesh := MultiMesh.new()
	multimesh.transform_format = MultiMesh.TRANSFORM_2D
	multimesh.use_colors = true
	multimesh.mesh = quad
	_mesh.multimesh = multimesh
	add_child(_mesh)


## Shows a new reading: the drawing, each token's place (`token_places`) and
## the leaders to the cards (`card_places`).
func show_reading(next_drawing: Dictionary, places: Dictionary, next_leaders: Array) -> void:
	drawing = next_drawing
	leaders = next_leaders
	var keys := places.keys()
	var from := {}
	for key in keys:
		from[key] = token_position(key) if _index.has(key) else places[key]["at"] * FactoryWorld.SCALE
	var multimesh := _mesh.multimesh
	multimesh.instance_count = keys.size()
	_index = {}
	_to = {}
	_side = {}
	for i in keys.size():
		var key = keys[i]
		_index[key] = i
		_to[key] = places[key]["at"] * FactoryWorld.SCALE
		_side[key] = places[key]["side"] * FactoryWorld.SCALE
		multimesh.set_instance_color(i, Colours.pick("token_", places[key]["state"]))
	_from = from
	_moved = 0.0
	_place_tokens(0.0)
	queue_redraw()


## Where token `key` is drawn now, relative to the belt; Vector2.INF when it
## is not drawn. Read from the MultiMesh itself, so a test sees what renders.
func token_position(key: String) -> Vector2:
	if not _index.has(key):
		return Vector2.INF
	return _mesh.multimesh.get_instance_transform_2d(_index[key]).origin


## Each token as drawn now: { key: { at, side } }, relative to the belt, for
## `FactoryWorld.token_at`. A token that is still travelling is where it is
## drawn, not where it is going.
func drawn_tokens() -> Dictionary:
	var out := {}
	for key in _index:
		out[key] = { "at": token_position(key), "side": _side[key] }
	return out


func token_keys() -> Array:
	return _index.keys()


## Ends the move at once, as if MOVE seconds had passed.
func finish_move() -> void:
	_moved = MOVE
	_place_tokens(1.0)


func size() -> Vector2:
	if drawing.is_empty():
		return Vector2.ZERO
	return Vector2(drawing["width"], drawing["height"]) * FactoryWorld.SCALE


func _process(delta: float) -> void:
	if _moved >= MOVE:
		return
	_moved = minf(_moved + delta, MOVE)
	_place_tokens(ease(_moved / MOVE, -2.0))


func _place_tokens(t: float) -> void:
	var multimesh := _mesh.multimesh
	for key in _index:
		var side: float = _side[key]
		var at: Vector2 = _from[key].lerp(_to[key], t)
		multimesh.set_instance_transform_2d(_index[key], Transform2D(0.0, Vector2(side, side), 0.0, at))


func _draw() -> void:
	if drawing.is_empty():
		return
	var s := FactoryWorld.SCALE
	var font := Fonts.ui()
	for wire in drawing["wires"]:
		var points := PackedVector2Array()
		for p in wire["points"]:
			points.append(Vector2(p[0], p[1]) * s)
		var colour := Colours.role("wire") if not wire["back"] else Color(Colours.role("wire"), 0.5)
		draw_polyline(points, colour, 3.0 * s * 0.5, false)
	for block in drawing["blocks"]:
		var r := Rect2(FactoryWorld.rect_of(block).position * s, FactoryWorld.rect_of(block).size * s)
		draw_rect(r, Colours.pick("block_", block["kind"]))
		draw_rect(r, Colours.role("block_edge"), false, 6.0)
		draw_string(font, r.position + Vector2(24, -24), block["id"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x * 2.0, 72, Colours.role("label"))
	for leader in leaders:
		draw_line(leader["from"], leader["to"], Color(Colours.role("leader"), 0.6), 8.0)
