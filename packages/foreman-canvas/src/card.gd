## One hc terminal on the canvas: a frame with a title bar, and, while it is
## live, the terminal's screen.
##
## The screen is a godotty Terminal running `hc attach` inside a SubViewport.
## The canvas shows the viewport's texture, so the terminal renders at a
## resolution chosen for the zoom (crisp text when close, cheap when far), and
## a CRT shader can treat the whole screen as one image.
##
## A card watches (`hc attach --observe`) until the operator types into it or
## resizes it; then it attaches as a plain client. hc has no call that sets a
## terminal's size: a terminal takes the size of its newest attached client
## (and of the one that last typed), and a client that detaches hands the size
## back. So a card the operator resized *holds* its grid with a plain attach
## that never detaches while it holds: off screen it is parked (the attach
## stays, the drawing stops), a new grid resizes the live Terminal in place,
## and starting or stopping typing only moves the keyboard focus. Only a
## change between watching and a plain attach starts a new attach process.
## When another client sets a different size (the operator typed in a
## herdr-app pane), the card lets go and follows.
## Freeing the Terminal ends its attach process.
extends Node2D

const Terminals := preload("res://src/terminals.gd")
const Cell := preload("res://src/cell.gd")
const CRT := preload("res://src/crt.gdshader")
const Fonts := preload("res://src/fonts.gd")
const Attention := preload("res://src/attention.gd")
const Colours := preload("res://src/theme.gd")

signal released(address: String)

const GRIP := 40.0
const SWAP_S := 0.3           # how long a new Terminal draws before it replaces the live one

var address := ""
var record := {}
## A figure a plugin put on this card: { text, role, tip }, or empty. The card
## draws it above its frame, and its tip (lines) while the pointer is over it.
var badge := {}:
	set(value):
		if value != badge:
			badge = value
			queue_redraw()
## The world font size: the terminal's cells are that font's cells, in world
## units (Cell), whatever font the screen renders them at.
var font_size := Cell.FONT_SIZE:
	set(value):
		if value != font_size:
			font_size = value
			_present()
			queue_redraw()
## Whether keys typed on the canvas go to this terminal.
var typing := false:
	set(value):
		if value != typing:
			typing = value
			_sync_attach()
## Whether the keyboard selection (arrow keys) is on this card.
var selected := false:
	set(value):
		if value != selected:
			selected = value
			queue_redraw()
## The grid the operator resized the card to, held with a plain attach, or
## ZERO to follow the terminal.
var held := Vector2i.ZERO:
	set(value):
		if value != held:
			held = value
			if value == Vector2i.ZERO:
				_asked.clear()
			else:
				_asked[value] = true
			_sync_attach()
## Every grid this card has held since its hold began. hc reports sizes in
## order but late, so a report of one of them can be the card's own resize
## arriving after the hold moved on (a zoom and its way back), never another
## client's. Not pruned when a report matches the hold: the hold can return
## to an earlier grid while a later one's report is still on its way.
var _asked := {}
## The grid a corner drag is offering, drawn as an outline, or ZERO.
var preview := Vector2i.ZERO:
	set(value):
		preview = value
		queue_redraw()
## Until when (msec ticks) a second click on × closes it; 0 when not armed.
var armed_until := 0
var closing := false
var crt := false:
	set(value):
		crt = value
		if _sprite:
			_sprite.material = _crt_material() if crt else null

var _viewport: SubViewport
var _sprite: Sprite2D
var _terminal: Control
var _font := 0                   # the live Terminal's font size
var _next := {}                  # the Terminal being built at another font size, until it replaces the live one
var _shown := true               # false while a held card is parked off screen
var _view := {}                  # the last `present` call
var _grid := Vector2i.ZERO       # the live Terminal's grid
var _plain := false              # whether the live attach is plain (else --observe)
var _hover := false


## The grid the card shows: the one it holds, else the terminal's own.
func grid() -> Vector2i:
	return held if held != Vector2i.ZERO else Terminals.grid_of(record)


## The card's place in the layout, in world units.
func size() -> Vector2:
	return Cell.card_size(grid(), font_size)


## The frame as drawn: the layout's size, except that a live card's frame
## wraps the texture it shows, so no band of background is left where the
## font's cells do not match the world cells (below, or at the right).
func frame_size() -> Vector2:
	if not is_live():
		return size()
	return Vector2(0, Cell.TITLE_H) + _sprite.texture.get_size() * _sprite.scale


## The × in the title bar, in the card's own coordinates.
func close_rect() -> Rect2:
	return Rect2(frame_size().x - Cell.TITLE_H, 0, Cell.TITLE_H, Cell.TITLE_H)


## The corner grip, `reach` world units square, so it stays grabbable when the
## card is small on screen; never under GRIP, nor over a quarter of the card,
## which leaves the rest for moving and double-clicking it.
func grip_rect(reach := GRIP) -> Rect2:
	var frame := frame_size()
	var r := maxf(GRIP, minf(reach, minf(frame.x, frame.y) * 0.25))
	return Rect2(frame - Vector2(r, r), Vector2(r, r))


func is_armed() -> bool:
	return Time.get_ticks_msec() < armed_until


func is_live() -> bool:
	return _terminal != null


## True once the card shows its 1:1 font for a camera of `zoom_total` screen
## pixels per world unit: the last `present` was for that zoom, settled, at the
## live Terminal's font, and no second Terminal is still being built. A
## `present` for an earlier camera, or one whose font is still being swapped
## in, is not this state.
func is_crisp(zoom_total: float) -> bool:
	return is_live() and _next.is_empty() and not _view.is_empty() and _view["settled"] \
		and _view["font"] == _font and is_equal_approx(_view["zoom"], zoom_total)


func set_record(next: Dictionary) -> void:
	var before := Terminals.grid_of(record)
	record = next
	var now := Terminals.grid_of(record)
	# Another client resized the terminal (an event changed its grid to one
	# this card never held): the last one to size it wins, so let go.
	if held != Vector2i.ZERO and now != before and not _asked.has(now):
		held = Vector2i.ZERO
		released.emit(address)
	_sync_attach()


## Brings a live attach in line with `typing`, `held` and the grid: a new
## attach process only to switch between watching and a plain attach; a plain
## attach follows a new grid in place, an observer (which cannot resize)
## starts again at it.
func _sync_attach() -> void:
	queue_redraw()
	if not is_live():
		return
	var plain := typing or held != Vector2i.ZERO
	if plain != _plain or (grid() != _grid and not plain):
		var at := _font
		go_dark()
		go_live(at)
		return
	if grid() != _grid:
		_resize_live()
	_sync_focus()


func _sync_focus() -> void:
	if not _terminal.is_inside_tree():
		return
	_viewport.gui_disable_input = not typing
	_terminal.focus_mode = Control.FOCUS_ALL if typing else Control.FOCUS_NONE
	if typing:
		_terminal.grab_focus.call_deferred()
	else:
		_terminal.release_focus()


func _resize_live() -> void:
	_grid = grid()
	_drop_next()
	var px := Cell.term_px(_grid, _font)
	_viewport.size = Vector2i(px)
	_terminal.size = px
	if crt:
		_sprite.material = _crt_material()
	_present()


## Shows or parks a live card. A parked card keeps its attach (and so the
## grid it holds) but stops rendering.
func set_shown(shown: bool) -> void:
	_shown = shown
	if not is_live():
		return
	_sprite.visible = shown
	_viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS if shown else SubViewport.UPDATE_DISABLED


func set_hover(on: bool) -> void:
	if on != _hover:
		_hover = on
		queue_redraw()


## Sends one key event to the terminal; only a typing card takes them.
func type(event: InputEvent) -> void:
	if typing and is_live():
		_viewport.push_input(event)


## Whether a world point is on the screen of a typing card: where the mouse
## belongs to the terminal.
func over_screen(world_point: Vector2) -> bool:
	return typing and on_screen(world_point)


## The terminal cell (column, row) of a live card's screen at `world_point`, or
## (-1, -1) when the point is off the cells or the card is not live. The same
## mapping `mouse` makes: the texture is drawn `scale` world units per texel.
func cell_at(world_point: Vector2) -> Vector2i:
	if not is_live():
		return Vector2i(-1, -1)
	var texel := (world_point - position - _sprite.position) / _sprite.scale - Vector2(Cell.TERM_PAD, Cell.TERM_PAD)
	var cell := (texel / Cell.cell_px(_font)).floor()
	if cell.x < 0 or cell.y < 0 or cell.x >= _grid.x or cell.y >= _grid.y:
		return Vector2i(-1, -1)
	return Vector2i(cell)


## Whether a world point is on the screen of a live card, typing or not.
func on_screen(world_point: Vector2) -> bool:
	if not is_live():
		return false
	return Rect2(position + Vector2(0, Cell.TITLE_H), frame_size() - Vector2(0, Cell.TITLE_H)).has_point(world_point)


## Sends a mouse event that happened at `world_point` to the terminal, moved
## into the Terminal's own pixels: the screen is a texture drawn `scale` world
## units per texel at any zoom, so the Terminal's cell under the pointer is
## the point's offset from the screen's corner over that scale. The Terminal
## does the rest (selection, copy, scrollback, mouse reporting).
func mouse(event: InputEvent, world_point: Vector2) -> void:
	if not typing or not is_live():
		return
	var at := (world_point - position - _sprite.position) / _sprite.scale
	var moved := event.duplicate()
	moved.position = at
	moved.global_position = at
	_viewport.push_input(moved, true)


## Starts the attach at font size `font`, or moves a live card to it. godotty
## draws glyphs at its font size alone, so a card shows a crisp render only at
## the font that fits the screen (`Bands.render_font`), and a font cannot change
## on a running Terminal: the card builds a second Terminal at the new font
## beside the live one, and swaps them once the new one has drawn. Both attach
## at the same grid, so a plain attach never hands the terminal's size back.
func go_live(font: int) -> void:
	if is_live():
		set_shown(true)
		if font != _next.get("font", _font):
			_drop_next()
			if font != _font:
				_start_next(font)
		return
	if not ClassDB.class_exists("Terminal"):
		return
	_grid = grid()
	_plain = typing or held != Vector2i.ZERO
	var built := _build(font)
	_viewport = built["viewport"]
	_terminal = built["terminal"]
	_sprite = built["sprite"]
	_font = font
	_sprite.visible = true
	if typing:
		_terminal.grab_focus.call_deferred()
	if crt:
		_sprite.material = _crt_material()
	_present()
	queue_redraw()


## How the live render is drawn, given the font `font` and `fit` that
## `Bands.render_font` chose for the camera, and `zoom_total` screen pixels per
## world unit. Once the camera has settled on that font, the texture is drawn
## one texel per screen pixel (nearest, so any fractional offset stays sharp)
## from the terminal's corner; until then, and while a new font is being built,
## it is stretched to fill the terminal's area.
func present(font: int, fit: float, zoom_total: float, settled: bool) -> void:
	_view = { "font": font, "fit": fit, "zoom": zoom_total, "settled": settled }
	_present()


func _present() -> void:
	if not is_live() or _view.is_empty():
		return
	var frame := frame_size()
	_place_sprite()
	if frame_size() != frame:
		queue_redraw()


func _place_sprite() -> void:
	if _view["settled"] and _view["font"] == _font:
		_sprite.scale = Vector2.ONE * _view["fit"] / _view["zoom"]
		_sprite.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST if _view["fit"] == 1.0 else CanvasItem.TEXTURE_FILTER_LINEAR
	else:
		_sprite.scale = Cell.term_size(_grid, font_size) / Cell.term_px(_grid, _font)
		_sprite.texture_filter = CanvasItem.TEXTURE_FILTER_LINEAR


## A Terminal at `font`, with its viewport and the sprite that shows it. The
## sprite starts hidden, and the viewport renders always, so the Terminal has
## drawn by the time the sprite is shown.
func _build(font: int) -> Dictionary:
	var px := Cell.term_px(_grid, font)
	var viewport := SubViewport.new()
	viewport.size = Vector2i(px)
	viewport.transparent_bg = false
	viewport.gui_disable_input = not typing
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	var terminal: Control = ClassDB.instantiate("Terminal")
	terminal.font_size = font
	# The terminal's own default colours, set before it starts, so a reset
	# inside it returns to the theme.
	terminal.palette = Colours.palette()
	terminal.foreground_color = Colours.role("foreground")
	terminal.background_color = Colours.role("background")
	terminal.cursor_color = Colours.role("cursor")
	terminal.login_shell = false
	terminal.shell = _attach_script()
	terminal.size = px
	terminal.focus_mode = Control.FOCUS_ALL if typing else Control.FOCUS_NONE
	viewport.add_child(terminal)
	add_child(viewport)
	var sprite := Sprite2D.new()
	sprite.centered = false
	sprite.position = Vector2(0, Cell.TITLE_H)
	sprite.texture = viewport.get_texture()
	sprite.visible = false
	add_child(sprite)
	return { "font": font, "viewport": viewport, "terminal": terminal, "sprite": sprite }


func _start_next(font: int) -> void:
	_next = _build(font)
	# The pending render owns the callback. Closing a deck or changing zoom
	# can discard this viewport before the timeout fires.
	_next["timer"] = get_tree().create_timer(SWAP_S)
	_next["timer"].timeout.connect(_swap)


func _swap() -> void:
	_sprite.queue_free()
	_viewport.queue_free()
	_viewport = _next["viewport"]
	_terminal = _next["terminal"]
	_sprite = _next["sprite"]
	_font = _next["font"]
	_next = {}
	set_shown(_shown)
	_sync_focus()
	if crt:
		_sprite.material = _crt_material()
	_present()


func _drop_next() -> void:
	if _next.is_empty():
		return
	_next["timer"].timeout.disconnect(_swap)
	_next["sprite"].queue_free()
	_next["viewport"].queue_free()
	_next = {}


func go_dark() -> void:
	if not is_live():
		return
	_drop_next()
	_sprite.queue_free()
	_viewport.queue_free()
	_sprite = null
	_viewport = null
	_terminal = null
	_font = 0
	queue_redraw()


func _draw() -> void:
	var s := frame_size()
	var status := Terminals.status_of(record)
	var accent := Colours.pick("status_", status)
	var typing_colour := Colours.role("typing")
	var close_colour := Colours.role("close")
	var font := Fonts.ui()
	draw_rect(Rect2(Vector2(10, 14), s), Colours.role("shadow"))
	draw_rect(Rect2(Vector2.ZERO, s), Colours.role("background"))
	draw_rect(Rect2(0, 0, s.x, Cell.TITLE_H), Colours.role("surface") if not _hover else Colours.role("raised"))
	draw_rect(Rect2(0, 0, 8, Cell.TITLE_H), accent)
	# A card that is not live is a few pixels tall on screen: its name is the
	# canvas's label placer's, which keeps text from drawing over text.
	var words := is_live()
	if words:
		draw_string(font, Vector2(22, 30), Terminals.title_of(record), HORIZONTAL_ALIGNMENT_LEFT, s.x * 0.6, 22, Colours.role("text"))
		var right := "%s  %s  %s" % [Terminals.program_of(record), status, address]
		if Terminals.is_pinned(record):
			right = "pinned  " + right
		if Terminals.parent_of(record) != "":
			right = "of %s  %s" % [Terminals.parent_of(record), right]
		draw_string(font, Vector2(s.x * 0.6, 30), right.strip_edges(), HORIZONTAL_ALIGNMENT_RIGHT, s.x * 0.4 - 16, 18, Colours.role("muted"))
	if is_armed() or closing:
		draw_rect(Rect2(0, 0, s.x, Cell.TITLE_H), close_colour.darkened(0.45))
		var what := "closing…" if closing else "click × again to close %s" % Terminals.program_of(record)
		draw_string(font, Vector2(22, 30), what, HORIZONTAL_ALIGNMENT_LEFT, s.x - Cell.TITLE_H - 30, 22, Colours.role("text_bright"))
	elif typing:
		draw_string(font, Vector2(s.x * 0.35, 30), "typing · shift+esc to stop", HORIZONTAL_ALIGNMENT_CENTER, s.x * 0.3, 18, typing_colour)
	if Attention.needs_operator(record):
		# Blocked, or finished a turn nobody has looked at: a frame in the state's colour.
		draw_rect(Rect2(Vector2(-8, -8), s + Vector2(16, 16)), Colours.pick("status_", Attention.state_of(record)), false, 10.0)
	if selected and not typing:
		draw_rect(Rect2(Vector2(-6, -6), s + Vector2(12, 12)), Colours.role("text_bright"), false, 5.0)
	if typing:
		draw_rect(Rect2(Vector2(-4, -4), s + Vector2(8, 8)), typing_colour, false, 6.0)
	else:
		draw_rect(Rect2(Vector2.ZERO, s), accent if _hover else Colours.role("border"), false, 3.0)
	# The close button and the corner grip.
	var x := close_rect()
	var mark := close_colour if is_armed() or _hover else Colours.role("muted")
	var c := x.get_center()
	draw_line(c - Vector2(9, 9), c + Vector2(9, 9), mark, 3.0)
	draw_line(c + Vector2(-9, 9), c + Vector2(9, -9), mark, 3.0)
	if _hover or preview != Vector2i.ZERO:
		for i in 3:
			var k := 10.0 + i * 10.0
			draw_line(s - Vector2(k, 4), s - Vector2(4, k), Colours.role("muted"), 3.0)
	if preview != Vector2i.ZERO:
		var p := Cell.card_size(preview, font_size)
		draw_rect(Rect2(Vector2.ZERO, p), typing_colour, false, 4.0)
		if words:
			draw_string(font, p - Vector2(320, 24), "%d × %d" % [preview.x, preview.y], HORIZONTAL_ALIGNMENT_RIGHT, 300, 28, typing_colour)
	if words and not badge.is_empty() and Colours.has(badge.get("role", "")):
		_draw_badge(font, s)


## The plugin's figure above the card's right end, and its tip over it while hovered.
func _draw_badge(font: Font, s: Vector2) -> void:
	var colour := Colours.role(badge["role"])
	var text := str(badge.get("text", ""))
	var width := font.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, 22).x
	draw_string(font, Vector2(s.x - width, -12), text, HORIZONTAL_ALIGNMENT_LEFT, -1, 22, colour)
	var lines := str(badge.get("tip", "")).split("\n", false)
	if not _hover or lines.is_empty():
		return
	var box := Vector2(0, lines.size() * 24.0 + 12.0)
	for line in lines:
		box.x = maxf(box.x, font.get_string_size(line, HORIZONTAL_ALIGNMENT_LEFT, -1, 18).x + 16.0)
	var top := Vector2(s.x - box.x, -box.y - 40.0)
	draw_rect(Rect2(top, box), Colours.role("panel"))
	draw_rect(Rect2(top, box), Colours.role("border"), false, 2.0)
	for i in lines.size():
		draw_string(font, top + Vector2(8, 24.0 * (i + 1)), lines[i], HORIZONTAL_ALIGNMENT_LEFT, -1, 18, Colours.role("text"))


## `shell` names a program and takes no arguments, so each attach runs a
## two-line script written for its address and kind.
func _attach_script() -> String:
	var kind := "attach" if _plain else "observe"
	var dir := OS.get_user_data_dir().path_join("attach")
	DirAccess.make_dir_recursive_absolute(dir)
	# A remote terminal's address is `machine/t7`; the file name keeps it flat.
	var path := dir.path_join("%s-%s.sh" % [address.validate_filename(), kind])
	var file := FileAccess.open(path, FileAccess.WRITE)
	var flag := "" if _plain else " --observe"
	file.store_string("#!/bin/sh\nexec hc attach%s '%s'\n" % [flag, address])
	file.close()
	OS.execute("chmod", PackedStringArray(["+x", path]))
	return path


func _crt_material() -> ShaderMaterial:
	var m := ShaderMaterial.new()
	m.shader = CRT
	m.set_shader_parameter("rows", float(_grid.y))
	return m

