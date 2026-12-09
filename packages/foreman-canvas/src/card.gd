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
const Layout := preload("res://src/layout.gd")
const CRT := preload("res://src/crt.gdshader")
const Fonts := preload("res://src/fonts.gd")

signal released(address: String)

const TYPING_COLOUR := Color("#f0c674")
const CLOSE_COLOUR := Color("#e06c75")
const GRIP := 40.0
const STATUS_COLOURS := {
	"working": Color("#e5b567"),
	"blocked": Color("#e06c75"),
	"idle": Color("#7fb4ca"),
	"done": Color("#8fbf7f"),
}

var address := ""
var record := {}
## Whether keys typed on the canvas go to this terminal.
var typing := false:
	set(value):
		if value != typing:
			typing = value
			_sync_attach()
## The grid the operator resized the card to, held with a plain attach, or
## ZERO to follow the terminal.
var held := Vector2i.ZERO:
	set(value):
		if value != held:
			held = value
			_sync_attach()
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
var _scale := 0.0
var _grid := Vector2i.ZERO       # the live Terminal's grid
var _plain := false              # whether the live attach is plain (else --observe)
var _hover := false


## The grid the card shows: the one it holds, else the terminal's own.
func grid() -> Vector2i:
	return held if held != Vector2i.ZERO else Terminals.grid_of(record)


func size() -> Vector2:
	return Layout.card_size(grid())


## The × in the title bar, in the card's own coordinates.
func close_rect() -> Rect2:
	return Rect2(size().x - Layout.TITLE_H, 0, Layout.TITLE_H, Layout.TITLE_H)


## The corner grip, `reach` world units square, so it stays grabbable when the
## card is small on screen; never under GRIP, nor over a quarter of the card,
## which leaves the rest for moving and double-clicking it.
func grip_rect(reach := GRIP) -> Rect2:
	var r := maxf(GRIP, minf(reach, minf(size().x, size().y) * 0.25))
	return Rect2(size() - Vector2(r, r), Vector2(r, r))


func is_armed() -> bool:
	return Time.get_ticks_msec() < armed_until


func is_live() -> bool:
	return _terminal != null


func set_record(next: Dictionary) -> void:
	var before := Terminals.grid_of(record)
	record = next
	var now := Terminals.grid_of(record)
	# Another client resized the terminal (an event changed its grid to one
	# this card does not hold): the last one to size it wins, so let go.
	if held != Vector2i.ZERO and now != before and now != held:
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
		var at := _scale
		go_dark()
		go_live(at)
		return
	if grid() != _grid:
		_resize_live()
	_viewport.gui_disable_input = not typing
	_terminal.focus_mode = Control.FOCUS_ALL if typing else Control.FOCUS_NONE
	if typing:
		_terminal.grab_focus.call_deferred()
	else:
		_terminal.release_focus()


func _resize_live() -> void:
	_grid = grid()
	var logical := Vector2i(Layout.term_size(_grid))
	_viewport.size_2d_override = logical
	_viewport.size = Vector2i((Vector2(logical) * _scale).ceil())
	_terminal.size = Vector2(logical)
	if crt:
		_sprite.material = _crt_material()


## Shows or parks a live card. A parked card keeps its attach (and so the
## grid it holds) but stops rendering.
func set_shown(shown: bool) -> void:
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


## Starts the attach at `render_scale`, or re-renders a live one at a new
## scale. The Terminal keeps its logical size, so its grid never changes.
func go_live(render_scale: float) -> void:
	if is_live():
		set_shown(true)
		if not is_equal_approx(render_scale, _scale):
			_scale = render_scale
			_viewport.size = Vector2i((_viewport.size_2d_override * _scale).ceil())
			_sprite.scale = Vector2.ONE / _scale
		return
	if not ClassDB.class_exists("Terminal"):
		return
	_grid = grid()
	_plain = typing or held != Vector2i.ZERO
	_scale = render_scale
	var logical := Vector2i(Layout.term_size(_grid))
	_viewport = SubViewport.new()
	_viewport.size_2d_override = logical
	_viewport.size_2d_override_stretch = true
	_viewport.size = Vector2i((Vector2(logical) * _scale).ceil())
	_viewport.transparent_bg = false
	_viewport.gui_disable_input = not typing
	_terminal = ClassDB.instantiate("Terminal")
	_terminal.font_size = Layout.FONT_SIZE
	_terminal.login_shell = false
	_terminal.shell = _attach_script()
	_terminal.size = Vector2(logical)
	_terminal.focus_mode = Control.FOCUS_ALL if typing else Control.FOCUS_NONE
	_viewport.add_child(_terminal)
	if typing:
		_terminal.grab_focus.call_deferred()
	add_child(_viewport)
	_sprite = Sprite2D.new()
	_sprite.centered = false
	_sprite.position = Vector2(0, Layout.TITLE_H)
	_sprite.texture = _viewport.get_texture()
	_sprite.scale = Vector2.ONE / _scale
	_sprite.texture_filter = CanvasItem.TEXTURE_FILTER_LINEAR
	if crt:
		_sprite.material = _crt_material()
	add_child(_sprite)
	queue_redraw()


func go_dark() -> void:
	if not is_live():
		return
	_sprite.queue_free()
	_viewport.queue_free()
	_sprite = null
	_viewport = null
	_terminal = null
	_scale = 0.0
	queue_redraw()


func _draw() -> void:
	var s := size()
	var status := Terminals.status_of(record)
	var accent: Color = STATUS_COLOURS.get(status, Color("#5c6370"))
	var font := Fonts.ui()
	draw_rect(Rect2(Vector2(10, 14), s), Color(0, 0, 0, 0.35))
	draw_rect(Rect2(Vector2.ZERO, s), Color("#1a1b21"))
	draw_rect(Rect2(0, 0, s.x, Layout.TITLE_H), Color("#262832") if not _hover else Color("#30333f"))
	draw_rect(Rect2(0, 0, 8, Layout.TITLE_H), accent)
	draw_string(font, Vector2(22, 30), Terminals.title_of(record), HORIZONTAL_ALIGNMENT_LEFT, s.x * 0.6, 22, Color("#d7dae0"))
	var right := "%s  %s  %s" % [Terminals.program_of(record), status, address]
	draw_string(font, Vector2(s.x * 0.6, 30), right.strip_edges(), HORIZONTAL_ALIGNMENT_RIGHT, s.x * 0.4 - 16, 18, Color("#8b92a5"))
	if is_armed() or closing:
		draw_rect(Rect2(0, 0, s.x, Layout.TITLE_H), CLOSE_COLOUR.darkened(0.45))
		var what := "closing…" if closing else "click × again to close %s" % Terminals.program_of(record)
		draw_string(font, Vector2(22, 30), what, HORIZONTAL_ALIGNMENT_LEFT, s.x - Layout.TITLE_H - 30, 22, Color.WHITE)
	elif typing:
		draw_string(font, Vector2(s.x * 0.35, 30), "typing · shift+esc to stop", HORIZONTAL_ALIGNMENT_CENTER, s.x * 0.3, 18, TYPING_COLOUR)
	if typing:
		draw_rect(Rect2(Vector2(-4, -4), s + Vector2(8, 8)), TYPING_COLOUR, false, 6.0)
	else:
		draw_rect(Rect2(Vector2.ZERO, s), accent if _hover else Color("#363a46"), false, 3.0)
	# The close button and the corner grip.
	var x := close_rect()
	var mark := CLOSE_COLOUR if is_armed() or _hover else Color("#8b92a5")
	var c := x.get_center()
	draw_line(c - Vector2(9, 9), c + Vector2(9, 9), mark, 3.0)
	draw_line(c + Vector2(-9, 9), c + Vector2(9, -9), mark, 3.0)
	if _hover or preview != Vector2i.ZERO:
		for i in 3:
			var k := 10.0 + i * 10.0
			draw_line(s - Vector2(k, 4), s - Vector2(4, k), Color("#8b92a5"), 3.0)
	if preview != Vector2i.ZERO:
		var p := Layout.card_size(preview)
		draw_rect(Rect2(Vector2.ZERO, p), TYPING_COLOUR, false, 4.0)
		draw_string(font, p - Vector2(320, 24), "%d × %d" % [preview.x, preview.y], HORIZONTAL_ALIGNMENT_RIGHT, 300, 28, TYPING_COLOUR)
	if not is_live():
		var body := Rect2(0, Layout.TITLE_H, s.x, s.y - Layout.TITLE_H)
		var label := Terminals.program_of(record)
		if label == "":
			label = address
		var px := clampi(int(body.size.y / 5.0), 24, 260)
		draw_string(font, Vector2(0, body.get_center().y + px * 0.35), label, HORIZONTAL_ALIGNMENT_CENTER, s.x, px, accent.darkened(0.15))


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

