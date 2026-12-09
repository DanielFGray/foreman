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

const MOVE := 0.6
const STATE_COLOURS := {
	"blocked": Color("#e06c75"),
	"waiting": Color("#e5b567"),
	"running": Color("#98c379"),
	"ended": Color("#7fb4ca"),
	"parked": Color("#c678dd"),
	"gone": Color("#5c6370"),
	"idle": Color("#abb2bf"),
	"landed": Color("#56b6c2"),
}
const KIND_COLOURS := {
	"agent": Color("#3b4252"),
	"gate": Color("#2e3440"),
	"source": Color("#2b3a42"),
	"land": Color("#2b3d33"),
}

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
		multimesh.set_instance_color(i, STATE_COLOURS.get(places[key]["state"], Color.WHITE))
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
		var colour := Color("#4c566a") if not wire["back"] else Color("#4c566a", 0.5)
		draw_polyline(points, colour, 3.0 * s * 0.5, false)
	for block in drawing["blocks"]:
		var r := Rect2(FactoryWorld.rect_of(block).position * s, FactoryWorld.rect_of(block).size * s)
		draw_rect(r, KIND_COLOURS.get(block["kind"], Color("#2a2d37")))
		draw_rect(r, Color("#5c6370"), false, 6.0)
		draw_string(font, r.position + Vector2(24, -24), block["id"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x * 2.0, 72, Color("#aab2c5"))
	for leader in leaders:
		draw_line(leader["from"], leader["to"], Color("#e5b567", 0.6), 8.0)
