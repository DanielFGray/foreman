## The infinite canvas: every live hc terminal as a card, grouped into one lot
## per project, on a floor the camera pans and zooms across.
##
## The wheel pans (Shift+wheel sideways); Ctrl+wheel or a pinch zooms about
## the pointer; dragging empty floor (or with the middle button anywhere) pans; dragging a title bar moves a card, and the
## spot is kept in user://layout.json. Double-click a card to fly to it, empty
## floor (or F) to see everything. C toggles the CRT look. Click a live card's
## screen to type into it; Shift+Esc, or a click anywhere else, stops typing.
## Esc itself goes to the terminal, where programs use it.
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
const CardScript := preload("res://src/card.gd")
const FactoryWorld := preload("res://src/factory_world.gd")
const MOVED_FILE := "user://layout.json"

const MIN_ZOOM := 0.02
const MAX_ZOOM := 4.0
const EASE := 14.0
const ZOOM_STEP := 1.15       # Ctrl+wheel, per notch
const PAN_STEP := 90.0        # wheel, screen pixels per notch
const NAME_PX := 15.0         # floating lot names, in screen pixels

@onready var camera: Camera2D = $Camera
@onready var floor_rect: ColorRect = $Floor/Rect
@onready var world: Node2D = $World
@onready var lots: Node2D = $World/Lots
@onready var names: Node2D = $Names
@onready var hud: Label = $Hud/Label
@onready var feed: Node = $Feed
@onready var ui: Node = $Ui
@onready var belt: Node2D = $World/Belt

var cards := {}            # address -> card node
var places := {}           # address -> Rect2, from Layout.arrange
var lot_rects := []        # [{ name, rect }]
var moved := {}            # address -> Vector2, cards the operator dragged
var crt := false
var feed_note := ""
var typing_card := ""      # address of the card keys go to, or ""

var factory := {}          # the latest Factory value
var project := ""          # whose line the belt draws
var drawing := {}          # that project's latest DrawingView
var belt_line := {}        # what the belt shows, from FactoryWorld
var factory_note := ""
var _wanted := ""          # --project=<name>
var _pipeline_stream := ""

var zoom := 0.2
var pos := Vector2.ZERO
var goal_zoom := 0.2
var goal_pos := Vector2.ZERO
var anchor = null          # [world point, screen point] held still while zooming

var _panning := false
var _dragging := ""        # address of the card being moved
var _drag_offset := Vector2.ZERO
var _fitted := false
var _lod_wait := 0.0


func _ready() -> void:
	moved = _load_moved()
	lots.draw.connect(_draw_lots)
	names.draw.connect(_draw_names)
	feed.changed.connect(_on_terminals)
	feed.down.connect(func(reason): feed_note = reason)
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--project="):
			_wanted = arg.trim_prefix("--project=")
	ui.state.connect(func(text): factory_note = "" if text == "live" else "foreman: " + text)
	ui.stream("Factory", null, _on_factory, func(why): factory_note = "Factory: " + why)


func _process(delta: float) -> void:
	_ease_camera(delta)
	_lod_wait -= delta
	if _lod_wait <= 0.0:
		_lod_wait = 0.1
		_update_lod()
	_update_hud()


# --- terminals -------------------------------------------------------------

func _on_terminals(terminals: Dictionary) -> void:
	feed_note = ""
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
			world.add_child(card)
			cards[address] = card
			fresh[address] = true
		cards[address].set_record(terminals[address])
	_relayout(terminals, fresh)
	if not _fitted and not cards.is_empty():
		_fitted = true
		fit(_all_bounds(), true)


# --- the factory -----------------------------------------------------------

func _on_factory(value: Dictionary) -> void:
	factory = value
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
	var sizes := {}
	for address in terminals:
		sizes[address] = Layout.card_size(Terminals.grid_of(terminals[address]))
	var placed := FactoryWorld.card_places(box, drawing, sizes)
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
	var screen := get_viewport_rect().size
	belt_line = _line_of(terminals)
	var placed := Layout.arrange(terminals, moved, screen.x / screen.y, belt_line)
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


## Close up, each lot's name sits in its header above the cards.
func _draw_lots() -> void:
	var font := Fonts.ui()
	for lot in lot_rects:
		var r: Rect2 = lot["rect"].grow(60)
		lots.draw_rect(r, Color(1, 1, 1, 0.025))
		lots.draw_rect(r, Color(1, 1, 1, 0.07), false, 4.0)
		if not _names_float():
			lots.draw_string(font, r.position + Vector2(60, 150), lot["name"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x - 120, 110, Color("#aab2c5"))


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
		names.draw_rect(Rect2(at - Vector2(px * 0.4, px * 1.05), Vector2(width + px * 0.8, px * 1.5)), Color(0.05, 0.055, 0.07, 0.8))
		names.draw_string(font, at, lot["name"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x, int(px), Color("#d7dae0"))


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


# --- level of detail -------------------------------------------------------

func _update_lod() -> void:
	var rects := {}
	var live := {}
	for address in cards:
		var card: Node2D = cards[address]
		rects[address] = Rect2(card.position, card.size())
		if card.is_live():
			live[address] = true
	var want := Lod.live_set(rects, view_rect(), zoom, live, Layout.CELL.y)
	# The card being typed into stays live wherever the camera goes.
	if typing_card != "" and not typing_card in want:
		want.append(typing_card)
	var settled := anchor == null and is_equal_approx(zoom, goal_zoom)
	for address in cards:
		var card: Node2D = cards[address]
		if address in want:
			# A new render scale reallocates the texture, so wait for the zoom
			# to settle before changing it on a card that is already live.
			if not card.is_live() or settled:
				card.go_live(Lod.render_scale(zoom, Layout.term_size(Terminals.grid_of(card.record))))
		else:
			card.go_dark()


# --- input -----------------------------------------------------------------

## Keys go to the typing card before anything else sees them, so the canvas's
## own shortcuts (F, C, R...) are letters in the terminal while typing.
func _input(event: InputEvent) -> void:
	if typing_card == "" or not event is InputEventKey:
		return
	get_viewport().set_input_as_handled()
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


func _unhandled_input(event: InputEvent) -> void:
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
					_save_moved()
				_dragging = ""
				_panning = false
				return
			var at := screen_to_world(event.position)
			var hit := _card_at(at)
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
	if _dragging != "":
		var card: Node2D = cards[_dragging]
		card.position = screen_to_world(event.position) - _drag_offset
		moved[_dragging] = card.position
	elif _panning:
		_pan_by(-event.relative)
	var hit := _card_at(screen_to_world(event.position))
	for address in cards:
		cards[address].set_hover(address == hit)


func _on_key(event: InputEventKey) -> void:
	match event.keycode:
		KEY_F, KEY_HOME, KEY_ESCAPE:
			fit(_all_bounds())
		KEY_C:
			crt = not crt
			for address in cards:
				cards[address].crt = crt
		KEY_R:
			moved = {}
			_save_moved()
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
		if node.get_script() == CardScript and Rect2(node.position, node.size()).has_point(at):
			return node.address
	return ""


# --- moved cards -----------------------------------------------------------

func _load_moved() -> Dictionary:
	var out := {}
	if not FileAccess.file_exists(MOVED_FILE):
		return out
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(MOVED_FILE))
	if typeof(parsed) == TYPE_DICTIONARY:
		for address in parsed:
			var p = parsed[address]
			if typeof(p) == TYPE_ARRAY and p.size() == 2:
				out[address] = Vector2(p[0], p[1])
	return out


func _save_moved() -> void:
	var out := {}
	for address in moved:
		out[address] = [moved[address].x, moved[address].y]
	var file := FileAccess.open(MOVED_FILE, FileAccess.WRITE)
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
	var line := "%d terminals in %d projects   %d live   %d%%   %s" % [
		cards.size(), lot_rects.size(), live, roundi(zoom * 100.0), "CRT" if crt else ""]
	if typing_card != "":
		line += "   typing into %s" % Terminals.title_of(cards[typing_card].record)
	if not factory.is_empty():
		line = "%s: %d tasks · %d of %d slots running · %d agent cards\n" % [
			project, line_tokens(), int(factory["running"]), int(factory["slots"]), belt_line.get("cards", {}).size()] + line
	if factory_note != "":
		line = factory_note + "\n" + line
	if feed_note != "":
		line = feed_note + "\n" + line
	elif cards.is_empty():
		line = "waiting for hc…\n" + line
	hud.text = line + "\nwheel pan · ctrl+wheel zoom · drag floor pan · drag title move · click screen type · double-click fly · F fit · C crt · R reset layout"
