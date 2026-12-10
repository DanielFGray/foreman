## One extruded shape standing on the floor: a project's tower, or the stack at
## a block, with the block's tokens on top. Drawn in the flat plane the camera
## looks at, and ordered against its siblings by the parent's y-sort.
##
## The footprint is the floor rect through the floor transform; the height
## lifts it straight up on screen, by as much as the floor is tilted. A flat
## floor has no lift: the shape is its footprint, and the tokens lie on it.
extends Node2D

const Colours := preload("res://src/theme.gd")
const Heights := preload("res://src/heights.gd")

## The floor_scene tower this node draws.
var data := {}

var _base := PackedVector2Array()   # footprint corners, relative to position
var _lift := 0.0
var _dots := {}                     # token key -> { at, side, state, corners }


## Shows `next` (a `FloorScene` tower) under the floor transform `xf` at `tilt`.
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
		_dots[token["key"]] = { "at": xf * token["at"] - centre, "side": token["side"], "state": token["state"], "corners": corners }
	queue_redraw()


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
## for `Line.token_at`.
func drawn_tokens() -> Dictionary:
	var out := {}
	for key in _dots:
		out[key] = { "at": position + _dots[key]["at"] - Vector2(0, _lift), "side": _dots[key]["side"] }
	return out


func lift() -> float:
	return _lift


func _draw() -> void:
	if _base.is_empty():
		return
	var top_colour := _top_colour()
	var edge := Colours.role("block_edge")
	if _lift > 0.5:
		# Painter's order: the walls farthest from the viewer first.
		var walls := []
		for i in 4:
			walls.append(i)
		walls.sort_custom(func(a, b): return _mid(a).y < _mid(b).y)
		for i in walls:
			var a := _base[i]
			var b := _base[(i + 1) % 4]
			var quad := PackedVector2Array([a, b, b - Vector2(0, _lift), a - Vector2(0, _lift)])
			draw_colored_polygon(quad, top_colour.darkened(0.45 if _mid(i).x < 0.0 else 0.3))
			draw_polyline(PackedVector2Array([a, b, b - Vector2(0, _lift), a - Vector2(0, _lift), a]), edge, 1.0)
	var top := _lifted(_base, _lift)
	draw_colored_polygon(top, top_colour)
	top.append(top[0])
	draw_polyline(top, edge, 2.0)
	for key in _dots:
		var dot: Dictionary = _dots[key]
		var corners := PackedVector2Array()
		for c in dot["corners"]:
			corners.append(dot["at"] + c - Vector2(0, _lift))
		draw_colored_polygon(corners, Colours.pick("token_", dot["state"]))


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
