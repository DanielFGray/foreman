## Every piece of text the floor draws, placed on screen by priority.
##
## Each label has an anchor on the floor (a point, or the region it names) and a size in screen pixels. They are
## placed highest priority first, and a label whose rectangle would touch one
## already placed is dropped, so text never draws over text at any band. A
## plugin's world view takes part the same way: it is an item whose screen
## rectangle is fixed, it draws itself, and when it is placed the labels it
## `covers` (its project's name and stats, which the view carries) are left
## out. The rectangles of the placed items are `drawn`: what the screen shows,
## and what a test checks.
extends Node2D

const Fonts := preload("res://src/fonts.gd")
const Colours := preload("res://src/theme.gd")

## A rectangle must clear another by this many pixels.
const PAD := 2.0

## The placed items: { id, text, rect, px, priority, kind }, rect in viewport
## pixels. A world view's is { id, rect, priority, kind: "view" }.
var drawn: Array[Dictionary] = []

var _obstacles := []


## Places `items` (`FloorScene` labels, and world views as { id, rect,
## priority, kind: "view", covers }) given `to_screen`, which maps a floor
## point to a viewport point, and keeps the ones that fit inside `view`. A
## label with `within` (a floor rect) is left out until its text is no wider
## than that rect on screen.
## `obstacles` are screen rectangles that carry text of their own (a live
## terminal), which no item may cover.
func place(items: Array, to_screen: Callable, view: Rect2, obstacles := []) -> void:
	_obstacles = obstacles
	var font := Fonts.ui()
	var order := items.duplicate()
	order.sort_custom(func(a, b): return a["priority"] > b["priority"] or (a["priority"] == b["priority"] and a["id"] < b["id"]))
	drawn = []
	var covered := {}
	for item in order:
		if covered.has(item["id"]):
			continue
		if item["kind"] == "view":
			var box: Rect2 = item["rect"].grow(PAD)
			if view.encloses(box) and not _touches(box):
				drawn.append({ "id": item["id"], "rect": box, "priority": item["priority"], "kind": "view" })
				for id in item["covers"]:
					covered[id] = true
			continue
		if item["text"] == "":
			continue
		if item["kind"] == "stats" and not shows("name:" + String(item["id"]).trim_prefix("stats:")):
			continue
		var size := font.get_string_size(item["text"], HORIZONTAL_ALIGNMENT_LEFT, -1, int(item["px"]))
		var anchor := Vector2.INF
		var follows_region: bool = item.has("area") and not item.has("at")
		if follows_region:
			# A region's name stays over the part of the region that is on screen.
			var seen := screen_box(item["area"], to_screen).intersection(view)
			if seen.size.x <= 0.0 or seen.size.y <= 0.0:
				continue
			anchor = Vector2(seen.get_center().x, seen.position.y) + Vector2(0, item["dy"])
		else:
			anchor = to_screen.call(item["at"]) + Vector2(0, item["dy"])
			if item.has("tower"):
				anchor.y -= 24.0
		var centred: bool = item["kind"] in ["project", "stats"]
		var rect := Rect2(Vector2(anchor.x - (size.x * 0.5 if centred else 0.0), anchor.y), Vector2(size.x, item["px"] * 1.3)).grow(PAD)
		if follows_region:
			# A region's name slides to stay inside the window while its
			# region is partly on screen.
			var room := view.size - rect.size
			if room.x >= 0.0 and room.y >= 0.0:
				rect.position = rect.position.clamp(view.position, view.position + room)
		if not view.encloses(rect) or _touches(rect):
			continue
		# A label `within` a floor rect shows only once its text fits that
		# rect's width on screen: detail that rises as the camera nears.
		if item.has("within") and screen_box(item["within"], to_screen).size.x < size.x:
			continue
		drawn.append({ "id": item["id"], "text": item["text"], "rect": rect, "px": item["px"], "priority": item["priority"], "kind": item["kind"] })
	queue_redraw()


## Whether the item `id` was placed.
func shows(id: String) -> bool:
	return drawn.any(func(d): return d["id"] == id)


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
		if label["kind"] == "view":
			continue
		var rect: Rect2 = label["rect"].grow(-PAD)
		draw_rect(rect.grow(PAD), Colours.role("floor"))
		draw_string(font, rect.position + Vector2(0, label["px"]), label["text"], HORIZONTAL_ALIGNMENT_LEFT, -1, int(label["px"]), Colours.role("text") if label["kind"] != "card" else Colours.role("label"))
