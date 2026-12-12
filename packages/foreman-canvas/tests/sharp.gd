## A live card's text is as sharp between zoom steps as at one: once the camera
## settles, each texel of its render is one screen pixel, at the window's
## content scale too. Drives the canvas over a real hc terminal printing text,
## then measures the screenshot. Needs a display, hc and godotty
## (scripts/test runs it when all three are there).
##
## Sharpness is the share of text pixels that are neither background nor full
## ink ("midtone"): a bitmap drawn at a fraction of its size smears each glyph
## edge over two pixels and raises it. The zooms 0.7 and 1.3 sit between font
## sizes; 1.0 is the layout's own font drawn 1:1, the reference.
##
## The same screenshots measure the card's frame: no band of the frame's
## background shows below the terminal, and under one cell of it at its right,
## whatever the zoom: a zoom that is no font's snaps to one that is.
extends SceneTree

const ZOOMS := [1.0, 0.7, 1.3, 2.4, 0.75, 1.8]
const TEXT := "The quick brown fox jumps over the lazy dog 0123456789 {}[]()"

var failures := 0
var count := 0
var canvas


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	var name := "canvas-sharp-test-%d" % OS.get_process_id()
	var started := []
	OS.execute("hc", PackedStringArray(["run", "--bg", "--json", "--no-parent", "--name", name, "--",
		"sh", "-c", "clear; for i in 1 2 3 4 5 6 7 8 9 10; do echo '%s'; done; sleep 60" % TEXT]), started)
	var record := hc_get(name)
	var address: String = record.get("address", "")
	check("test terminal started", address != "", started)

	canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	await process_frame
	# A grid that fits the window at every zoom, whatever the terminal's own.
	record["cols"] = 100
	record["rows"] = 30
	stub.terminals = { address: record }
	stub.changed.emit(stub.terminals)
	await frames(30)
	var card = canvas.cards[address]

	# The frame's own background, sampled on the card before its terminal
	# shows: near the bottom right, where its program's name is not.
	canvas.set_process(false)
	card.go_dark()
	card.go_live(14)
	card.go_live(16)
	var pending: SceneTreeTimer = card._next["timer"]
	card.go_dark()
	check("hiding a card cancels the pending font swap", not pending.timeout.is_connected(card._swap))
	await frames(3)
	var dark := root.get_texture().get_image()
	var corner: Vector2 = (root.get_final_transform() * card.get_global_transform_with_canvas()) * (card.size() - Vector2(40, 40))
	var frame_colour := dark.get_pixelv(Vector2i(corner))
	canvas.set_process(true)
	check("the frame's background was sampled", frame_colour.a == 1.0 and frame_colour.get_luminance() > 0.0, frame_colour)

	var midtone := {}
	for z in ZOOMS:
		_look_at(card, z)
		await _settled(card)
		var rect := _screen_rect(card)
		check("zoom %s: the card is live" % z, card.is_live())
		check("zoom %s: one texel per screen pixel" % z, is_equal_approx(_texel_px(card), 1.0), _texel_px(card))
		check("zoom %s: sharp pixels, not smoothed" % z, card._sprite.texture_filter == CanvasItem.TEXTURE_FILTER_NEAREST)
		var shot := root.get_texture().get_image()
		await _check_margin(z, card, frame_colour)
		var screen := shot.get_region(Rect2i(rect).intersection(Rect2i(Vector2i.ZERO, shot.get_size())))
		midtone[z] = _midtone(screen)
		check("zoom %s: the screen's commonest colour is the theme's background" % z, _commonest(screen) == Colours.role("background").to_html(false), _commonest(screen))
		print("sharp: zoom %.1f font %s  midtone %.3f  (camera %.3f, texture %s)" % [z, card.get("_font"), midtone[z], canvas.zoom, card._sprite.texture.get_size()])
		if OS.get_environment("SHARP_SAVE") != "":
			shot.save_png(OS.get_environment("SHARP_SAVE").path_join("zoom-%.1f.png" % z))
	for z in ZOOMS:
		check("zoom %s is as sharp as the layout font at 1:1" % z, midtone[z] <= midtone[1.0] * 1.25, midtone)

	# At twice the content scale the screen draws two pixels per canvas unit;
	# the card renders for those, not for the canvas units.
	root.content_scale_mode = Window.CONTENT_SCALE_MODE_CANVAS_ITEMS
	root.content_scale_size = Vector2i(1600, 1000)
	root.content_scale_factor = 2.0
	await frames(5)
	_look_at(card, 0.5)
	await _settled(card)
	check("content scale 2: the screen scale is read", is_equal_approx(canvas._screen_scale(), 2.0), canvas._screen_scale())
	check("content scale 2: one texel per screen pixel", is_equal_approx(_texel_px(card), 1.0), _texel_px(card))
	check("content scale 2: the font fits a screen cell, as at scale 1 and zoom 1", card._font == 14, card._font)

	OS.execute("hc", PackedStringArray(["kill", address]))
	OS.execute("hc", PackedStringArray(["rm", address]))
	print("sharp: %d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## Waits until the camera has stopped and snapped, and the card, live, draws
## its settled font one texel per pixel (`Card.is_crisp`) at that camera, not
## at the one before it. Waits for those states, not for a time.
func _settled(card) -> void:
	for i in 1200:
		await process_frame
		var still: bool = canvas.anchor == null and is_equal_approx(canvas.zoom, canvas.goal_zoom) and is_equal_approx(canvas._snapped_zoom(canvas.zoom), canvas.zoom)
		if still and card.is_crisp(canvas.zoom * canvas._screen_scale()):
			break
	await frames(5)


## The card's frame wraps its terminal: none of the frame's background shows
## in the rows below the terminal's last row, and less than a cell of it at
## the right of its last column. Looks at the card's bottom right corner, which
## is brought to the middle of the window.
func _check_margin(z: float, card, frame_colour: Color) -> void:
	var corner: Vector2 = _screen_rect(card).end
	var shift: Vector2 = (corner - Vector2(root.size) * 0.5) / canvas.zoom / root.get_final_transform().get_scale().x
	canvas.pos += shift
	canvas.goal_pos = canvas.pos
	await frames(5)
	var shot := root.get_texture().get_image()
	var rect := _screen_rect(card)
	var cell := Cell.cell_px(card._font) * root.get_final_transform().get_scale().x
	var below := 0
	var x := int(rect.end.x) - 30
	for y in range(ceili(rect.end.y), shot.get_height()):
		if not _is(shot.get_pixel(x, y), frame_colour):
			break
		below += 1
	var right := 0
	var row := int(rect.end.y) - 30
	for col in range(ceili(rect.end.x), shot.get_width()):
		if not _is(shot.get_pixel(col, row), frame_colour):
			break
		right += 1
	var inside := rect.end.y < shot.get_height() - 4 and rect.end.x < shot.get_width() - 4
	check("zoom %s: the terminal's corner is on screen to measure" % z, inside, rect)
	print("sharp: zoom %.2f frame margin: %d px below, %d px right (a cell is %s)" % [z, below, right, cell])
	check("zoom %s: no frame background below the terminal" % z, below == 0, below)
	check("zoom %s: under a cell of frame background at its right" % z, right < cell.x, [right, cell])


func _is(a: Color, b: Color) -> bool:
	return absf(a.r - b.r) + absf(a.g - b.g) + absf(a.b - b.b) < 0.02


## Puts the camera, settled, at `z` over the card's top-left.
func _look_at(card, z: float) -> void:
	canvas.anchor = null
	canvas.zoom = z
	canvas.goal_zoom = z
	var screen: Vector2 = canvas.get_viewport_rect().size
	canvas.pos = card.position + Vector2(0, Cell.TITLE_H) + screen * 0.4 / z
	canvas.goal_pos = canvas.pos


const Cell := preload("res://src/cell.gd")
const Colours := preload("res://src/theme.gd")


## The colour most pixels of the image have, as hex: a terminal's background
## covers more of its screen than any one text colour does.
func _commonest(img: Image) -> String:
	var seen := {}
	for y in img.get_height():
		for x in img.get_width():
			var hex := img.get_pixel(x, y).to_html(false)
			seen[hex] = seen.get(hex, 0) + 1
	var best := ""
	for hex in seen:
		if best == "" or seen[hex] > seen[best]:
			best = hex
	return best


## Screen pixels the sprite draws one texel across.
func _texel_px(card) -> float:
	return card._sprite.get_global_transform_with_canvas().get_scale().x * root.get_final_transform().get_scale().x


func _screen_rect(card) -> Rect2:
	var t: Transform2D = root.get_final_transform() * card._sprite.get_global_transform_with_canvas()
	return Rect2(t.origin, card._sprite.texture.get_size() * t.get_scale())


func _midtone(img: Image) -> float:
	var ink := 0
	var mid := 0
	for y in img.get_height():
		for x in img.get_width():
			var l := img.get_pixel(x, y).get_luminance()
			if l > 0.25:
				ink += 1
			if l > 0.15 and l < 0.7:
				mid += 1
	return float(mid) / maxf(ink, 1)


func hc_get(name: String) -> Dictionary:
	var out := []
	OS.execute("hc", PackedStringArray(["get", name, "--json"]), out)
	var parsed = JSON.parse_string(out[0] if out.size() > 0 else "")
	return parsed if typeof(parsed) == TYPE_DICTIONARY else {}


func frames(n: int) -> void:
	for i in n:
		await process_frame


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
