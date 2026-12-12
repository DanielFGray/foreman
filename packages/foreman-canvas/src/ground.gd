## The floor itself: each project's plate, each project's line (its blocks and
## wires), and the belts between
## projects. Drawn in floor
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
var lines := []        # [{ drawing, origin, scale }], one per project with a line
var placed := {}       # project -> true when the operator has placed something in it
var named := []        # projects whose world view carries the name (no Tidy clash)
var tilt := 0.0
var zoom := 1.0


func show_floor(next: Dictionary) -> void:
	for key in next:
		set(key, next[key])
	queue_redraw()


## The same circle is drawn and picked in floor coordinates.
func mark_radius() -> float:
	return maxf(MARK_PX / maxf(zoom, 0.001), 40.0)


func mark_centre(box: Dictionary) -> Vector2:
	var r: Rect2 = box["rect"].grow(FloorPlan.PROJECT_MARGIN)
	return Vector2(r.end.x, r.position.y) + Vector2(-1, 1) * mark_radius() * 1.6


func attention_at(point: Vector2) -> String:
	for box in boxes:
		if states.get(box["name"], {}).get("needs", 0) > 0 and point.distance_to(mark_centre(box)) <= mark_radius():
			return box["name"]
	return ""


func _draw() -> void:
	var font := Fonts.ui()
	var z := maxf(zoom, 0.001)
	var plate_edges := PackedVector2Array()
	for box in boxes:
		var r: Rect2 = box["rect"].grow(FloorPlan.PROJECT_MARGIN)
		draw_rect(r, Colours.role("project_fill"))
		_outline(plate_edges, r)
		var entry: Dictionary = states.get(box["name"], {})
		if not entry.is_empty():
			var colour := Colours.pick("status_", entry["state"])
			if entry["needs"] > 0:
				draw_rect(r, colour, false, maxf(OUTLINE_PX / z, 8.0))
			draw_circle(mark_centre(box), mark_radius(), colour)
		# The Tidy button is a flat control: a tilted floor leaves it out.
		if tilt == 0.0 and placed.get(box["name"], false):
			var button := FloorPlan.tidy_rect(box["rect"])
			draw_rect(button, Colours.role("plate"))
			draw_rect(button, Colours.role("project_edge"), false, 4.0)
			draw_string(font, button.position + Vector2(40, 90), "Tidy", HORIZONTAL_ALIGNMENT_LEFT, button.size.x - 80, 80, Colours.role("text"))
	_lines(plate_edges, Colours.role("project_edge"), 4.0)
	for belt in belts:
		_draw_belt(belt)
	for line in lines:
		_draw_line(line)


## A line's wires and block plates, where foreman placed them, drawn at the
## line's scale; the stacks on the blocks stand on top (`tower.gd`).
func _draw_line(line: Dictionary) -> void:
	var drawing: Dictionary = line["drawing"]
	var line_origin: Vector2 = line["origin"]
	var s: float = line["scale"]
	# Wires and outlines are batched into one command per colour and width.
	var front := PackedVector2Array()
	var back := PackedVector2Array()
	for wire in drawing["wires"]:
		var into := back if wire["back"] else front
		var prev := Vector2.INF
		for p in wire["points"]:
			var at := line_origin + Vector2(p[0], p[1]) * s
			if prev != Vector2.INF:
				into.append(prev)
				into.append(at)
			prev = at
	_lines(front, Colours.role("wire"), 3.0 * s * 0.5)
	_lines(back, Color(Colours.role("wire"), 0.5), 3.0 * s * 0.5)
	var edges := PackedVector2Array()
	for block in drawing["blocks"]:
		var r := Line.rect_of(block)
		var rect := Rect2(line_origin + r.position * s, r.size * s)
		draw_rect(rect, Colours.pick("block_", block["kind"]))
		_outline(edges, rect)
	_lines(edges, Colours.role("block_edge"), 6.0)


## `draw_multiline` that accepts no segments.
func _lines(points: PackedVector2Array, colour: Color, width: float) -> void:
	if not points.is_empty():
		draw_multiline(points, colour, width)


## Appends the four sides of `rect` as segments.
static func _outline(into: PackedVector2Array, rect: Rect2) -> void:
	var a := rect.position
	var b := Vector2(rect.end.x, rect.position.y)
	var c := rect.end
	var d := Vector2(rect.position.x, rect.end.y)
	into.append_array([a, b, b, c, c, d, d, a])


func _draw_belt(belt: Dictionary) -> void:
	var colour := Color(Colours.role("token_landed"), 0.5)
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
