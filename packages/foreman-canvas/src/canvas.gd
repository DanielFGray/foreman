## The infinite canvas: every live hc terminal as a card, grouped into one box
## per project, on a floor the camera pans and zooms across.
##
## The wheel pans (Shift+wheel sideways); Ctrl+wheel or a pinch zooms about
## the pointer, and over a typing card's screen the mouse (wheel included, but
## not Ctrl+wheel) goes to its terminal; dragging empty floor (or with the middle button)
## pans; dragging a title bar moves a card, dragging a project's header moves
## the project with its cards, and dragging a card's corner resizes the
## terminal. A project's box always wraps its cards. Where the operator put
## projects and cards is foreman's (the FloorLayout stream, the CanvasPlace
## call); a resized grid is kept in user://layout.json. Tidy (the button in a
## project's header, T for every project) forgets those places, and the cards
## flow into rows again. The × in a title bar
## closes the terminal, after a second click when that would end an agent or
## a running command. Double-click a card to fly to it, empty
## floor (or F) to see everything. C toggles the CRT look. Click a live card's
## screen to type into it; Shift+Esc, or a click anywhere else, stops typing.
## The arrow keys select the nearest card that way (its own project's first)
## and fly to it; Enter types into the selected card, and Ctrl+Shift+arrow
## stops typing and selects that way.
## Every key is an action of the keymap (`keymap.gd`, rebound in keys.json).
## Esc itself goes to the terminal, where programs use it. Ctrl+= and Ctrl+-
## step the font size, Ctrl+0 resets it, typing or not: the font's cells are
## the terminals' cells against the floor, so every card grows or shrinks, and
## the camera stays. New and resized terminals are capped at what fits the
## window at that size. Once the camera has been still for SNAP_AFTER it eases
## to the nearest zoom at which some font's cells are exactly the world cells
## on screen (`Bands.snap_zoom`), where each card draws its text 1:1 and its
## frame wraps it.
##
## The busiest project's box (or the one `--project=<name>` names) shows its
## pipeline as a production line, from foreman's UI contract (`ui_client.gd`):
## the Factory stream says where each task stands, the Pipeline stream where
## each block is, and the card of each task's agent stands under its block,
## joined by the token's `terminal`. The canvas keeps only the latest value of
## each stream.
extends Node2D

const Terminals := preload("res://src/terminals.gd")
const Cell := preload("res://src/cell.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const Family := preload("res://src/family.gd")
const ScreenLink := preload("res://src/screen_link.gd")
const Keymap := preload("res://src/keymap.gd")
const Bands := preload("res://src/bands.gd")
const Fonts := preload("res://src/fonts.gd")
const Colours := preload("res://src/theme.gd")
const CardScript := preload("res://src/card.gd")
const FactoryWorld := preload("res://src/factory_world.gd")
const VIEW_FILE := "user://layout.json"
const SETTINGS_FILE := "user://settings.json"
const GRIP_PX := 18.0         # the corner grip's least size on screen
const DIRECTIONS := { "left": Vector2.LEFT, "right": Vector2.RIGHT, "up": Vector2.UP, "down": Vector2.DOWN }
const ARM_MS := 3000          # how long a first click on × waits for the second

const MIN_ZOOM := 0.02
const MAX_ZOOM := 4.0
const EASE := 14.0
const ZOOM_STEP := 1.15       # Ctrl+wheel, per notch
const PAN_STEP := 90.0        # wheel, screen pixels per notch
const NAME_PX := 15.0         # floating project names, in screen pixels
const SNAP_AFTER := 0.15      # how long the camera is still before it snaps to a font's zoom
const FONT_NOTE_S := 3.0      # how long the HUD announces a font size change
const DOT_SLACK_PX := 5.0     # how far past its edge, on screen, a pipeline dot is still hit
const TIP_OFFSET := Vector2(16, 18)   # where a dot's tooltip stands from the pointer, in screen pixels

@onready var camera: Camera2D = $Camera
@onready var floor_rect: ColorRect = $Floor/Rect
@onready var world: Node2D = $World
@onready var project_layer: Node2D = $World/Projects
@onready var names: Node2D = $Names
@onready var hud: Label = $Hud/Label
@onready var feed: Node = $Feed
@onready var ui: Node = $Ui
@onready var belt: Node2D = $World/Belt
@onready var plugins: Node = $Plugins
@onready var attention: Node2D = $World/Attention

var cards := {}            # address -> card node
var places := {}           # address -> Rect2, from FloorPlan.arrange
var project_boxes := []    # [{ name, rect, origin }]
var project_of := {}       # address -> the project whose box holds the card
var spots := FloorPlan.no_spots()   # the operator's places, from foreman's FloorLayout
var _spots_seen := false   # the FloorLayout stream has answered
var held := {}             # Terminals.key_of -> Vector2i, grids the operator resized terminals to
var crt := false
## The world font size: a terminal's cells are that font's cells against the
## floor (FloorPlan). Ctrl+= / Ctrl+- / Ctrl+0 change it.
var font_size := Cell.FONT_SIZE
var feed_note := ""
## Reads a terminal's screen for a peek: (address) -> text. Replaceable.
var peek_reader := Callable(self, "_hc_read")
var _peeks: Array[int] = []      # WorkerThreadPool tasks reading a screen for a peek
var _grabbed := false      # a mouse press began on the typing card's screen and is still held
var typing_card := ""      # address of the card keys go to, or ""
## The compiled keymap (`Keymap.build`): the action table with the operator's
## keys.json and the plugins' key bindings applied.
var keymap := {}
## Where the operator's keymap file is; a test points it at a scratch folder.
var keys_file := OS.get_config_dir().path_join("foreman/keys.json")
## What the HUD reports about the keymap: the entries of keys.json that were not used.
var keys_errors: Array = []
var prefix_pending := false      # the prefix was pressed and waits for its key
var _prefix_since := 0           # msec ticks of that press
var _key_overrides := {}         # keys.json's bindings, by action
var _key_file_errors: Array = []
var _swallow := {}               # keycodes whose press the keymap took: the release is not the terminal's
## What is selected, shared with the plugins (`plugins.set_selection`): {} for
## nothing, else the contract's `Selectable`, a Dictionary whose `_tag` is Card
## (`address`), Task (`id`, `project`) or Project (`name`). One selection: a
## card the arrow keys chose, a dot the operator clicked, or what a plugin set.
var selection := {}
## The selected card's address, "" when the selection is not a card.
var selected: String:
	get:
		return selection["address"] if selection.get("_tag") == "Card" else ""
var task_groups := []      # [{ task, project, anchor }] from FloorPlan.task_groups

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
var _moving := ""          # name of the project being moved by its header, or by a belt card
var _move_project := ""    # the project whose box a card or header drag changes
var _move_started := false # the pointer has moved since the press
var _resizing := ""        # address of the card whose corner is dragged
var _drag_offset := Vector2.ZERO
var _fitted := false
var _lod_wait := 0.0
var _headers := {}          # the header bands the world's views needed last time
var _still := 0.0          # how long the camera has stood still, in seconds
var _badges := {}  # address -> a plugin's figure for that card
var _font_note_until := 0  # msec ticks until which the HUD announces the font size
var _tip: Label            # the hovered pipeline dot's tooltip


func _ready() -> void:
	_apply_theme()
	_load_view()
	_load_settings()
	project_layer.draw.connect(_draw_projects)
	names.draw.connect(_draw_names)
	feed.changed.connect(_on_terminals)
	feed.down.connect(func(reason): feed_note = reason)
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--project="):
			_wanted = arg.trim_prefix("--project=")
	ui.state.connect(func(text): factory_note = "" if text == "live" else "foreman: " + text)
	ui.stream("Factory", null, _on_factory, func(why): factory_note = "Factory: " + why)
	ui.stream("FloorLayout", null, _on_layout, func(why): factory_note = "FloorLayout: " + why)
	plugins.pan_to.connect(pan_to_project)
	plugins.focus_terminal.connect(focus_terminal)
	plugins.attach.connect(attach_terminal)
	plugins.pan_to_point.connect(pan_to_point)
	plugins.badges_changed.connect(_on_badges)
	plugins.select.connect(apply_selection)
	plugins.run_action.connect(run_command)
	# A world slot's view stands in the world, under the camera, so it moves
	# with the place it belongs to.
	plugins.world = $World/PluginWorld
	_make_tip()
	plugins.connect_to($PluginClient)
	plugins.route_input = route_plugin_key
	plugins.keys_changed.connect(_rebuild_keymap)
	load_keys()
	attention.setup(self)
	attention.settled_changed.connect(_on_settled_changed)


func _process(delta: float) -> void:
	_ease_camera(delta)
	_snap_camera(delta)
	plugins.set_camera(view_rect(), zoom)
	if prefix_pending and Keymap.expired(_prefix_since, Time.get_ticks_msec()):
		prefix_pending = false
	if _still >= SNAP_AFTER:
		plugins.set_focus(_project_under(pos))
	_lod_wait -= delta
	if _lod_wait <= 0.0:
		_lod_wait = 0.1
		_update_lod()
	_check_headers()
	_update_hud()
	# A plugin's panel under the pointer takes the motion, so the tooltip would stay.
	if _tip.visible and get_viewport().gui_get_hovered_control() != null:
		_tip.visible = false


## The header bands the world's views need, and whether they changed: a view
## that grows, or a camera that pulls back, makes the band taller, and the
## project's cards move down to make room.
func _check_headers() -> void:
	var headers: Dictionary = plugins.world_headers()
	if headers.hash() == _headers.hash():
		return
	_headers = headers
	_relayout(feed.terminals)


# --- terminals -------------------------------------------------------------

func _on_terminals(all: Dictionary) -> void:
	feed_note = ""
	var terminals: Dictionary = attention.observe(all)
	for address in cards.keys():
		if not terminals.has(address):
			if address == typing_card:
				typing_card = ""
			if address == selected:
				select("")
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
			card.badge = _badges.get(address, {})
			card.held = held.get(Terminals.key_of(terminals[address]), Vector2i.ZERO)
		else:
			cards[address].set_record(terminals[address])
	_forget_stale(terminals)
	_relayout(terminals, fresh)
	plugins.set_terminals(all)
	if _awaited != "" and cards.has(_awaited):
		fly_to_card(_awaited)
		_awaited = ""
		_fitted = true
	elif not _fitted and not cards.is_empty():
		_fitted = true
		fit(_all_bounds(), true)


## The figures plugins put on cards changed.
func _on_badges(badges: Dictionary) -> void:
	_badges = badges
	for address in cards:
		cards[address].badge = badges.get(address, {})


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
	var placed := FactoryWorld.card_places(box, drawing, Cell.sizes_of(terminals, font_size, held))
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
## stood somewhere slides, so a terminal joining a project visibly makes room.
func _relayout(terminals: Dictionary, fresh := {}) -> void:
	terminals = attention.without_settled(terminals)
	var screen := get_viewport_rect().size
	belt_line = _line_of(terminals)
	var headers: Dictionary = plugins.world_headers()
	var placed := Family.arrange(terminals, Cell.sizes_of(terminals, font_size, held), spots, screen.x / screen.y, belt_line, headers)
	places = placed["cards"]
	project_boxes = placed["projects"]
	project_of = placed["project_of"]
	task_groups = FloorPlan.task_groups(terminals, placed, spots, belt_line)
	var root_of: Dictionary = placed["root_of"]
	belt.visible = not belt_line.is_empty()
	if not belt_line.is_empty():
		for box in project_boxes:
			if box["name"] == project:
				belt.position = box["origin"] + Vector2(0, _header_of(box["name"]))
		belt.show_reading(drawing, belt_line["tokens"], belt_line["leaders"])
	for address in places:
		var card: Node2D = cards[address]
		var to: Vector2 = places[address].position
		# What the hand moves follows it at once, not 0.35 s behind.
		if fresh.has(address) or address == _dragging or root_of.get(address) == _dragging or (_moving != "" and project_of[address] == _moving):
			card.position = to
		elif card.position != to:
			create_tween().tween_property(card, "position", to, 0.35).set_trans(Tween.TRANS_CUBIC).set_ease(Tween.EASE_OUT)
	project_layer.queue_redraw()
	names.queue_redraw()
	attention.mark_projects(project_boxes, feed.terminals)
	plugins.set_floor(project_boxes, places, project_of, terminals)


## Gives the floor shader and the HUD their colours from the theme.
func _apply_theme() -> void:
	var mat := floor_rect.material as ShaderMaterial
	mat.set_shader_parameter("floor_colour", Colours.role("floor"))
	mat.set_shader_parameter("dot_colour", Colours.role("grid_dot"))
	(hud.get_theme_stylebox("normal") as StyleBoxFlat).bg_color = Colours.role("panel")
	hud.add_theme_color_override("font_color", Colours.role("label"))


## Each project's box, with its name in the header above the cards, and a Tidy
## button when the operator has placed something in it.
##
## A project with a world view has no name of its own drawn: the view stands
## in the header band and carries the name.
func _draw_projects() -> void:
	var font := Fonts.ui()
	var named: Array = plugins.world_projects()
	for box in project_boxes:
		var r: Rect2 = box["rect"].grow(FloorPlan.PROJECT_MARGIN)
		project_layer.draw_rect(r, Colours.role("project_fill"))
		project_layer.draw_rect(r, Colours.role("project_edge"), false, 4.0)
		# A project with a world view has no name of its own drawn: the view
		# stands in the header band and carries the name.
		if not _names_float() and not named.has(box["name"]):
			project_layer.draw_string(font, r.position + Vector2(60, 150), box["name"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x - 120 - FloorPlan.TIDY_SIZE.x, 110, Colours.role("label"))
		if _is_placed(box["name"]):
			var button := FloorPlan.tidy_rect(box["rect"])
			project_layer.draw_rect(button, Colours.role("plate"))
			project_layer.draw_rect(button, Colours.role("project_edge"), false, 4.0)
			project_layer.draw_string(font, button.position + Vector2(40, 90), "Tidy", HORIZONTAL_ALIGNMENT_LEFT, button.size.x - 80, 80, Colours.role("text"))
	_draw_groups()


## Each task group's id, once, over the first row of its cards.
func _draw_groups() -> void:
	var font := Fonts.ui()
	for group in task_groups:
		var anchor: Rect2 = group["anchor"]
		var top := anchor.position.y - 10.0
		project_layer.draw_line(Vector2(anchor.position.x, top), Vector2(anchor.end.x, top), Colours.role("label"), 4.0)
		project_layer.draw_string(font, Vector2(anchor.position.x, top - 10.0), group["task"], HORIZONTAL_ALIGNMENT_LEFT, anchor.size.x, 34, Colours.role("label"))


## Far out, the header text would be a few pixels tall, so each name floats
## over the middle of its box at a fixed screen size, like a map label.
##
## A project whose world view is too far to read is named here too: the view
## arrives as the camera comes near, and until then the name is the label.
func _draw_names() -> void:
	if not _names_float():
		return
	var font := Fonts.ui()
	var px := NAME_PX / zoom
	for box in project_boxes:
		var r: Rect2 = box["rect"]
		var width := font.get_string_size(box["name"], HORIZONTAL_ALIGNMENT_LEFT, -1, int(px)).x
		width = minf(width, r.size.x)
		var at := Vector2(r.get_center().x - width * 0.5, r.position.y + px * 1.1)
		names.draw_rect(Rect2(at - Vector2(px * 0.4, px * 1.05), Vector2(width + px * 0.8, px * 1.5)), Colours.role("plate"))
		names.draw_string(font, at, box["name"], HORIZONTAL_ALIGNMENT_LEFT, r.size.x, int(px), Colours.role("text"))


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


## Flies the camera to a project's box. False when the canvas has no such project.
func pan_to_project(name: String) -> bool:
	for box in project_boxes:
		if box["name"] == name:
			fit(box["rect"].grow(FloorPlan.PROJECT_MARGIN))
			return true
	return false


## The project whose box holds `point`, "" when it is on none.
func _project_under(point: Vector2) -> String:
	for box in project_boxes:
		if box["rect"].has_point(point):
			return box["name"]
	return ""


## Flies the camera to a terminal's card. False when the floor has no such card.
func fly_to_card(address: String) -> bool:
	if not places.has(address):
		return false
	fit(places[address])
	return true


## Makes `address` the selected card ("" for none): it gets a frame.
func select(address: String) -> void:
	set_selection({ "_tag": "Card", "address": address } if address != "" else {})


## Makes `next` the one selection ({} for none) and tells the plugin host.
func set_selection(next: Dictionary) -> void:
	if next == selection:
		return
	if cards.has(selected):
		cards[selected].selected = false
	selection = next
	if cards.has(selected):
		cards[selected].selected = true
	plugins.set_selection(selection)


## A plugin's Select: makes `wanted` the selection ({} clears it). A card the
## floor lacks, or a project it lacks, cannot be selected: the selection stays
## as it is, and this answers false.
func apply_selection(wanted: Dictionary) -> bool:
	match wanted.get("_tag", ""):
		"":
			pass
		"Card":
			if not cards.has(wanted["address"]):
				return false
		"Project":
			if _box_of(wanted["name"]).is_empty():
				return false
	set_selection(wanted)
	return true


## An arrow key: selects the card nearest in direction `dir` (`FloorPlan.neighbour`)
## and flies to it. With nothing selected, selects the card nearest the middle
## of the view instead.
func select_toward(dir: Vector2) -> void:
	var next := ""
	if places.has(selected):
		next = FloorPlan.neighbour(places, project_of, selected, dir)
	else:
		next = FloorPlan.nearest(places, view_rect().get_center())
	if next != "":
		select(next)
		fly_to_card(next)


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


## A plugin's PanToPoint: moves the camera over a world point, at the same zoom.
func pan_to_point(x: float, y: float) -> void:
	goal_pos = Vector2(x, y)
	anchor = null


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
		project_layer.queue_redraw()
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
	return Bands.snap_zoom(at, font_size, _screen_scale(), MIN_ZOOM, MAX_ZOOM)


## The camera position that puts `world_point` under `screen_point` at `z`.
func _pos_holding(world_point: Vector2, screen_point: Vector2, z: float) -> Vector2:
	return world_point - (screen_point - get_viewport_rect().size * 0.5) / z


func screen_to_world(p: Vector2) -> Vector2:
	return pos + (p - get_viewport_rect().size * 0.5) / zoom


## The screen point a world point is at, the other way round.
func world_to_screen(p: Vector2) -> Vector2:
	return (p - pos) * zoom + get_viewport_rect().size * 0.5


func view_rect() -> Rect2:
	var screen := get_viewport_rect().size
	return Rect2(pos - screen * 0.5 / zoom, screen / zoom)


func _all_bounds() -> Rect2:
	var rects := []
	for box in project_boxes:
		rects.append(box["rect"])
	for address in cards:
		rects.append(Rect2(cards[address].position, cards[address].size()))
	return FloorPlan.bounds(rects).grow(200)


# --- font size -------------------------------------------------------------

## Pixels the screen draws per canvas unit: the window's content scale. The
## camera's zoom comes on top of it.
func _screen_scale() -> float:
	return get_viewport().get_final_transform().get_scale().x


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
	return Cell.fit_grid(get_viewport_rect().size * _screen_scale(), font_size, Cell.TITLE_H)


# --- level of detail -------------------------------------------------------

func _update_lod() -> void:
	var rects := {}
	var live := {}
	for address in cards:
		var card: Node2D = cards[address]
		rects[address] = Rect2(card.position, card.size())
		if card.is_live():
			live[address] = true
	var want := Bands.live_set(rects, view_rect(), zoom, live, Cell.cell_px(font_size).y)
	# The card being typed into stays live wherever the camera goes.
	if typing_card != "" and not typing_card in want:
		want.append(typing_card)
	# Crisp 1:1 drawing waits for the snap, so a font changes once, not twice.
	var settled := anchor == null and is_equal_approx(zoom, goal_zoom) and is_equal_approx(_snapped_zoom(zoom), zoom)
	var screen_scale := _screen_scale()
	for address in cards:
		var card: Node2D = cards[address]
		if address in want:
			var pick := Bands.render_font(Cell.cell_px(font_size) * zoom * screen_scale, card.grid())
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


## How tall a project's header band is: the strip above its cards, where its
## name goes and where a world slot's view stands. A project with a view
## standing there has a taller band, so the view does not lie over the cards.
func _header_of(project: String) -> float:
	var headers: Dictionary = plugins.world_headers()
	return maxf(FloorPlan.PROJECT_HEADER, headers.get(project, 0.0))


# --- input -----------------------------------------------------------------

## Keys go to the typing card before anything else sees them, so the canvas's
## own bare shortcuts (F, C, R...) are letters in the terminal while typing.
## What the keymap takes while a card types (a prefixed key, or a `typing`
## action such as Ctrl+= or Shift+Esc) never reaches the terminal.
func _input(event: InputEvent) -> void:
	if typing_card == "" or not event is InputEventKey:
		return
	get_viewport().set_input_as_handled()
	if not event.pressed and _swallow.erase(event.keycode):
		return
	if event.pressed and _route_key(event, true):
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
		select(address)
		cards[address].typing = true
		attention.mark_seen(address)


func _unhandled_input(event: InputEvent) -> void:
	if _peek_press(event):
		get_viewport().set_input_as_handled()
		return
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
	elif event is InputEventKey:
		if not event.pressed:
			_swallow.erase(event.keycode)
		elif not event.echo:
			_route_key(event, false)


## Ctrl+click on a live card's screen peeks at the terminal whose address is
## under the pointer: the canvas reads the screen's text (`hc read`, off the
## main thread) and flies to that terminal's card. Returns whether the press is
## the canvas's; a typing card's terminal still gets it, because a program may
## want a Ctrl+click too.
func _peek_press(event: InputEvent) -> bool:
	if not (event is InputEventMouseButton and event.pressed and event.ctrl_pressed and event.button_index == MOUSE_BUTTON_LEFT):
		return false
	var at := screen_to_world(event.position)
	var hit := _card_at(at)
	if hit == "" or not cards[hit].on_screen(at):
		return false
	var cell: Vector2i = cards[hit].cell_at(at)
	if cell.x < 0:
		return false
	# Every pool task must be waited for, or the pool frees it twice at exit.
	_peeks = _peeks.filter(func(id):
		if not WorkerThreadPool.is_task_completed(id):
			return true
		WorkerThreadPool.wait_for_task_completion(id)
		return false)
	_peeks.append(WorkerThreadPool.add_task(func(): _peeked.call_deferred(hit, cell, peek_reader.call(hit))))
	return not cards[hit].typing


func _exit_tree() -> void:
	for id in _peeks:
		WorkerThreadPool.wait_for_task_completion(id)
	_peeks.clear()


func _peeked(from: String, cell: Vector2i, text: String) -> void:
	peek(ScreenLink.address_at(text, cell.x, cell.y, feed.terminals, from))


## Flies to a live terminal's card; a settled one comes back first. False for
## "" or a terminal hc does not list.
func peek(address: String) -> bool:
	if not feed.terminals.has(address):
		return false
	if not attach_terminal(address):
		attention.unsettle(address)
	return true


## The text of a terminal's screen, one line per row ("" when hc will not say).
func _hc_read(address: String) -> String:
	var output := []
	if OS.execute("hc", PackedStringArray(["read", address, "--json"]), output) != 0:
		return ""
	var parsed = JSON.parse_string("".join(output))
	return String(parsed.get("text", "")) if typeof(parsed) == TYPE_DICTIONARY else ""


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
				if _resizing != "":
					_finish_resize()
				_finish_move()
				_panning = false
				return
			var at := screen_to_world(event.position)
			var hit := _card_at(at)
			if hit == "" and _click_dot(at):
				return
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
			if hit != "":
				select(hit)
			if event.double_click:
				fit(Rect2(cards[hit].position, cards[hit].size()) if hit != "" else _all_bounds())
				return
			if hit != "" and at.y - cards[hit].position.y <= Cell.TITLE_H:
				_begin_move(hit, at)
				world.move_child(cards[hit], -1)
				if hit != typing_card:
					type_into("")
			elif hit != "":
				type_into(hit if cards[hit].is_live() else "")
			else:
				type_into("")
				var name := _project_header_at(at)
				if name != "":
					_header_press(name, at)
				else:
					_panning = true


func _on_motion(event: InputEventMouseMotion) -> void:
	if _resizing != "":
		var card: Node2D = cards[_resizing]
		card.preview = Cell.grid_for(screen_to_world(event.position) - card.position - Vector2(0, Cell.TITLE_H), font_size, _grid_cap())
	elif _moving != "" or _dragging != "":
		_move_to(screen_to_world(event.position))
	elif _panning:
		_pan_by(-event.relative)
	var hit := _card_at(screen_to_world(event.position))
	for address in cards:
		cards[address].set_hover(address == hit)
	_show_tip(event.position, hit)


# --- keymap ----------------------------------------------------------------

## Reads keys.json and builds the keymap again.
func load_keys() -> void:
	var read := Keymap.read_file(keys_file)
	_key_overrides = read["overrides"]
	_key_file_errors = read["errors"]
	_rebuild_keymap()


## The keymap of the action table, keys.json and the plugins' key bindings.
func _rebuild_keymap() -> void:
	keymap = Keymap.build(_key_overrides, plugins.key_actions())
	keys_errors = _key_file_errors + keymap["errors"]
	prefix_pending = false
	plugins.set_actions(Keymap.published(keymap))


## Sends `event` through the keymap; whether the keymap took it. A card that
## types gets what it does not take, and a second prefix press.
func _route_key(event: InputEventKey, typing: bool) -> bool:
	var got := Keymap.resolve(keymap, prefix_pending and not event.echo, event, typing)
	match got["kind"]:
		"pass":
			return false
		"literal":
			prefix_pending = false
			return not typing
		"pending":
			if not event.echo:
				prefix_pending = true
				_prefix_since = Time.get_ticks_msec()
		"cancel":
			prefix_pending = false
		"action":
			prefix_pending = false
			_run_action(got["action"], _key_card(got["action"]))
	_swallow[event.keycode] = true
	return true


## A key pressed in an input of a plugin's view: fires the plugin binding it
## is, if any. The prefix and the canvas's own actions are not the input's to
## spend, so they pass.
func route_plugin_key(event: InputEventKey) -> bool:
	var got := Keymap.resolve(keymap, false, event, false)
	return got["kind"] == "action" and got["action"].begins_with(Keymap.PLUGIN) and plugins.fire_action(got["action"])


## Runs the keymap action `action`, as a command card button or a palette row
## asks, on `selection`: the selection the operator saw when they asked, which
## the canvas's own may have left since. A card action acts on the card it
## names, and on nothing when that card is gone. A name the keymap does not
## have runs nothing.
func run_command(action: String, selection: Dictionary) -> void:
	if not keymap["actions"].any(func(a): return a["name"] == action):
		return
	var card: String = selection.get("address", "") if selection.get("_tag", "") == "Card" else ""
	_run_action(action, card if cards.has(card) else "")


## The card a key for `action` acts on: pin and settle act on the card under
## the pointer, every other action on the selected card.
func _key_card(action: String) -> String:
	if action == "pin" or action == "settle":
		return _card_at(screen_to_world(get_viewport().get_mouse_position()))
	return selected


## Runs `action`. `card` is the card a card action acts on ("" for none).
func _run_action(action: String, card: String) -> void:
	if action.begins_with("select_") or action.begins_with("leave_"):
		if action.begins_with("leave_"):
			type_into("")
		select_toward(DIRECTIONS[action.get_slice("_", 1)])
		return
	match action:
		"stop_typing":
			type_into("")
		"type":
			if cards.has(card):
				type_into(card)
		"fit":
			fit(_all_bounds())
		"crt":
			crt = not crt
			for address in cards:
				cards[address].crt = crt
		"tidy":
			tidy("")
		"next_attention":
			attention.jump()
		"pin":
			attention.toggle_pin(card)
		"settle":
			attention.toggle_settle(card)
		"unsettle_all":
			attention.unsettle_all()
		"zoom_in":
			_zoom_at(1.25, get_viewport_rect().size * 0.5)
		"zoom_out":
			_zoom_at(0.8, get_viewport_rect().size * 0.5)
		"zoom_100":
			_zoom_at(1.0 / goal_zoom, get_viewport_rect().size * 0.5)
		"font_larger":
			set_font_size(Bands.step_font(font_size, 1))
		"font_smaller":
			set_font_size(Bands.step_font(font_size, -1))
		"font_reset":
			set_font_size(Cell.FONT_SIZE)
		_:
			plugins.fire_action(action)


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


## The pipeline dot under world point `at`: the task's id, '' when none.
func _dot_at(at: Vector2) -> String:
	if belt_line.is_empty() or not belt.visible:
		return ""
	return FactoryWorld.token_at(belt.drawn_tokens(), belt.to_local(at), DOT_SLACK_PX / zoom)


## A press on a pipeline dot selects its task (the plugins' task card opens on
## it) and stops typing. False when no dot is there.
func _click_dot(at: Vector2) -> bool:
	var key := _dot_at(at)
	if key == "":
		return false
	type_into("")
	set_selection({ "_tag": "Task", "id": key, "project": project })
	return true


## Hovering a dot shows its task's title, id, step and time in the step. It is
## core code because no plugin element follows the pointer over the floor.
func _show_tip(screen_at: Vector2, card_hit: String) -> void:
	var key := _dot_at(screen_to_world(screen_at)) if card_hit == "" else ""
	var token = FactoryWorld.token_of(FactoryWorld.box_of(factory, project), key) if key != "" else null
	_tip.visible = token != null
	if token != null:
		_tip.text = FactoryWorld.tooltip_text(token, Time.get_unix_time_from_system())
		_tip.position = screen_at + TIP_OFFSET


func _make_tip() -> void:
	_tip = Label.new()
	var box := StyleBoxFlat.new()
	box.bg_color = Colours.role("panel")
	box.set_content_margin_all(8)
	box.set_corner_radius_all(6)
	_tip.add_theme_stylebox_override("normal", box)
	_tip.add_theme_color_override("font_color", Colours.role("label"))
	_tip.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_tip.visible = false
	$Hud.add_child(_tip)


## The topmost card under a world point, or "".
func _card_at(at: Vector2) -> String:
	for i in range(world.get_child_count() - 1, -1, -1):
		var node := world.get_child(i)
		if node.get_script() == CardScript and Rect2(node.position, node.frame_size()).has_point(at):
			return node.address
	return ""


# --- placing projects and cards ----------------------------------------------

## A press on a card's title bar. A card on the belt stands where the belt
## puts it, so its drag moves its project instead.
func _begin_move(address: String, at: Vector2) -> void:
	_move_project = project_of[address]
	if belt_line.get("cards", {}).has(address):
		_moving = _move_project
		_drag_offset = at - _origin_of(_move_project)
	else:
		_dragging = address
		_drag_offset = at - cards[address].position


## A press on a project's header: its Tidy button, or the start of a drag.
func _header_press(name: String, at: Vector2) -> void:
	var box := _box_of(name)
	if _is_placed(name) and FloorPlan.tidy_rect(box["rect"]).has_point(at):
		tidy(name)
		return
	_moving = name
	_move_project = name
	_drag_offset = at - box["origin"]


## The pointer is at `at` during a project or card drag. The first move places
## the project where it stands, so the box does not follow the flow while a
## card is dragged out of it.
func _move_to(at: Vector2) -> void:
	var name := _move_project
	if not spots["projects"].has(name):
		spots["projects"][name] = _box_of(name)["origin"]
	if _moving != "":
		spots["projects"][name] = at - _drag_offset
	else:
		spots["terminals"][Terminals.key_of(cards[_dragging].record)] = at - _drag_offset - spots["projects"][name]
	_move_started = true
	_relayout(feed.terminals)


## The button went up: the places the drag changed go to foreman.
func _finish_move() -> void:
	if _move_started:
		var keys := []
		if _dragging != "":
			keys.append(Terminals.key_of(cards[_dragging].record))
		_settle_drag()
		var edit := FloorPlan.place_payload(spots, [_move_project], keys)
		_dragging = ""
		_moving = ""
		_move_started = false
		_edit_places(edit)
	_dragging = ""
	_moving = ""
	_move_project = ""
	_move_started = false


## The drag ended: the thing that moved lands on the grid, and what it landed on
## is pushed aside, so two things never rest in the same place. The pushed
## ones float up afterwards, so the floor keeps no empty rows under them.
##
## The project boxes are what stand apart on the floor; a terminal card's place
## is an offset inside its project, so a card the operator dragged out is
## placed by the operator alone.
func _settle_drag() -> void:
	var moved_key := _moved_key()
	if moved_key == "":
		return
	# The dragged thing lands on the grid.
	_set_origin(moved_key, FloorPlan.snap(_moved_origin()))
	if not spots["projects"].has(moved_key):
		# A card dragged out of its project: it stands where it was put.
		return
	# What it landed on is pushed aside. The rects are the ones the spots make
	# now, so each step sees the last step's result.
	var pushed := FloorPlan.push_aside(_placed_boxes(), moved_key)
	for one in pushed:
		_set_origin(one["key"], one["rect"].position)
	# Only what the push moved floats up: the floor closes the gap the push
	# left, and nothing else moves. A project the operator did not touch keeps
	# its place, and the cards in it with it.
	var moved := {}
	moved[moved_key] = true
	for one in pushed:
		moved[one["key"]] = true
	for one in FloorPlan.compacted(_placed_boxes()):
		if moved.has(one["key"]):
			_set_origin(one["key"], one["rect"].position)


## The key of the thing the operator just moved: its project, or the terminal
## card it dragged.
func _moved_key() -> String:
	if _moving != "":
		return _moving
	if _dragging != "":
		return Terminals.key_of(cards[_dragging].record)
	return ""


## Where the moved thing stands now: a project's origin, or a card's place.
func _moved_origin() -> Vector2:
	if _moving != "":
		return spots["projects"].get(_moving, Vector2.ZERO)
	if _dragging != "":
		var key := Terminals.key_of(cards[_dragging].record)
		var project: String = project_of.get(_dragging, "")
		return spots["projects"].get(project, Vector2.ZERO) + spots["terminals"].get(key, Vector2.ZERO)
	return Vector2.ZERO


## The rects of every placed thing, as the spots make them now: a project's
## box at its origin, and a terminal card the operator dragged out of its
## project at its own place. A card still inside its project is not placed of
## its own, so it is not here.
##
## The arrangement is made again from the spots, so a rect is where the thing
## stands after the last change, not where it stood before it.
func _placed_rects() -> Array:
	var out := []
	var terminals: Dictionary = attention.without_settled(feed.terminals)
	var screen := get_viewport_rect().size
	var placed := Family.arrange(terminals, Cell.sizes_of(terminals, font_size, held), spots, screen.x / screen.y, belt_line)
	for box in placed["projects"]:
		if not spots["projects"].has(box["name"]):
			continue
		var at: Vector2 = spots["projects"][box["name"]]
		# The box's rect is absolute; its place is its origin, so the box moves
		# with it.
		var offset: Vector2 = box["rect"].position - Vector2(box["origin"])
		out.append({ "key": box["name"], "rect": Rect2(at + offset, box["rect"].size) })
	for address in placed["cards"]:
		var key := Terminals.key_of(cards[address].record)
		if not spots["terminals"].has(key):
			continue
		var project: String = placed["project_of"].get(address, "")
		var origin: Vector2 = spots["projects"].get(project, Vector2.ZERO)
		out.append({ "key": key, "rect": Rect2(origin + spots["terminals"][key], cards[address].frame_size()) })
	return out


## The rects of the placed project boxes alone. A terminal card's place is an
## offset inside its project, so the boxes are what stand apart from each
## other on the floor.
func _placed_boxes() -> Array:
	var out := []
	for one in _placed_rects():
		if spots["projects"].has(one["key"]):
			out.append(one)
	return out


## Moves a project or a terminal card to `at`. A terminal's place is an offset
## from its project's origin, so the project's origin is added.
func _set_origin(key: String, at: Vector2) -> void:
	if spots["projects"].has(key):
		spots["projects"][key] = at
		return
	if not spots["terminals"].has(key):
		return
	for address in cards:
		if Terminals.key_of(cards[address].record) == key:
			var project: String = project_of.get(address, "")
			spots["terminals"][key] = at - spots["projects"].get(project, Vector2.ZERO)
			return


## Forgets the places the operator gave `name`'s box and cards, or, with no
## name, every project's: the cards flow into rows again and the projects
## pack into the window's shape.
func tidy(name := "") -> void:
	var keys := []
	for address in cards:
		if name != "" and project_of.get(address) == name:
			keys.append(Terminals.key_of(cards[address].record))
	_edit_places(FloorPlan.forget_payload(spots, name, keys))


## Applies a CanvasPlace payload here and sends it to foreman, which keeps
## the places. Offline, the places last until the next FloorLayout value.
func _edit_places(payload: Dictionary) -> void:
	if payload["projects"].is_empty() and payload["terminals"].is_empty():
		return
	FloorPlan.apply(spots, payload)
	ui.send_call("CanvasPlace", payload)
	_relayout(feed.terminals)


## foreman's FloorLayout: the places of every client's drags. A drag in
## progress keeps its own; its release is sent and comes back.
func _on_layout(value: Dictionary) -> void:
	if _move_started:
		return
	spots = FloorPlan.spots_of(value)
	_spots_seen = true
	_forget_stale(feed.terminals)
	_relayout(feed.terminals)


## A terminal's spot is keyed by its address and creation time, so one whose
## terminal has gone is never read again; foreman is told to drop it. Nothing
## is dropped before both the terminals and the places have arrived.
func _forget_stale(terminals: Dictionary) -> void:
	if not _spots_seen or terminals.is_empty():
		return
	var live := {}
	for address in terminals:
		live[Terminals.key_of(terminals[address])] = true
	var stale := { "projects": {}, "terminals": {} }
	for key in spots["terminals"]:
		if not live.has(key):
			stale["terminals"][key] = null
	_edit_places(stale)


func _box_of(name: String) -> Dictionary:
	for box in project_boxes:
		if box["name"] == name:
			return box
	return {}


func _origin_of(name: String) -> Vector2:
	return _box_of(name).get("origin", Vector2.ZERO)


## Whether the operator has placed `name` or one of its cards.
func _is_placed(name: String) -> bool:
	return spots["projects"].has(name)


## The project whose header is under a world point, or "".
func _project_header_at(at: Vector2) -> String:
	for i in range(project_boxes.size() - 1, -1, -1):
		if FloorPlan.header_rect(project_boxes[i]["rect"]).has_point(at):
			return project_boxes[i]["name"]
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
	_save_view()
	_edit_places({ "projects": {}, "terminals": { Terminals.key_of(card.record): null } })
	OS.create_process("sh", PackedStringArray(["-c", "hc kill \"$1\"; hc rm \"$1\"", "sh", address]))


# --- the canvas's own view state -------------------------------------------

## user://layout.json: { held: {key: [cols, rows]} }, where a key is
## Terminals.key_of: holds on terminals that are gone never match a new one,
## and are dropped at the next save. Where projects and cards stand is
## foreman's, not kept here.
func _load_view() -> void:
	held = {}
	if not FileAccess.file_exists(VIEW_FILE):
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(VIEW_FILE))
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	attention.settled = parsed.get("settled", {})
	for key in parsed.get("held", {}):
		var g = parsed["held"][key]
		if typeof(g) == TYPE_ARRAY and g.size() == 2:
			held[key] = Vector2i(int(g[0]), int(g[1]))


## user://settings.json: { font_size }. Kept apart from layout.json, whose
## holds go with their terminals.
func _load_settings() -> void:
	if not FileAccess.file_exists(SETTINGS_FILE):
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(SETTINGS_FILE))
	if typeof(parsed) == TYPE_DICTIONARY and typeof(parsed.get("font_size")) in [TYPE_INT, TYPE_FLOAT]:
		font_size = clampi(int(parsed["font_size"]), Bands.FONT_MIN, Bands.FONT_MAX)


func _save_settings() -> void:
	var file := FileAccess.open(SETTINGS_FILE, FileAccess.WRITE)
	file.store_string(JSON.stringify({ "font_size": font_size }))


func _save_view() -> void:
	var out := { "held": {}, "settled": attention.settled }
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


## The first key the operator has bound to `action`, as the cap shows it.
func first_key(action: String) -> String:
	for a in keymap["actions"]:
		if a["name"] == action and not a["keys"].is_empty():
			return Keymap.display(keymap, a["keys"][0])
	return "unbound"


func _update_hud() -> void:
	var live := 0
	for address in cards:
		if cards[address].is_live():
			live += 1
	var line := "%d terminals in %d projects   %d live   %d%%   font %d   %s" % [
		cards.size(), project_boxes.size(), live, roundi(zoom * 100.0), font_size, "CRT" if crt else ""]
	if typing_card != "":
		line += "   typing into %s" % Terminals.title_of(cards[typing_card].record)
	elif cards.has(selected):
		line += "   selected %s" % Terminals.title_of(cards[selected].record)
	elif selection.get("_tag") == "Task":
		line += "   selected task %s" % selection["id"]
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
	if prefix_pending:
		line = "%s …  (a key for the prefix; %s again types it)\n" % [keymap["prefix"]["chord"], keymap["prefix"]["chord"]] + line
	for error in keys_errors:
		line = "%s\n" % error + line
	if Time.get_ticks_msec() < _font_note_until:
		line = "font size %d  ·  %s larger  ·  %s smaller  ·  %s back to %d\n" % [font_size, first_key("font_larger"), first_key("font_smaller"), first_key("font_reset"), Cell.FONT_SIZE] + line
	hud.text = line
