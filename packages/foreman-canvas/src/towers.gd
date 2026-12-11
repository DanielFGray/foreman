## Every tower on the floor, drawn as one mesh in the flat plane.
##
## Towers are painted back to front (a smaller y is farther from the viewer),
## so a nearer tower covers the ones behind it. One mesh for all of them keeps
## the floor's cost to one draw command however many towers stand on it: the
## renderer does not batch separate meshes.
extends Node2D

const Tower := preload("res://src/tower.gd")

var _towers := {}   # FloorScene tower id -> Tower
var _mesh: ArrayMesh


## Shows `scene_towers` (the `FloorScene` towers) under the floor transform
## `xf` at `tilt`, drops the towers that went, and rebuilds the mesh.
func show_towers(scene_towers: Array, xf: Transform2D, tilt: float) -> void:
	var ids := {}
	for data in scene_towers:
		ids[data["id"]] = true
		if not _towers.has(data["id"]):
			_towers[data["id"]] = Tower.new()
		_towers[data["id"]].show_tower(data, xf, tilt)
	for id in _towers.keys():
		if not ids.has(id):
			_towers.erase(id)
	_build()
	queue_redraw()


## The tower with FloorScene id `id`, or null.
func tower(id: String) -> Tower:
	return _towers.get(id)


## The tower of `kind` ("block" or "project") at flat point `point`, its data,
## or {}. The one nearest the viewer wins, as it is drawn on top.
func at(point: Vector2, kind: String) -> Dictionary:
	var best := {}
	var best_y := -INF
	for id in _towers:
		var shape: Tower = _towers[id]
		if shape.data["kind"] == kind and shape.hit(point) and shape.position.y > best_y:
			best = shape.data
			best_y = shape.position.y
	return best


## Every token as drawn, in the flat plane: { key: { at, side } }.
func drawn_tokens() -> Dictionary:
	var out := {}
	for id in _towers:
		out.merge(_towers[id].drawn_tokens())
	return out


func _draw() -> void:
	if _mesh != null:
		draw_mesh(_mesh, null)


func _build() -> void:
	_mesh = null
	var order: Array = _towers.keys()
	order.sort_custom(func(a, b):
		var ya: float = _towers[a].position.y
		var yb: float = _towers[b].position.y
		return ya < yb or (ya == yb and a < b))
	var vertices := PackedVector2Array()
	var colours := PackedColorArray()
	for id in order:
		_towers[id].append_to(vertices, colours)
	if vertices.is_empty():
		return
	var arrays := []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = vertices
	arrays[Mesh.ARRAY_COLOR] = colours
	_mesh = ArrayMesh.new()
	_mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
