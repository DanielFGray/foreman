## Every piece of text the floor draws, placed on screen by priority.
##
## Each label has an anchor on the floor (a point, or the region it names) and a size in screen pixels. They are
## placed highest priority first, and a label whose rectangle would touch one
## already placed is dropped, so text never draws over text at any band. The
## rectangles of the placed labels are `drawn`: what the screen shows, and what
## a test checks.
extends Node2D

const Fonts := preload("res://src/fonts.gd")
const Colours := preload("res://src/theme.gd")

## A rectangle must clear another by this many pixels.
const PAD := 2.0

## The placed labels: { id, text, rect, px, priority, kind }, rect in viewport pixels.
var drawn: Array[Dictionary] = []

var _obstacles := []


## Places `items` (`FloorScene` labels) given `to_screen`, which maps a floor
## point to a viewport point, and keeps the ones that fit inside `view`.
## `hidden` holds the ids to leave out; `obstacles` are screen rectangles that
## carry text of their own (a live terminal), which no label may cover.
func place(items: Array, to_screen: Callable, view: Rect2, hidden := {}, obstacles := []) -> void:
	_obstacles = obstacles
	var font := Fonts.ui()
	var order := items.duplicate()
	order.sort_custom(func(a, b): return a["priority"] > b["priority"] or (a["priority"] == b["priority"] and a["id"] < b["id"]))
	drawn = []
	for item in order:
		if hidden.has(item["id"]) or item["text"] == "":
			continue
		var size := font.get_string_size(item["text"], HORIZONTAL_ALIGNMENT_LEFT, -1, int(item["px"]))
		var anchor := Vector2.INF
		if item.has("area"):
			# A region's name stays over the part of the region that is on screen.
			var seen := screen_box(item["area"], to_screen).intersection(view)
			if seen.size.x <= 0.0 or seen.size.y <= 0.0:
				continue
			anchor = Vector2(seen.get_center().x, seen.position.y) + Vector2(0, item["dy"])
		else:
			anchor = to_screen.call(item["at"]) + Vector2(0, item["dy"])
		var centred: bool = item["kind"] in ["project", "stats"]
		var rect := Rect2(Vector2(anchor.x - (size.x * 0.5 if centred else 0.0), anchor.y), Vector2(size.x, item["px"] * 1.3)).grow(PAD)
		if item.has("area"):
			# A region's name slides to stay inside the window while its
			# region is partly on screen.
			var room := view.size - rect.size
			if room.x >= 0.0 and room.y >= 0.0:
				rect.position = rect.position.clamp(view.position, view.position + room)
		if not view.encloses(rect) or _touches(rect):
			continue
		drawn.append({ "id": item["id"], "text": item["text"], "rect": rect, "px": item["px"], "priority": item["priority"], "kind": item["kind"] })
	queue_redraw()


## The screen rectangle that holds a floor rectangle's four corners.
func screen_box(area: Rect2, to_screen: Callable) -> Rect2:
	var box := Rect2(to_screen.call(area.position), Vector2.ZERO)
	for corner in [Vector2(area.end.x, area.position.y), area.end, Vector2(area.position.x, area.end.y)]:
		box = box.expand(to_screen.call(corner))
	return box


func _touches(rect: Rect2) -> bool:
	for obstacle in _obstacles:
		if rect.intersects(obstacle):
			return true
	for placed in drawn:
		if rect.intersects(placed["rect"]):
			return true
	return false


func _draw() -> void:
	var font := Fonts.ui()
	for label in drawn:
		var rect: Rect2 = label["rect"].grow(-PAD)
		draw_rect(rect.grow(2.0), Colours.role("plate"))
		draw_string(font, rect.position + Vector2(0, label["px"]), label["text"], HORIZONTAL_ALIGNMENT_LEFT, -1, int(label["px"]), Colours.role("text") if label["kind"] != "card" else Colours.role("label"))
