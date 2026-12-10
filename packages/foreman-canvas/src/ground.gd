## The floor itself: each project's plate, the line's blocks and wires, the
## leaders to its agents' cards, and the belts between projects. Drawn in floor
## units, under the floor transform the canvas sets on this node, so a tilted
## floor is Godot's own transform and picking inverts through it.
extends Node2D

const FloorPlan := preload("res://src/floor_plan.gd")
const Line := preload("res://src/line.gd")
const Fonts := preload("res://src/fonts.gd")
const Colours := preload("res://src/theme.gd")

const MARK_PX := 11.0          # a project's dot, in screen pixels
const OUTLINE_PX := 4.0
const ARROW := 2.2             # an arrowhead is this many belt widths long

## What to draw; the canvas sets it with `show_floor`.
var boxes := []        # [{ name, rect }]
var states := {}       # project -> { state, needs }
var belts := []        # Links.belts
var drawing := {}      # the line's DrawingView, {} for none
var line_origin := Vector2.ZERO
var leaders := []
var groups := []       # FloorPlan.task_groups
var placed := {}       # project -> true when the operator has placed something in it
var named := []        # projects whose world view carries the name (no Tidy clash)
var tilt := 0.0
var zoom := 1.0


func show_floor(next: Dictionary) -> void:
	for key in next:
		set(key, next[key])
	queue_redraw()


func _draw() -> void:
	var font := Fonts.ui()
	var z := maxf(zoom, 0.001)
	for box in boxes:
		var r: Rect2 = box["rect"].grow(FloorPlan.PROJECT_MARGIN)
		draw_rect(r, Colours.role("project_fill"))
		draw_rect(r, Colours.role("project_edge"), false, 4.0)
		var entry: Dictionary = states.get(box["name"], {})
		if not entry.is_empty():
			var colour := Colours.pick("status_", entry["state"])
			var radius := maxf(MARK_PX / z, 40.0)
			if entry["needs"] > 0:
				draw_rect(r, colour, false, maxf(OUTLINE_PX / z, 8.0))
			draw_circle(Vector2(r.end.x - radius * 1.6, r.position.y + radius * 1.6), radius, colour)
		# The Tidy button is a flat control: a tilted floor leaves it out.
		if tilt == 0.0 and placed.get(box["name"], false):
			var button := FloorPlan.tidy_rect(box["rect"])
			draw_rect(button, Colours.role("plate"))
			draw_rect(button, Colours.role("project_edge"), false, 4.0)
			draw_string(font, button.position + Vector2(40, 90), "Tidy", HORIZONTAL_ALIGNMENT_LEFT, button.size.x - 80, 80, Colours.role("text"))
	for belt in belts:
		_draw_belt(belt)
	if not drawing.is_empty():
		_draw_line()
	for group in groups:
		var anchor: Rect2 = group["anchor"]
		var top := anchor.position.y - 10.0
		draw_line(Vector2(anchor.position.x, top), Vector2(anchor.end.x, top), Colours.role("label"), 4.0)


## The line's wires and block plates, where foreman placed them, SCALE times
## larger; the stacks on the blocks stand on top (`tower.gd`).
func _draw_line() -> void:
	var s := Line.SCALE
	for wire in drawing["wires"]:
		var points := PackedVector2Array()
		for p in wire["points"]:
			points.append(line_origin + Vector2(p[0], p[1]) * s)
		var colour := Colours.role("wire") if not wire["back"] else Color(Colours.role("wire"), 0.5)
		draw_polyline(points, colour, 3.0 * s * 0.5, false)
	for block in drawing["blocks"]:
		var r := Line.rect_of(block)
		var rect := Rect2(line_origin + r.position * s, r.size * s)
		draw_rect(rect, Colours.pick("block_", block["kind"]))
		draw_rect(rect, Colours.role("block_edge"), false, 6.0)
	for leader in leaders:
		draw_line(line_origin + leader["from"], line_origin + leader["to"], Color(Colours.role("leader"), 0.6), 8.0)


func _draw_belt(belt: Dictionary) -> void:
	var colour := Color(Colours.role("token_landed"), 0.7)
	var from: Vector2 = belt["start"]
	var to: Vector2 = belt["end"]
	var dir := (to - from).normalized()
	var width: float = belt["width"]
	var head := width * ARROW
	if from.distance_to(to) <= head:
		return
	var tip := to
	var base := to - dir * head
	draw_line(from, base, colour, width)
	var side := dir.orthogonal() * width
	draw_colored_polygon(PackedVector2Array([tip, base + side, base - side]), colour)
