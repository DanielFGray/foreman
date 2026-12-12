## One extruded shape standing on the floor: a project's tower, or the stack at
## a block, with the block's tokens on top, in the flat plane the camera looks
## at. It holds the shape's geometry; `towers.gd` draws every tower at once.
##
## The footprint is the floor rect through the floor transform; the height
## lifts it straight up on screen, by as much as the floor is tilted. A flat
## floor has no lift: the shape is its footprint, and the tokens lie on it.
extends RefCounted

const Colours := preload("res://src/theme.gd")
const Heights := preload("res://src/heights.gd")

## How wide an outline is, in flat-plane units.
const EDGE_WIDTH := 1.5
## How far each card of a dot's deck lies above the one below it, as a share
## of the dot's side, up and to the right on screen whatever the tilt, so the
## count shows on the flat floor too.
const DECK_RISE := Vector2(0.3, -0.45)

## The floor_scene tower this shape is.
var data := {}
## The footprint's centre in the flat plane: where the shape stands, and the
## depth it is drawn at (a larger y is nearer the viewer).
var position := Vector2.ZERO
## A project's tower shows only on a tilted floor.
var visible := true

var _base := PackedVector2Array()   # footprint corners, relative to position
var _lift := 0.0
var _dots := {}                     # token key -> { at, side, state, corners, deck }


## Takes `next` (a `FloorScene` tower) under the floor transform `xf` at `tilt`.
func show_tower(next: Dictionary, xf: Transform2D, tilt: float) -> void:
	data = next
	var rect: Rect2 = data["rect"]
	var centre := xf * rect.get_center()
	position = centre
	_base = PackedVector2Array()
	for corner in [rect.position, Vector2(rect.end.x, rect.position.y), rect.end, Vector2(rect.position.x, rect.end.y)]:
		_base.append(xf * corner - centre)
	_lift = Heights.shown(data["height"], tilt)
	# A project's tower is the isometric view's way to show activity; flat, a
	# project shows it with its mark and outline instead.
	visible = data["kind"] != "project" or tilt > 0.01
	_dots = {}
	for token in data["tokens"]:
		var half: float = token["side"] * 0.5
		var corners := PackedVector2Array()
		for c in [Vector2(-half, -half), Vector2(half, -half), Vector2(half, half), Vector2(-half, half)]:
			corners.append(xf.basis_xform(c))
		_dots[token["key"]] = { "at": xf * token["at"] - centre, "side": token["side"], "state": token["state"], "corners": corners, "deck": token.get("deck", []) }


## Whether flat point `point` is on the shape: its footprint or the walls
## between the footprint and the top.
func hit(point: Vector2) -> bool:
	if not visible or _base.is_empty():
		return false
	var local := point - position
	var hull := _lifted(_base, 0.0)
	hull.append_array(_lifted(_base, _lift))
	return Geometry2D.is_point_in_polygon(local, Geometry2D.convex_hull(hull))


## Each token on top as drawn: { key: { at, side } }, `at` in the flat plane,
## for `Line.token_at`. A token with a deck is aimed at by its deck's top card.
func drawn_tokens() -> Dictionary:
	var out := {}
	for key in _dots:
		var dot: Dictionary = _dots[key]
		var base: Vector2 = position + dot["at"] - Vector2(0, _lift)
		var centres := [base]
		for i in dot["deck"].size():
			centres.append(base + _rise(dot, i + 1))
		out[key] = { "at": centres.back(), "base": base, "centres": centres, "side": dot["side"] }
	return out


## How far above its dot the `i`th card of a deck lies (0 for the dot itself).
static func _rise(dot: Dictionary, i: int) -> Vector2:
	return DECK_RISE * dot["side"] * i


func lift() -> float:
	return _lift


## Appends the shape's triangles, in the flat plane, back to front: the walls
## farthest from the viewer, the nearer walls, the top, the outlines, then the
## tokens. Outlines are thin quads, so one mesh draws a whole tower and the
## towers in front cover it.
func append_to(vertices: PackedVector2Array, colours: PackedColorArray) -> void:
	if not visible or _base.is_empty():
		return
	var top_colour := _top_colour()
	var edge_colour := Colours.role("block_edge")
	var up := Vector2(0, -_lift)
	var base := _lifted(_base, 0.0)
	for i in 4:
		base[i] += position
	var edges := PackedVector2Array()
	if _lift > 0.5:
		var walls := [0, 1, 2, 3]
		walls.sort_custom(func(a, b): return _mid(a).y < _mid(b).y)
		for i in walls:
			var a := base[i]
			var b := base[(i + 1) % 4]
			_quad(vertices, colours, [a, b, b + up, a + up], top_colour.darkened(0.45 if _mid(i).x < 0.0 else 0.3))
			edges.append_array([a, b, b, b + up, b + up, a + up, a + up, a])
	var top := _lifted(base, _lift)
	_quad(vertices, colours, top, top_colour)
	for i in 4:
		edges.append_array([top[i], top[(i + 1) % 4]])
	for i in range(0, edges.size(), 2):
		_segment(vertices, colours, edges[i], edges[i + 1], edge_colour)
	_append_tokens(vertices, colours, up, edge_colour)


func _append_tokens(vertices: PackedVector2Array, colours: PackedColorArray, up: Vector2, edge_colour: Color) -> void:
	for key in _dots:
		var dot: Dictionary = _dots[key]
		var c: PackedVector2Array = dot["corners"]
		var at: Vector2 = position + dot["at"] + up
		_quad(vertices, colours, [at + c[0], at + c[1], at + c[2], at + c[3]], Colours.pick("token_", dot["state"]))
		# The deck: each agent's card a square above the dot, bottom to top,
		# coloured by its terminal's state and edged so each one shows.
		for i in dot["deck"].size():
			var card := at + _rise(dot, i + 1)
			var square := [card + c[0], card + c[1], card + c[2], card + c[3]]
			_quad(vertices, colours, square, Colours.pick("status_", dot["deck"][i]["state"]))
			for j in 4:
				_segment(vertices, colours, square[j], square[(j + 1) % 4], edge_colour)


static func _quad(vertices: PackedVector2Array, colours: PackedColorArray, corners: Array, colour: Color) -> void:
	for i in [0, 1, 2, 0, 2, 3]:
		vertices.append(corners[i])
		colours.append(colour)


## A line from `a` to `b`, EDGE_WIDTH wide, as the quad `draw_line` would make.
static func _segment(vertices: PackedVector2Array, colours: PackedColorArray, a: Vector2, b: Vector2, colour: Color) -> void:
	if a == b:
		return
	var side := (b - a).orthogonal().normalized() * (EDGE_WIDTH * 0.5)
	_quad(vertices, colours, [a + side, b + side, b - side, a - side], colour)


func _top_colour() -> Color:
	if data["kind"] == "block":
		return Colours.pick("block_", data.get("block_kind", ""))
	return Colours.pick("status_", data.get("state", "idle"))


func _mid(i: int) -> Vector2:
	return (_base[i] + _base[(i + 1) % 4]) * 0.5


static func _lifted(points: PackedVector2Array, lift_by: float) -> PackedVector2Array:
	var out := PackedVector2Array()
	for p in points:
		out.append(p - Vector2(0, lift_by))
	return out
