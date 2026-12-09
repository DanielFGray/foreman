## One hc terminal on the canvas: a frame with a title bar, and, while it is
## live, the terminal's screen.
##
## The screen is a godotty Terminal running `hc attach --observe <address>`
## inside a SubViewport. The canvas shows the viewport's texture, so the
## terminal renders at a resolution chosen for the zoom (crisp text when close,
## cheap when far), and a CRT shader can treat the whole screen as one image.
## Observing never types into or resizes the terminal, so a herdr-app pane
## showing the same terminal is untouched. Freeing the Terminal ends its
## observer process.
extends Node2D

const Terminals := preload("res://src/terminals.gd")
const Layout := preload("res://src/layout.gd")
const CRT := preload("res://src/crt.gdshader")
const Fonts := preload("res://src/fonts.gd")

const STATUS_COLOURS := {
	"working": Color("#e5b567"),
	"blocked": Color("#e06c75"),
	"idle": Color("#7fb4ca"),
	"done": Color("#8fbf7f"),
}

var address := ""
var record := {}
var crt := false:
	set(value):
		crt = value
		if _sprite:
			_sprite.material = _crt_material() if crt else null

var _viewport: SubViewport
var _sprite: Sprite2D
var _terminal: Control
var _scale := 0.0
var _grid := Vector2i.ZERO
var _hover := false


func size() -> Vector2:
	return Layout.card_size(Terminals.grid_of(record))


func is_live() -> bool:
	return _terminal != null


func set_record(next: Dictionary) -> void:
	record = next
	var grid := Terminals.grid_of(record)
	if is_live() and grid != _grid:
		# A new grid needs a Terminal of a new size; an observer of the old
		# size would wrap the new screen.
		go_dark()
	queue_redraw()


func set_hover(on: bool) -> void:
	if on != _hover:
		_hover = on
		queue_redraw()


## Starts the observer at `render_scale`, or re-renders a live one at a new
## scale. The Terminal keeps its logical size, so its grid never changes.
func go_live(render_scale: float) -> void:
	if is_live():
		if not is_equal_approx(render_scale, _scale):
			_scale = render_scale
			_viewport.size = Vector2i((_viewport.size_2d_override * _scale).ceil())
			_sprite.scale = Vector2.ONE / _scale
		return
	if not ClassDB.class_exists("Terminal"):
		return
	_grid = Terminals.grid_of(record)
	_scale = render_scale
	var logical := Vector2i(Layout.term_size(_grid))
	_viewport = SubViewport.new()
	_viewport.size_2d_override = logical
	_viewport.size_2d_override_stretch = true
	_viewport.size = Vector2i((Vector2(logical) * _scale).ceil())
	_viewport.transparent_bg = false
	_viewport.gui_disable_input = true
	_terminal = ClassDB.instantiate("Terminal")
	_terminal.font_size = Layout.FONT_SIZE
	_terminal.login_shell = false
	_terminal.shell = _observer_script()
	_terminal.size = Vector2(logical)
	_terminal.focus_mode = Control.FOCUS_NONE
	_viewport.add_child(_terminal)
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
	draw_rect(Rect2(Vector2.ZERO, s), accent if _hover else Color("#363a46"), false, 3.0)
	if not is_live():
		var body := Rect2(0, Layout.TITLE_H, s.x, s.y - Layout.TITLE_H)
		var label := Terminals.program_of(record)
		if label == "":
			label = address
		var px := clampi(int(body.size.y / 5.0), 24, 260)
		draw_string(font, Vector2(0, body.get_center().y + px * 0.35), label, HORIZONTAL_ALIGNMENT_CENTER, s.x, px, accent.darkened(0.15))


## `shell` names a program and takes no arguments, so each observer runs a
## two-line script written for its address.
func _observer_script() -> String:
	var dir := OS.get_user_data_dir().path_join("observe")
	DirAccess.make_dir_recursive_absolute(dir)
	# A remote terminal's address is `machine/t7`; the file name keeps it flat.
	var path := dir.path_join(address.validate_filename() + ".sh")
	var file := FileAccess.open(path, FileAccess.WRITE)
	file.store_string("#!/bin/sh\nexec hc attach --observe '%s'\n" % address)
	file.close()
	OS.execute("chmod", PackedStringArray(["+x", path]))
	return path


func _crt_material() -> ShaderMaterial:
	var m := ShaderMaterial.new()
	m.shader = CRT
	m.set_shader_parameter("rows", float(_grid.y))
	return m

