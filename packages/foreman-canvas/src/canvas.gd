## The infinite canvas: every live hc terminal as a card, grouped into one lot
## per project, on a floor the camera pans and zooms across.
##
## The wheel pans (Shift+wheel sideways); Ctrl+wheel or a pinch zooms about
## the pointer, and over a typing card's screen the mouse (wheel included, but
## not Ctrl+wheel) goes to its terminal; dragging empty floor (or with the middle button)
## pans; dragging a title bar moves a card, and dragging its corner resizes
## the terminal; both are kept in user://layout.json. The × in a title bar
## closes the terminal, after a second click when that would end an agent or
## a running command. Double-click a card to fly to it, empty
## floor (or F) to see everything. C toggles the CRT look. Click a live card's
## screen to type into it; Shift+Esc, or a click anywhere else, stops typing.
## Esc itself goes to the terminal, where programs use it. Ctrl+= and Ctrl+-
## step the font size, Ctrl+0 resets it, typing or not: the font's cells are
## the terminals' cells against the floor, so every card grows or shrinks, and
## the camera stays. New and resized terminals are capped at what fits the
## window at that size. Once the camera has been still for SNAP_AFTER it eases
## to the nearest zoom at which some font's cells are exactly the world cells
## on screen (`Lod.snap_zoom`), where each card draws its text 1:1 and its
## frame wraps it.
##
## The busiest project's lot (or the one `--project=<name>` names) shows its
## pipeline as a production line, from foreman's UI contract (`ui_client.gd`):
## the Factory stream says where each task stands, the Pipeline stream where
## each block is, and the card of each task's agent stands under its block,
## joined by the token's `terminal`. The canvas keeps only the latest value of
## each stream.
extends Node2D

const Terminals := preload("res://src/terminals.gd")
const Layout := preload("res://src/layout.gd")
const Lod := preload("res://src/lod.gd")
const Fonts := preload("res://src/fonts.gd")
const Colours := preload("res://src/theme.gd")
const CardScript := preload("res://src/card.gd")
const FactoryWorld := preload("res://src/factory_world.gd")
const VIEW_FILE := "user://layout.json"
const SETTINGS_FILE := "user://settings.json"
const GRIP_PX := 18.0         # the corner grip's least size on screen
const ARM_MS := 3000          # how long a first click on × waits for the second

const MIN_ZOOM := 0.02
const MAX_ZOOM := 4.0
const EASE := 14.0
const ZOOM_STEP := 1.15       # Ctrl+wheel, per notch
const PAN_STEP := 90.0        # wheel, screen pixels per notch
const NAME_PX := 15.0         # floating lot names, in screen pixels
const SNAP_AFTER := 0.15      # how long the camera is still before it snaps to a font's zoom
const FONT_NOTE_S := 3.0      # how long the HUD announces a font size change

@onready var camera: Camera2D = $Camera
@onready var floor_rect: ColorRect = $Floor/Rect
@onready var world: Node2D = $World
@onready var lots: Node2D = $World/Lots
@onready var names: Node2D = $Names
@onready var hud: Label = $Hud/Label
@onready var feed: Node = $Feed
@onready var ui: Node = $Ui
@onready var belt: Node2D = $World/Belt
@onready var plugins: Node = $Plugins
@onready var attention: Node2D = $World/Attention

var cards := {}            # address -> card node
var places := {}           # address -> Rect2, from Layout.arrange
var lot_rects := []        # [{ name, rect }]
var moved := {}            # address -> Vector2, cards the operator dragged
var held := {}             # Terminals.key_of -> Vector2i, grids the operator resized terminals to
var crt := false
## The world font size: a terminal's cells are that font's cells against the
## floor (Layout). Ctrl+= / Ctrl+- / Ctrl+0 change it.
var font_size := Layout.FONT_SIZE
var feed_note := ""
var _grabbed := false      # a mouse press began on the typing card's screen and is still held
var typing_card := ""      # address of the card keys go to, or ""

var factory := {}          # the latest Factory value
var project := ""          # whose line the belt draws
var drawing := {}          # that project's latest DrawingView
var belt_line := {}        # what the belt shows, from FactoryWorld
var factory_note := ""
var _wanted := ""          # --project=<name>
var _awaited := ""         # address of a terminal a plugin attached before the floor had it
var _pipeline_stream := ""

var zoom := 0.2
var pos := Vector2.ZERO
var goal_zoom := 0.2
var goal_pos := Vector2.ZERO
var anchor = null          # [world point, screen point] held still while zooming

var _panning := false
var _dragging := ""        # address of the card being moved
var _resizing := ""        # address of the card whose corner is dragged
var _drag_offset := Vector2.ZERO
var _fitted := false
var _lod_wait := 0.0
var _still := 0.0          # how long the camera has stood still, in seconds
var _font_note_until := 0  # msec ticks until which the HUD announces the font size


func _ready() -> void:
	_apply_theme()
	_load_view()
	_load_settings()
	lots.draw.connect(_draw_lots)
	names.draw.connect(_draw_names)
	feed.changed.connect(_on_terminals)
	feed.down.connect(func(reason): feed_note = reason)
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--project="):
			_wanted = arg.trim_prefix("--project=")
	ui.state.connect(func(text): factory_note = "" if text == "live" else "foreman: " + text)
	ui.stream("Factory", null, _on_factory, func(why): factory_note = "Factory: " + why)
	plugins.pan_to.connect(pan_to_project)
	plugins.focus_terminal.connect(focus_terminal)
	plugins.attach.connect(attach_terminal)
	plugins.connect_to($PluginClient)
	attention.setup(self)
	attention.settled_changed.connect(_on_settled_changed)


func _process(delta: float) -> void:
	_ease_camera(delta)
	_snap_camera(delta)
	_lod_wait -= delta
	if _lod_wait <= 0.0:
		_lod_wait = 0.1
		_update_lod()
	_update_hud()


# --- terminals -------------------------------------------------------------

func _on_terminals(all: Dictionary) -> void:
	feed_note = ""
	var terminals: Dictionary = attention.observe(all)
	for address in cards.keys():
		if not terminals.has(address):
			if address == typing_card:
				typing_card = ""
			cards[address].go_dark()
			cards[address].queue_free()
			cards.erase(address)
	var fresh := {}
	for address in terminals:
		if not cards.has(address):
			var card: Node2D = CardScript.new()
			card.address = address
			card.crt = crt
			card.font_size = font_size
			card.released.connect(_on_released)
			world.add_child(card)
			cards[address] = card
			fresh[address] = true
			card.set_record(terminals[address])
			card.held = held.get(Terminals.key_of(terminals[address]), Vector2i.ZERO)
		else:
			cards[address].set_record(terminals[address])
	_relayout(terminals, fresh)
	plugins.set_terminals(all)
	if _awaited != "" and cards.has(_awaited):
		fly_to_card(_awaited)
		_awaited = ""
		_fitted = true
	elif not _fitted and not cards.is_empty():
		_fitted = true
		fit(_all_bounds(), true)


## The settled set changed: the settled cards leave or rejoin the floor.
func _on_settled_changed() -> void:
	_on_terminals(feed.terminals)
	_save_view()


# --- the factory -----------------------------------------------------------

func _on_factory(value: Dictionary) -> void:
	factory = value
	attention.observe_factory(value)
	var next := FactoryWorld.project_of(value, _wanted)
	if next != project:
		if _pipeline_stream != "":
			ui.stop(_pipeline_stream)
		project = next
		drawing = {}
		_pipeline_stream = ""
		if next != "":
			_pipeline_stream = ui.stream("Pipeline", { "project": next, "flow": "across" }, _on_pipeline,
				func(why): factory_note = "Pipeline: " + why)
	_relayout(feed.terminals)


func _on_pipeline(shown: Dictionary) -> void:
	drawing = shown["drawing"]
	_relayout(feed.terminals)


## The belt's contents for the latest readings, or {} until both streams have
## spoken: the line's size, each agent card's offset, the leaders and tokens.
func _line_of(terminals: Dictionary) -> Dictionary:
	if factory.is_empty() or drawing.is_empty():
		return {}
	var box = FactoryWorld.box_of(factory, project)
	if box == null:
		return {}
	var placed := FactoryWorld.card_places(box, drawing, Layout.sizes_of(terminals, font_size, held))
	var offsets := {}
	for address in placed["cards"]:
		offsets[address] = placed["cards"][address]["at"]
	return {
		"project": project,
		"size": placed["size"],
		"cards": offsets,
		"blocks": placed["cards"],
		"leaders": placed["leaders"],
		"tokens": FactoryWorld.token_places(box, drawing),
	}


## Moves every card to its place. A new card appears there; one that already
## stood somewhere slides, so a terminal joining a lot visibly makes room.
func _relayout(terminals: Dictionary, fresh := {}) -> void:
	terminals = attention.without_settled(terminals)
	var screen := get_viewport_rect().size
	belt_line = _line_of(terminals)
	var placed := Layout.arrange(terminals, Layout.sizes_of(terminals, font_size, held), moved, screen.x / screen.y, belt_line)
	places = placed["cards"]
	lot_rects = placed["lots"]
	belt.visible = not belt_line.is_empty()
	if not belt_line.is_empty():
		for lot in lot_rects:
			if lot["name"] == project:
				belt.position = lot["rect"].position + Vector2(0, Layout.LOT_HEADER)
		belt.show_reading(drawing, belt_line["tokens"], belt_line["leaders"])
	for address in places:
		var card: Node2D = cards[address]
		var to: Vector2 = places[address].position
		if fresh.has(address) or address == _dragging:
			card.position = to
		elif card.position != to:
			create_tween().tween_property(card, "position", to, 0.35).set_trans(Tween.TRANS_CUBIC).set_ease(Tween.EASE_OUT)
	lots.queue_redraw()
	names.queue_redraw()
	attention.mark_lots(lot_rects, feed.terminals)


## Gives the floor shader and the HUD their colours from the theme.
func _apply_theme() -> void:
	var mat := floor_rect.material as ShaderMaterial
	mat.set_shader_parameter("floor_colour", Colours.role("floor"))
	mat.set_shader_parameter("dot_colour", Colours.role("grid_dot"))
	(hud.get_theme_stylebox("normal") as StyleBoxFlat).bg_color = Colours.role("panel")
	hud.add_theme_color_override("font_color", Colours.role("label"))


## Close up, each lot's name sits in its header above the cards.
func _draw_lots() -> void:
	var font := Fonts.ui()
	for lot in lot_rects:
		var r: Rect2 = lot["rect"].grow(60)
		lots.draw_rect(r, Colours.role("lot_fill"))
		lots.draw_rect(r, Colours.role("lot_edge"), false, 4.0)
		if not _names_float():
			lots.draw_string(font, r.position + Vector2(60, 150), lot["name"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x - 120, 110, Colours.role("label"))


## Far out, the header text would be a few pixels tall, so each name floats
## over the middle of its lot at a fixed screen size, like a map label.
func _draw_names() -> void:
	if not _names_float():
		return
	var font := Fonts.ui()
	var px := NAME_PX / zoom
	for lot in lot_rects:
		var r: Rect2 = lot["rect"]
		var width := font.get_string_size(lot["name"], HORIZONTAL_ALIGNMENT_LEFT, -1, int(px)).x
		width = minf(width, r.size.x)
		var at := Vector2(r.get_center().x - width * 0.5, r.position.y + px * 1.1)
		names.draw_rect(Rect2(at - Vector2(px * 0.4, px * 1.05), Vector2(width + px * 0.8, px * 1.5)), Colours.role("plate"))
		names.draw_string(font, at, lot["name"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x, int(px), Colours.role("text"))


func _names_float() -> bool:
	return 110.0 * zoom < NAME_PX


# --- camera ----------------------------------------------------------------

## Flies the camera so `rect` fills most of the window.
func fit(rect: Rect2, now := false) -> void:
	if rect.size == Vector2.ZERO:
		return
	var screen := get_viewport_rect().size
	goal_zoom = clampf(minf(screen.x / rect.size.x, screen.y / rect.size.y) * 0.92, MIN_ZOOM, MAX_ZOOM)
	goal_pos = rect.get_center()
	anchor = null
	if now:
		zoom = goal_zoom
		pos = goal_pos


## Flies the camera to a project's lot. False when the canvas has no such lot.
func pan_to_project(name: String) -> bool:
	for lot in lot_rects:
		if lot["name"] == name:
			fit(lot["rect"].grow(60))
			return true
	return false


## Flies the camera to a terminal's card. False when the floor has no such card.
func fly_to_card(address: String) -> bool:
	if not places.has(address):
		return false
	fit(places[address])
	return true


## A plugin's FocusTerminal: flies to the card and gives it the keyboard. The
## card types only while it is live, so a terminal that is not drawn yet
## takes no keys. False when the floor has no such card.
func focus_terminal(address: String) -> bool:
	if not fly_to_card(address):
		return false
	type_into(address)
	return true


## A plugin's Attach: flies to the card of a terminal. A terminal the floor
## has no card for yet gets one when `hc events` reports it; the camera flies
## there then. Only the latest wait is kept.
func attach_terminal(address: String) -> bool:
	if fly_to_card(address):
		return true
	_awaited = address
	return false


func _zoom_at(factor: float, screen_point: Vector2) -> void:
	goal_zoom = clampf(goal_zoom * factor, MIN_ZOOM, MAX_ZOOM)
	anchor = [screen_to_world(screen_point), screen_point]


func _ease_camera(delta: float) -> void:
	var k := 1.0 - exp(-EASE * delta)
	var before := zoom
	zoom = exp(lerpf(log(zoom), log(goal_zoom), k))
	if absf(zoom - goal_zoom) < goal_zoom * 0.001:
		zoom = goal_zoom
	if anchor != null:
		pos = _pos_holding(anchor[0], anchor[1], zoom)
		goal_pos = _pos_holding(anchor[0], anchor[1], goal_zoom)
		if zoom == goal_zoom:
			anchor = null
	else:
		pos = pos.lerp(goal_pos, k)
	if zoom != before:
		lots.queue_redraw()
		names.queue_redraw()
	camera.zoom = Vector2(zoom, zoom)
	camera.position = pos
	var screen := get_viewport_rect().size
	var mat := floor_rect.material as ShaderMaterial
	mat.set_shader_parameter("zoom", zoom)
	mat.set_shader_parameter("origin", pos - screen * 0.5 / zoom)


## Once the camera has stood still for SNAP_AFTER, eases its zoom to the
## nearest one at which a font's cell is the world cell on screen. The point at
## the middle of the window stays put.
func _snap_camera(delta: float) -> void:
	if anchor != null or _panning or not is_equal_approx(zoom, goal_zoom) or pos.distance_to(goal_pos) > 0.5 / zoom:
		_still = 0.0
		return
	_still += delta
	if _still < SNAP_AFTER:
		return
	var to := _snapped_zoom(goal_zoom)
	if not is_equal_approx(to, goal_zoom):
		_zoom_at(to / goal_zoom, get_viewport_rect().size * 0.5)


## Runs the camera's easing and snapping to rest at once, in fixed steps, not
## real time: for tests and tools that read the camera after a move.
func rest_camera() -> void:
	for i in 400:
		_ease_camera(0.1)
		_snap_camera(SNAP_AFTER)
		if _still >= SNAP_AFTER and anchor == null and is_equal_approx(zoom, goal_zoom):
			return


func _snapped_zoom(at: float) -> float:
	return Lod.snap_zoom(at, font_size, _screen_scale(), MIN_ZOOM, MAX_ZOOM)


## The camera position that puts `world_point` under `screen_point` at `z`.
func _pos_holding(world_point: Vector2, screen_point: Vector2, z: float) -> Vector2:
	return world_point - (screen_point - get_viewport_rect().size * 0.5) / z


func screen_to_world(p: Vector2) -> Vector2:
	return pos + (p - get_viewport_rect().size * 0.5) / zoom


func view_rect() -> Rect2:
	var screen := get_viewport_rect().size
	return Rect2(pos - screen * 0.5 / zoom, screen / zoom)


func _all_bounds() -> Rect2:
	var rects := []
	for lot in lot_rects:
		rects.append(lot["rect"])
	for address in cards:
		rects.append(Rect2(cards[address].position, cards[address].size()))
	return Layout.bounds(rects).grow(200)


# --- font size -------------------------------------------------------------

## Pixels the screen draws per canvas unit: the window's content scale. The
## camera's zoom comes on top of it.
func _screen_scale() -> float:
	return get_viewport().get_final_transform().get_scale().x


## Ctrl+= and Ctrl+- step the font size, Ctrl+0 returns it to the layout's;
## whether `event` was one of them.
func _font_key(event: InputEventKey) -> bool:
	if not event.pressed or not event.ctrl_pressed:
		return false
	match event.keycode:
		KEY_EQUAL, KEY_PLUS, KEY_KP_ADD:
			set_font_size(Lod.step_font(font_size, 1))
		KEY_MINUS, KEY_KP_SUBTRACT:
			set_font_size(Lod.step_font(font_size, -1))
		KEY_0, KEY_KP_0:
			set_font_size(Layout.FONT_SIZE)
		_:
			return false
	return true


## Sets the world font size and lays the cards out again at it. The camera
## stays where it is.
func set_font_size(font: int) -> void:
	_font_note_until = Time.get_ticks_msec() + int(FONT_NOTE_S * 1000.0)
	if font == font_size:
		return
	font_size = font
	_save_settings()
	for address in cards:
		cards[address].font_size = font_size
	_relayout(feed.terminals)


## The most cols x rows a terminal may have: what fits the window at the
## font size, under a title bar, so it reads without panning. At the zoom
## where the world font is drawn 1:1 a world unit is a screen pixel.
func _grid_cap() -> Vector2i:
	return Layout.fit_grid(get_viewport_rect().size * _screen_scale(), font_size, Layout.TITLE_H)


# --- level of detail -------------------------------------------------------

func _update_lod() -> void:
	var rects := {}
	var live := {}
	for address in cards:
		var card: Node2D = cards[address]
		rects[address] = Rect2(card.position, card.size())
		if card.is_live():
			live[address] = true
	var want := Lod.live_set(rects, view_rect(), zoom, live, Layout.cell_px(font_size).y)
	# The card being typed into stays live wherever the camera goes.
	if typing_card != "" and not typing_card in want:
		want.append(typing_card)
	# Crisp 1:1 drawing waits for the snap, so a font changes once, not twice.
	var settled := anchor == null and is_equal_approx(zoom, goal_zoom) and is_equal_approx(_snapped_zoom(zoom), zoom)
	var screen_scale := _screen_scale()
	for address in cards:
		var card: Node2D = cards[address]
		if address in want:
			var pick := Lod.render_font(Layout.cell_px(font_size) * zoom * screen_scale, card.grid())
			# A new font builds a second Terminal, so wait for the zoom to
			# settle before changing it on a card that is already live.
			if not card.is_live() or settled:
				card.go_live(pick["font"])
			card.present(pick["font"], pick["scale"], zoom * screen_scale, settled)
		elif card.held != Vector2i.ZERO:
			# Off screen, a held card keeps its attach, which keeps its grid.
			if not card.is_live():
				card.go_live(font_size)
			card.set_shown(false)
		else:
			card.go_dark()


# --- input -----------------------------------------------------------------

## Keys go to the typing card before anything else sees them, so the canvas's
## own shortcuts (F, C, R...) are letters in the terminal while typing.
func _input(event: InputEvent) -> void:
	if typing_card == "" or not event is InputEventKey:
		return
	get_viewport().set_input_as_handled()
	# The font size is the canvas's even while typing: Ctrl+= is not a
	# program's key here.
	if _font_key(event):
		return
	if event.pressed and event.keycode == KEY_ESCAPE and event.shift_pressed:
		type_into("")
		return
	cards[typing_card].type(event)


## Makes `address` the card keys go to ("" for none).
func type_into(address: String) -> void:
	if typing_card == address:
		return
	if typing_card != "" and cards.has(typing_card):
		cards[typing_card].typing = false
	typing_card = address
	if address != "":
		cards[address].typing = true
		attention.mark_seen(address)


func _unhandled_input(event: InputEvent) -> void:
	if _mouse_for_terminal(event):
		get_viewport().set_input_as_handled()
		return
	if event is InputEventMouseButton:
		_on_button(event)
	elif event is InputEventMouseMotion:
		_on_motion(event)
	elif event is InputEventPanGesture:
		if event.ctrl_pressed:
			_zoom_at(1.0 - event.delta.y * 0.05, event.position)
		else:
			_pan_by(event.delta * 30.0)
	elif event is InputEventMagnifyGesture:
		_zoom_at(event.factor, event.position)
	elif event is InputEventKey and event.pressed and not event.echo:
		_on_key(event)


## Gives the typing card's terminal the mouse while the pointer is over its
## screen: buttons, motion and the wheel go to it (selection, copy, scrollback,
## and reports to programs that ask for them), and the canvas does not pan,
## drag or fly. Ctrl+wheel and pinch still zoom the canvas. A press that began
## on the screen keeps the mouse until every button is up, wherever the pointer
## goes, so a selection can be dragged past the card's edge. Returns whether
## the terminal took the event.
func _mouse_for_terminal(event: InputEvent) -> bool:
	var card: Node2D = cards.get(typing_card)
	if card == null or not card.is_live():
		_grabbed = false
		return false
	if not (event is InputEventMouseButton or event is InputEventMouseMotion or event is InputEventPanGesture):
		return false
	var at := screen_to_world(event.position)
	var over: bool = card.over_screen(at)
	if event is InputEventMouseButton:
		var wheel: bool = event.button_index in [MOUSE_BUTTON_WHEEL_UP, MOUSE_BUTTON_WHEEL_DOWN, MOUSE_BUTTON_WHEEL_LEFT, MOUSE_BUTTON_WHEEL_RIGHT]
		if wheel and event.ctrl_pressed:
			return false
		if event.pressed and not wheel and over:
			_grabbed = true
		elif not wheel and not event.pressed and _grabbed:
			_grabbed = event.button_mask != 0
		elif not (wheel and over):
			return false
	elif event is InputEventPanGesture:
		if event.ctrl_pressed or not over:
			return false
	elif not (over or _grabbed):
		return false
	card.mouse(event, at)
	# A bare pointer over the screen still lets the canvas track its hover.
	return not (event is InputEventMouseMotion and not _grabbed)


func _on_button(event: InputEventMouseButton) -> void:
	match event.button_index:
		MOUSE_BUTTON_WHEEL_UP, MOUSE_BUTTON_WHEEL_DOWN, MOUSE_BUTTON_WHEEL_LEFT, MOUSE_BUTTON_WHEEL_RIGHT:
			if event.pressed:
				_on_wheel(event)
		MOUSE_BUTTON_MIDDLE:
			_panning = event.pressed
		MOUSE_BUTTON_LEFT:
			if not event.pressed:
				if _dragging != "":
					_save_view()
				if _resizing != "":
					_finish_resize()
				_dragging = ""
				_panning = false
				return
			var at := screen_to_world(event.position)
			var hit := _card_at(at)
			if hit != "":
				var local: Vector2 = at - cards[hit].position
				if cards[hit].close_rect().has_point(local):
					# A double-click is two clicks; it must not arm and confirm at once.
					if not event.double_click:
						close_card(hit)
					return
				if cards[hit].grip_rect(GRIP_PX / zoom).has_point(local):
					_resizing = hit
					world.move_child(cards[hit], -1)
					return
			if event.double_click:
				fit(Rect2(cards[hit].position, cards[hit].size()) if hit != "" else _all_bounds())
				return
			if hit != "" and at.y - cards[hit].position.y <= Layout.TITLE_H:
				_dragging = hit
				_drag_offset = at - cards[hit].position
				world.move_child(cards[hit], -1)
				if hit != typing_card:
					type_into("")
			elif hit != "":
				type_into(hit if cards[hit].is_live() else "")
			else:
				type_into("")
				_panning = true


func _on_motion(event: InputEventMouseMotion) -> void:
	if _resizing != "":
		var card: Node2D = cards[_resizing]
		card.preview = Layout.grid_for(screen_to_world(event.position) - card.position - Vector2(0, Layout.TITLE_H), font_size, _grid_cap())
	elif _dragging != "":
		var card: Node2D = cards[_dragging]
		card.position = screen_to_world(event.position) - _drag_offset
		moved[_dragging] = card.position
	elif _panning:
		_pan_by(-event.relative)
	var hit := _card_at(screen_to_world(event.position))
	for address in cards:
		cards[address].set_hover(address == hit)


func _on_key(event: InputEventKey) -> void:
	if _font_key(event):
		return
	match event.keycode:
		KEY_F, KEY_HOME, KEY_ESCAPE:
			fit(_all_bounds())
		KEY_C:
			crt = not crt
			for address in cards:
				cards[address].crt = crt
		KEY_J:
			attention.jump()
		KEY_S:
			if event.shift_pressed:
				attention.unsettle_all()
			else:
				attention.toggle_settle(_card_at(screen_to_world(get_viewport().get_mouse_position())))
		KEY_R:
			moved = {}
			_save_view()
			_relayout(feed.terminals)
		KEY_EQUAL, KEY_PLUS, KEY_KP_ADD:
			_zoom_at(1.25, get_viewport_rect().size * 0.5)
		KEY_MINUS, KEY_KP_SUBTRACT:
			_zoom_at(0.8, get_viewport_rect().size * 0.5)
		KEY_1:
			_zoom_at(1.0 / goal_zoom, get_viewport_rect().size * 0.5)


## Ctrl+wheel zooms about the pointer; the wheel alone pans, sideways with
## Shift or on a tilt wheel. `factor` is how far a smooth-scrolling device
## moved this step; a notched wheel reports 0 or 1.
func _on_wheel(event: InputEventMouseButton) -> void:
	var notches := event.factor if event.factor > 0.0 else 1.0
	var up := event.button_index == MOUSE_BUTTON_WHEEL_UP
	var down := event.button_index == MOUSE_BUTTON_WHEEL_DOWN
	if event.ctrl_pressed:
		if up or down:
			_zoom_at(pow(ZOOM_STEP, notches if up else -notches), event.position)
		return
	var step := Vector2.ZERO
	match event.button_index:
		MOUSE_BUTTON_WHEEL_UP: step = Vector2(0, -1)
		MOUSE_BUTTON_WHEEL_DOWN: step = Vector2(0, 1)
		MOUSE_BUTTON_WHEEL_LEFT: step = Vector2(-1, 0)
		MOUSE_BUTTON_WHEEL_RIGHT: step = Vector2(1, 0)
	if event.shift_pressed:
		step = Vector2(step.y, step.x)
	_scroll_by(step * PAN_STEP * notches)


## Moves the camera's goal, and the camera eases there as it does for a zoom,
## so a run of notches reads as one glide instead of a jump per notch. During
## a zoom the point held under the pointer moves instead, so the zoom keeps
## its pointer and the scroll still lands.
func _scroll_by(screen_delta: Vector2) -> void:
	if anchor != null:
		anchor[0] += screen_delta / goal_zoom
	else:
		goal_pos += screen_delta / zoom


## Moves the camera at once: a drag or a two-finger pan follows the hand.
func _pan_by(screen_delta: Vector2) -> void:
	anchor = null
	pos += screen_delta / zoom
	goal_pos = pos


## The topmost card under a world point, or "".
func _card_at(at: Vector2) -> String:
	for i in range(world.get_child_count() - 1, -1, -1):
		var node := world.get_child(i)
		if node.get_script() == CardScript and Rect2(node.position, node.frame_size()).has_point(at):
			return node.address
	return ""


# --- resizing and closing --------------------------------------------------

func _finish_resize() -> void:
	var card: Node2D = cards.get(_resizing)
	_resizing = ""
	if card == null:
		return
	var grid: Vector2i = card.preview
	card.preview = Vector2i.ZERO
	if grid == Vector2i.ZERO or grid == card.grid():
		return
	held[Terminals.key_of(card.record)] = grid
	card.held = grid
	_save_view()
	_relayout(feed.terminals)


## Another client sized the terminal after the card did; the card follows
## it. This runs inside `_on_terminals`, whose relayout places the card.
func _on_released(address: String) -> void:
	held.erase(Terminals.key_of(cards[address].record))
	_save_view()


## Closes a terminal: `hc kill`, then `hc rm`, without waiting; the card goes
## when hc reports the terminal gone. When that would end an agent or a
## running command, the first click only arms the × for ARM_MS.
func close_card(address: String) -> void:
	var card: Node2D = cards[address]
	if card.closing:
		return
	if Terminals.needs_confirm(card.record) and not card.is_armed():
		card.armed_until = Time.get_ticks_msec() + ARM_MS
		card.queue_redraw()
		get_tree().create_timer(ARM_MS / 1000.0 + 0.05).timeout.connect(card.queue_redraw)
		return
	card.closing = true
	card.queue_redraw()
	if address == typing_card:
		type_into("")
	held.erase(Terminals.key_of(card.record))
	moved.erase(address)
	_save_view()
	OS.create_process("sh", PackedStringArray(["-c", "hc kill \"$1\"; hc rm \"$1\"", "sh", address]))


# --- the canvas's own view state -------------------------------------------

## user://layout.json: { moved: {address: [x, y]}, held: {key: [cols, rows]} },
## where a key is Terminals.key_of: holds on terminals that are gone never
## match a new one, and are dropped at the next save.
func _load_view() -> void:
	moved = {}
	held = {}
	if not FileAccess.file_exists(VIEW_FILE):
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(VIEW_FILE))
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	attention.settled = parsed.get("settled", {})
	for address in parsed.get("moved", {}):
		var p = parsed["moved"][address]
		if typeof(p) == TYPE_ARRAY and p.size() == 2:
			moved[address] = Vector2(p[0], p[1])
	for key in parsed.get("held", {}):
		var g = parsed["held"][key]
		if typeof(g) == TYPE_ARRAY and g.size() == 2:
			held[key] = Vector2i(int(g[0]), int(g[1]))


## user://settings.json: { font_size }. Kept apart from layout.json, which
## holds the operator's arrangement and resets with R.
func _load_settings() -> void:
	if not FileAccess.file_exists(SETTINGS_FILE):
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(SETTINGS_FILE))
	if typeof(parsed) == TYPE_DICTIONARY and typeof(parsed.get("font_size")) in [TYPE_INT, TYPE_FLOAT]:
		font_size = clampi(int(parsed["font_size"]), Lod.FONT_MIN, Lod.FONT_MAX)


func _save_settings() -> void:
	var file := FileAccess.open(SETTINGS_FILE, FileAccess.WRITE)
	file.store_string(JSON.stringify({ "font_size": font_size }))


func _save_view() -> void:
	var out := { "moved": {}, "held": {}, "settled": attention.settled }
	for address in moved:
		out["moved"][address] = [moved[address].x, moved[address].y]
	var current := {}
	for address in cards:
		current[Terminals.key_of(cards[address].record)] = true
	for key in held:
		if cards.is_empty() or current.has(key):
			out["held"][key] = [held[key].x, held[key].y]
	var file := FileAccess.open(VIEW_FILE, FileAccess.WRITE)
	file.store_string(JSON.stringify(out))


# --- heads-up display ------------------------------------------------------

func line_tokens() -> int:
	var box = FactoryWorld.box_of(factory, project)
	return 0 if box == null else box["tokens"].size()


func _update_hud() -> void:
	var live := 0
	for address in cards:
		if cards[address].is_live():
			live += 1
	var line := "%d terminals in %d projects   %d live   %d%%   font %d   %s" % [
		cards.size(), lot_rects.size(), live, roundi(zoom * 100.0), font_size, "CRT" if crt else ""]
	if typing_card != "":
		line += "   typing into %s" % Terminals.title_of(cards[typing_card].record)
	if not factory.is_empty():
		line = "%s: %d tasks · %d of %d slots running · %d agent cards\n" % [
			project, line_tokens(), int(factory["running"]), int(factory["slots"]), belt_line.get("cards", {}).size()] + line
	if attention.summary() != "":
		line = attention.summary() + "\n" + line
	if plugins.note != "":
		line = plugins.note + "\n" + line
	if factory_note != "":
		line = factory_note + "\n" + line
	if feed_note != "":
		line = feed_note + "\n" + line
	elif cards.is_empty():
		line = "waiting for hc…\n" + line
	if Time.get_ticks_msec() < _font_note_until:
		line = "font size %d  ·  ctrl+= larger  ·  ctrl+- smaller  ·  ctrl+0 back to %d\n" % [font_size, Layout.FONT_SIZE] + line
	hud.text = line + "\nwheel pan · ctrl+wheel zoom · drag floor pan · drag title move · drag corner resize · × close · click screen type · double-click fly · F fit · C crt · J next needing you · S settle card · R reset layout · ctrl+= / ctrl+- / ctrl+0 font size"
