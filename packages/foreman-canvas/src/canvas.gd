## The infinite canvas: every live hc terminal as a card, grouped into one box
## per project, on a floor the camera pans and zooms across.
##
## The floor is isometric when the camera is far away (the overview and floor
## bands) and eases to flat, top-down, from the live band on (`Bands.tilt`). It
## is one transform on the `$Ground` node, which holds the plates, the line, the
## belts and the cards, so Godot's own inverse picks through it. What stands up
## from the floor (a project's tower, a stack of tokens at a block) is drawn by
## `towers.gd` in the flat plane of the screen, nearer over farther; text is placed
## by `labels.gd`. World points ("world") are floor units; "flat" points are what
## the transform makes of them, the plane the camera moves in.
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
## Every project's box shows its pipeline as a production line, from
## foreman's UI contract (`ui_client.gd`): the Factory stream says where each
## task stands, one Pipeline stream per project where each block is, and the
## agents of each task form a deck on its dot. A line fits its region. The canvas keeps
## only the latest value of each stream.
extends Node2D

const Terminals := preload("res://src/terminals.gd")
const Cell := preload("res://src/cell.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const ScreenLink := preload("res://src/screen_link.gd")
const Keymap := preload("res://src/keymap.gd")
const Bands := preload("res://src/bands.gd")
const Fonts := preload("res://src/fonts.gd")
const Colours := preload("res://src/theme.gd")
const CardScript := preload("res://src/card.gd")
const Line := preload("res://src/line.gd")
const Attention := preload("res://src/attention.gd")
const FloorScene := preload("res://src/floor_scene.gd")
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
const PAN_SPEED := 540.0      # held keys, screen pixels per second
const SNAP_AFTER := 0.15      # how long the camera is still before it snaps to a font's zoom
const FONT_NOTE_S := 3.0      # how long the HUD announces a font size change
const DOT_SLACK_PX := 5.0     # how far past its edge, on screen, a pipeline dot is still hit
const TIP_OFFSET := Vector2(16, 18)   # where a dot's tooltip stands from the pointer, in screen pixels
const VIEW_LEAST := 0.7       # the least scale on screen a world view is shown at, so its text reads

@onready var camera: Camera2D = $Camera
@onready var floor_rect: ColorRect = $Floor/Rect
## Where cards and the floor's drawing stand: floor units, under the floor transform.
@onready var world: Node2D = $Ground
## What stands up from the floor: every tower, drawn in the flat plane.
@onready var towers: Node2D = $Flat/Towers
@onready var labels: Node2D = $LabelLayer/Labels
@onready var hud: Label = $Hud/Label  # the status: one line at the top bar's right end
@onready var notes: Label = $Hud/Notes  # what the operator should read now, under the top bar
@onready var feed: Node = $Feed
@onready var ui: Node = $Ui
@onready var plugins: Node = $Plugins
@onready var attention: Node = $Attention

var cards := {}            # address -> card node
var places := {}           # address -> Rect2, from FloorPlan.arrange
var project_boxes := []    # [{ name, rect, origin }]
var project_of := {}       # address -> the project whose box holds the card
var strips := {}           # project -> its strip's columns of root addresses (FloorPlan.arrange)
var root_of := {}          # sub-agent address -> the root whose column it stands in
var decks := []            # [{ project, cards, rect }]: the tilted floor's decks (FloorPlan.arrange_family)
var stacked := {}          # address -> Rect2, each card's place on the flat floor (FloorPlan.arrange_family)
var spots := FloorPlan.no_spots()   # the operator's places, from foreman's FloorLayout
var _spots_seen := false   # the FloorLayout stream has answered
var held := {}             # Terminals.key_of -> Vector2i, grids the operator resized terminals to
var _released := []       # addresses another client resized during this feed event
var _kept := {}            # Terminals.key_of -> Vector2, the world size a card keeps through font changes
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
## The card zoomed to fill the window, or {}: { address, size (the world
## size it had before, kept through font changes as `_kept` keeps a card's),
## follows (it held no grid of the canvas's, so it showed its terminal's
## own), camera: [zoom, pos] before }. Held in memory only, so a restart
## ends a zoom.
var _zoomed := {}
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
## The task agents on each drawn dot, bottom to top (`Line.dot_agents` in
## `FloorPlan.deck_order`), by token key; and each of those agents' key.
var dots := {}
var dot_of := {}
## The dots whose agents' cards stand open beside them, by token key. A dot
## opens when clicked, and by itself when one of its agents comes to need the
## operator; Esc (fit) or a click anywhere but its cards closes them.
var opened := {}
var _needing := {}         # address -> task, terminal identity and turn needing attention

var factory := {}          # the latest Factory value
## project -> { stream: the Pipeline request id, drawing: its latest
## DrawingView, {} until one arrives }, one per Factory box.
var pipelines := {}
## project -> what its line shows (`_belt_of`), for each project whose
## Factory box and drawing have both arrived.
var belts := {}
var factory_note := ""
var _awaited := ""         # address of a terminal a plugin attached before the floor had it

var zoom := 0.2
## How far the floor is tilted at this zoom (`Bands.tilt`), and the transform
## from floor points to flat ones at that tilt.
var tilt := 1.0
var _xf := Transform2D.IDENTITY
var _xf_inv := Transform2D.IDENTITY
var pos := Vector2.ZERO     # the floor point at the middle of the window
var goal_zoom := 0.2
var goal_pos := Vector2.ZERO
var anchor = null          # [world point, screen point] held still while zooming

var _panning := false
var _pan_keys := {}          # keycode -> direction for presses the floor received
var _dragging := ""        # address of the card being moved
var _moving := ""          # name of the project being moved by its header, or by a line card
var _move_project := ""    # the project whose box a card or header drag changes
var _move_started := false # the pointer has moved since the press
var _header_held := ""     # the project whose header the press began on
var _resizing := ""        # address of the card whose corner is dragged
var _drag_offset := Vector2.ZERO
var _fitted := false
var _lod_wait := 0.0
var _headers := {}          # the header bands the world's views needed last time
var _still := 0.0          # how long the camera has stood still, in seconds
var _badges := {}  # address -> a plugin's figure for that card
var _font_note_until := 0  # msec ticks until which the HUD announces the font size
var _tip: Label            # the hovered pipeline dot's tooltip
var _scene := {}           # the latest FloorScene.build
var _labelled := []        # what the label placer last saw: camera and scene, to place again on change
## The block the operator selected, "project:block"; "" for none. A block is not
## a Selectable of the contract, so it stays the canvas's.
var block_selected := ""


func _ready() -> void:
	_apply_theme()
	_load_view()
	_load_settings()
	_set_tilt()
	feed.changed.connect(_on_terminals)
	# A strip column's width is a share of the window, so its holds follow it.
	get_viewport().size_changed.connect(func():
		_relayout(feed.terminals)
		_frame_zoomed())
	get_viewport().gui_focus_changed.connect(func(_control): _pan_keys.clear())
	get_window().focus_exited.connect(func(): _pan_keys.clear())
	feed.down.connect(func(reason): feed_note = reason)
	ui.state.connect(func(text): factory_note = "" if text == "live" else "foreman: " + text)
	ui.stream("Factory", null, _on_factory, func(why): factory_note = "Factory: " + why)
	ui.stream("FloorLayout", null, _on_layout, func(why): factory_note = "FloorLayout: " + why)
	plugins.pan_to.connect(pan_to_project)
	plugins.pan_to_task.connect(pan_to_task)
	plugins.focus_terminal.connect(focus_terminal)
	plugins.attach.connect(attach_terminal)
	plugins.pan_to_point.connect(pan_to_point)
	plugins.badges_changed.connect(_on_badges)
	plugins.select.connect(apply_selection)
	plugins.run_action.connect(run_command)
	# A world slot's view stands in the world, under the camera, so it moves
	# with the place it belongs to.
	plugins.world = $Flat/PluginWorld
	plugins.to_flat = flat_of
	plugins.dock_status(hud, notes)
	plugins.top_height_changed.connect(func():
		if not _zoomed.is_empty():
			_relayout(feed.terminals)
			_frame_zoomed(), CONNECT_DEFERRED)
	_make_tip()
	plugins.connect_to($PluginClient)
	plugins.route_input = route_plugin_key
	plugins.keys_changed.connect(_rebuild_keymap)
	plugins.panels_edited.connect(_send_panel_edits)
	load_keys()
	attention.setup(self)
	attention.settled_changed.connect(_on_settled_changed)


func _process(delta: float) -> void:
	var pan := Vector2.ZERO
	for direction: Vector2 in _pan_keys.values():
		pan += direction
	if pan != Vector2.ZERO:
		_pan_by(_xf_inv.basis_xform(pan.normalized() * PAN_SPEED * delta))
		_still = 0.0
	_ease_camera(delta)
	_snap_camera(delta)
	plugins.set_camera(view_rect(), zoom)
	_place_labels()
	if prefix_pending and Keymap.expired(_prefix_since, Time.get_ticks_msec()):
		prefix_pending = false
	if _still >= SNAP_AFTER:
		plugins.set_focus(_project_under(screen_to_world(free_rect().get_center())))
	_lod_wait -= delta
	if _lod_wait <= 0.0:
		_lod_wait = 0.1
		_update_lod()
	_check_headers()
	_update_hud()
	_update_hover()
	# A plugin's panel under the pointer takes the motion, so the tooltip would stay.
	if _tip.visible and get_viewport().gui_get_hovered_control() != null:
		_tip.visible = false


## The project under the pointer, whose belts the floor draws: none while a
## HUD panel has the pointer. A project's cards and world view are part of the
## project. Read every frame, so a camera that moves under a still pointer
## moves the hover too.
func _update_hover() -> void:
	var at := get_viewport().get_mouse_position()
	var project := ""
	if not _hud_boxes().any(func(r: Rect2) -> bool: return r.has_point(at)):
		project = _project_under(screen_to_world(at))
	if project != world.hovered:
		world.show_floor({ "hovered": project })


## The header bands the world's views need, and whether they changed: a view
## that grows makes its band taller or wider, and the project's cards move to
## make room.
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
	_update_dots(terminals)
	var fresh := _sync_cards(terminals)
	_forget_stale(all)
	var released := _released
	_released = []
	_let_go_widths(released)
	_relayout(terminals, fresh)
	_open_beside_focus(fresh.keys().filter(func(address): return not dot_of.has(address) and not _in_saved_strip(terminals[address])))
	plugins.set_terminals(all)
	if _awaited != "" and cards.has(_awaited):
		fly_to_card(_awaited)
		_awaited = ""
		_fitted = true
	elif not _fitted and not cards.is_empty():
		_fitted = true
		fit(_all_bounds(), true)


## Only visible terminals own card nodes. A hidden terminal still participates
## in attention, deck ordering and the lifetime of saved positions.
func _sync_cards(terminals: Dictionary) -> Dictionary:
	var visible_cards := _on_floor(terminals)
	for key in opened:
		for address in dots[key]:
			visible_cards[address] = terminals[address]
	for address in cards.keys():
		if visible_cards.has(address):
			continue
		if address == typing_card:
			typing_card = ""
		if address == selected:
			select("")
		cards[address].go_dark()
		world.remove_child(cards[address])
		cards[address].queue_free()
		cards.erase(address)
	var fresh := {}
	for address in visible_cards:
		if not cards.has(address):
			var card: Node2D = CardScript.new()
			card.address = address
			card.crt = crt
			card.font_size = font_size
			card.released.connect(_on_released)
			world.add_child(card)
			cards[address] = card
			fresh[address] = true
			card.badge = _badges.get(address, {})
		cards[address].set_record(terminals[address])
	return fresh


## Resolve parent chains across all projects before splitting the floor.
## Dismissing a deck lasts until a new agent or turn needs attention.
func _update_dots(terminals: Dictionary) -> void:
	var drawn := {}
	for box in factory.get("boxes", []):
		var drawing: Dictionary = pipelines.get(box["project"], {}).get("drawing", {})
		if not drawing.is_empty():
			drawn.merge(Line.drawn_tasks(box, drawing))
	dots = Line.dot_agents(drawn, terminals)
	dot_of = {}
	for key in dots:
		dots[key] = FloorPlan.deck_order(dots[key], terminals)
		for address in dots[key]:
			dot_of[address] = key
	if dot_of.has(_awaited):
		opened[dot_of[_awaited]] = true
	_pop_dots(terminals)


func _pop_dots(terminals: Dictionary) -> void:
	var needing := {}
	for address in dot_of:
		var record: Dictionary = terminals[address]
		if Attention.needs_operator(record):
			needing[address] = [dot_of[address], Terminals.key_of(record), Attention.turn_of(record)]
			if _needing.get(address) != needing[address]:
				opened[dot_of[address]] = true
	_needing = needing
	for key in opened.keys():
		if not dots.has(key):
			opened.erase(key)


## Shows exactly the requested decks. Their cards have no saved floor places.
func show_dots(keys: Array) -> void:
	var next := {}
	for key in keys:
		if dots.has(key):
			next[key] = true
	if next != opened:
		opened = next
		_on_terminals(feed.terminals)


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

## Keeps one Pipeline stream open per Factory box: a project that arrives
## gets one, and one that leaves has its stream stopped.
func _on_factory(value: Dictionary) -> void:
	factory = value
	attention.observe_factory(value)
	var wanted := {}
	for box in value["boxes"]:
		wanted[box["project"]] = true
	for name in pipelines.keys():
		if not wanted.has(name):
			ui.stop(pipelines[name]["stream"])
			pipelines.erase(name)
	for box in value["boxes"]:
		var name: String = box["project"]
		if pipelines.has(name):
			continue
		pipelines[name] = { "stream": "", "drawing": {} }
		pipelines[name]["stream"] = ui.stream("Pipeline", { "project": name, "flow": "across" }, func(shown): _on_pipeline(name, shown),
			func(why): factory_note = "Pipeline %s: %s" % [name, why])
	# Which terminals stand on dots follows the readings, so the cards do too.
	_on_terminals(feed.terminals)


func _on_pipeline(name: String, shown: Dictionary) -> void:
	if not pipelines.has(name):
		return
	pipelines[name]["drawing"] = shown["drawing"]
	_on_terminals(feed.terminals)


## Each project's line, by project name, for the projects whose drawing has arrived.
func _belts_of() -> Dictionary:
	var out := {}
	if factory.is_empty():
		return out
	for name in pipelines:
		var belt := _belt_of(name, pipelines[name]["drawing"])
		if not belt.is_empty():
			out[name] = belt
	return out


## Each project's strip for the latest readings, before the floor is arranged
## (`terminals` already leaves the task agents on dots out): { kids, roots:
## {project: [address]}, columns: {project: columns} }. A root with a spot
## stands in no strip.
func _strips_of(terminals: Dictionary) -> Dictionary:
	var family := FloorPlan.split_family(terminals, spots)
	var roots := {}
	for address in family["roots"]:
		var record: Dictionary = terminals[address]
		if not spots["terminals"].has(Terminals.key_of(record)):
			roots.get_or_add(Terminals.project_of(record), []).append(address)
	var columns := {}
	for project in roots:
		columns[project] = FloorPlan.strip_columns(roots[project], terminals, spots["strips"].get(project, []))
	return { "kids": family["kids"], "roots": roots, "columns": columns }


## The grid each card is held at (Terminals.key_of -> grid): the one the
## operator resized it to, else, in a strip column with a width, the one that
## width gives (`FloorPlan.strip_grids`). A width wins over a resize.
func _holds(terminals: Dictionary) -> Dictionary:
	var strip := _strips_of(terminals)
	var window := get_viewport_rect().size * _screen_scale()
	var grids := FloorPlan.strip_grids(strip["columns"], strip["kids"], terminals, window, func(px: Vector2) -> Vector2i: return Cell.fit_grid(px, font_size, Cell.TITLE_H))
	var holds := held.merged(grids, true)
	if not _zoomed.is_empty() and terminals.has(_zoomed["address"]):
		holds[Terminals.key_of(terminals[_zoomed["address"]])] = _zoom_grid()
	return holds


## One project's line, or {} until its drawing has arrived: its drawing at
## Line.SCALE, its size and its tokens.
func _belt_of(name: String, drawing: Dictionary) -> Dictionary:
	var box = Line.box_of(factory, name)
	if drawing.is_empty() or box == null:
		return {}
	return {
		"drawing": drawing,
		"scale": Line.SCALE,
		"size": Vector2(float(drawing["width"]), float(drawing["height"])) * Line.SCALE,
		"origin": Vector2.ZERO,
		"tokens": Line.token_places(box, drawing),
	}


## Moves every card to its place. A new card appears there; one that already
## stood somewhere slides, so a terminal joining a project visibly makes room.
func _relayout(terminals: Dictionary, fresh := {}) -> void:
	terminals = attention.without_settled(terminals)
	var standing := _on_floor(terminals)
	if not _zoomed.is_empty() and not standing.has(_zoomed["address"]):
		_end_zoom(false)
	var holds := _holds(standing)
	for address in cards:
		cards[address].held = holds.get(Terminals.key_of(cards[address].record), Vector2i.ZERO)
	belts = _belts_of()
	var placed := _arranged(standing, spots)
	places = placed["cards"]
	project_boxes = placed["projects"]
	project_of = placed["project_of"]
	strips = placed["columns"]
	root_of = placed["root_of"]
	decks = placed["decks"]
	stacked = placed["stacked"]
	for box in project_boxes:
		if belts.has(box["name"]):
			belts[box["name"]]["origin"] = box["origin"] + Vector2(0, _header_of(box["name"]))
	_place_opened()
	for address in places:
		var card: Node2D = cards[address]
		# Towers are siblings of Ground. Child order alone cannot lift a card above them.
		card.z_index = 1 if dot_of.has(address) else 0
		var to: Vector2 = places[address].position
		# What the hand moves follows it at once, not 0.35 s behind.
		if fresh.has(address) or address == _dragging or root_of.get(address) == _dragging or (_moving != "" and project_of[address] == _moving):
			card.position = to
		elif card.position != to:
			create_tween().tween_property(card, "position", to, 0.35).set_trans(Tween.TRANS_CUBIC).set_ease(Tween.EASE_OUT)
	# A deck's top card is drawn last, so it covers the rest and takes a click.
	for deck in decks:
		for address in deck["cards"]:
			world.move_child(cards[address], -1)
	plugins.set_floor(project_boxes, places, project_of, terminals)
	_show_floor(terminals)


## `terminals` less the task agents on dots (`dot_of`), which stand beside
## their dots, not in a region.
func _on_floor(terminals: Dictionary) -> Dictionary:
	var out := terminals.duplicate()
	for address in dot_of:
		out.erase(address)
	return out


## Stands each opened dot's cards in a row just right of the dot, the one on
## top of its deck first (`FloorPlan.beside_dots`), in its line's project.
func _place_opened() -> void:
	var rows := []
	for key in opened:
		var at := token_world_position(key)
		var shown: Array = dots[key].duplicate()
		var project := line_of_token(key)
		var belt: Dictionary = belts[project]
		shown.reverse()
		rows.append({ "at": at + Vector2(belt["tokens"][key]["side"] * belt["scale"] + FloorPlan.GAP, 0), "cards": shown, "project": project })
	var sizes := {}
	for row in rows:
		for address in row["cards"]:
			sizes[address] = cards[address].size()
	var beside := FloorPlan.beside_dots(rows, sizes)
	for row in rows:
		for address in row["cards"]:
			places[address] = beside[address]
			stacked[address] = beside[address]
			project_of[address] = row["project"]


## `FloorPlan.arrange_family` for `terminals` (the settled ones and the task
## agents on dots already left out) with the operator's places `with`, for
## this window and the latest lines.
func _arranged(terminals: Dictionary, with: Dictionary) -> Dictionary:
	var screen := get_viewport_rect().size
	return FloorPlan.arrange_family(terminals, Cell.sizes_of(terminals, font_size, _holds(terminals)), with, screen.x / screen.y, belts, plugins.world_headers(), _known_projects(), tilt > 0.0)


## Gives the floor shader and the HUD their colours from the theme.
func _apply_theme() -> void:
	var mat := floor_rect.material as ShaderMaterial
	mat.set_shader_parameter("floor_colour", Colours.role("floor"))
	mat.set_shader_parameter("dot_colour", Colours.role("grid_dot"))


## Every project the floor has a region for: the ones with a terminal come from
## the terminals, and the Factory's own boxes stand for the rest, so a project
## with a queue and no terminal still has its place.
func _known_projects() -> Array:
	var out := []
	if not factory.is_empty():
		for box in factory["boxes"]:
			out.append(box["project"])
	return out


## Shows what stands on the floor for the latest readings: the plates, the line
## and the belts on the ground, a tower for each project and each block's stack,
## and the labels the placer lays out.
func _show_floor(terminals: Dictionary) -> void:
	var live := {}
	for address in cards:
		if cards[address].is_live():
			live[address] = true
	_scene = FloorScene.build({
		"boxes": project_boxes, "factory": factory, "needs": {}, "lines": belts,
		"terminals": terminals, "places": places, "live": live, "selected": selected,
		"decks": decks, "dots": dots,
	})
	var placed := {}
	for box in project_boxes:
		placed[box["name"]] = _is_placed(box["name"])
	world.show_floor({
		"boxes": project_boxes, "states": Attention.project_states(feed.terminals), "belts": _scene["belts"],
		"lines": belts.values(), "placed": placed, "tilt": tilt, "zoom": zoom,
	})
	_stand_towers()
	_labelled = []


func _stand_towers() -> void:
	towers.show_towers(_scene["towers"], _xf, tilt)
	var drawn := {} if dots.is_empty() else drawn_tokens()
	for label in _scene["labels"]:
		if label.has("dot"):
			var dot: Dictionary = drawn[label["dot"]]
			label["at"] = _xf_inv * (dot["at"] + Vector2.RIGHT * dot["side"] * 0.75)


## Lays the labels and the plugins' world views out again when the camera, the
## scene or a view's size changed since the last time: the placer works in
## screen pixels, so a camera move changes its answer. A world view the placer
## drops is hidden until a placement shows it again.
func _place_labels() -> void:
	if _scene.is_empty():
		return
	var obstacles := _live_boxes() + _hud_boxes()
	var views := _world_view_items()
	var key := [pos, zoom, _scene["labels"].size(), _selected_label(), obstacles, views]
	if key == _labelled:
		return
	_labelled = key
	var size := get_viewport_rect().size
	labels.place(_scene["labels"] + views, func(p: Vector2) -> Vector2: return world_to_screen(p), Rect2(Vector2.ZERO, size), obstacles)
	var holders: Dictionary = plugins.world_views()
	for project in holders:
		holders[project].visible = labels.shows("view:" + project)


## The screen rectangles of the live cards: they draw their own text.
func _live_boxes() -> Array:
	var boxes := []
	for address in cards:
		var card: Node2D = cards[address]
		if card.is_live():
			boxes.append(labels.screen_box(Rect2(card.position, card.frame_size()), world_to_screen))
	return boxes


## The HUD's visible panels and the notes exclude floor labels.
func _hud_boxes() -> Array:
	var boxes: Array = plugins.hud_rects()
	if notes.visible:
		boxes.append(notes.get_global_rect())
	return boxes


## Each plugin world view as an item for the label placer: its screen
## rectangle, a priority just above its project's name (it carries the name,
## and the needs-you count when there is one), and the name and stats labels
## it stands in for.
func _world_view_items() -> Array:
	var needs := {}
	for tower in _scene["towers"]:
		if tower["kind"] == "project":
			needs[tower["project"]] = tower["needs"]
	var out := []
	var holders: Dictionary = plugins.world_views()
	for project in holders:
		var holder: Node2D = holders[project]
		# A view with nothing to show hides its own root (plugin_view.gd), and
		# the list gives a hidden view no room.
		var list: Control = plugins.world_list(holder)
		var content := Rect2(list.position, list.get_combined_minimum_size())
		# A view scales with the floor; while its text is too small to read it
		# takes no place, and the project's name and stats stand in for it.
		var shown := FloorPlan.VIEW_SCALE * zoom
		if content.size.y <= 0.0 or shown < VIEW_LEAST:
			continue
		var at := flat_to_screen(holder.position) + content.position * shown
		out.append({
			"id": "view:" + project, "kind": "view", "rect": Rect2(at, content.size * shown),
			"priority": (FloorScene.P_NEEDS if needs.get(project, 0) > 0 else FloorScene.P_PROJECT) + 1,
			"covers": ["name:" + project, "stats:" + project],
		})
	return out


func _selected_label() -> String:
	return selected + block_selected


# --- camera ----------------------------------------------------------------

## The screen rectangle the camera flies things into: the window less the top
## bar and the docked panels. The camera does not move when it changes; the
## next flight reads the new one.
func free_rect() -> Rect2:
	return plugins.free_rect()


## Flies the camera so `rect` fills most of the free rect, centred in it.
func fit(rect: Rect2, now := false) -> void:
	if rect.size == Vector2.ZERO:
		return
	var free := free_rect()
	var screen := free.size
	# The floor is tilted by the zoom it ends at, and a tilted rect takes less
	# room, so the zoom that fits falls as the zoom rises. The fit is the
	# largest zoom no greater than the zoom that fits at its own tilt.
	var fits_at := func(z: float) -> float:
		var flat: Rect2 = Bands.floor_transform(_tilt_at(z)) * rect
		return minf(screen.x / flat.size.x, screen.y / flat.size.y) * 0.92
	var low := MIN_ZOOM
	var high := MAX_ZOOM
	for _round in 30:
		var mid := (low + high) * 0.5
		if mid <= fits_at.call(mid):
			low = mid
		else:
			high = mid
	goal_zoom = low
	goal_pos = _pos_holding(rect.get_center(), free.get_center(), goal_zoom)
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


## A task without a drawn dot belongs to its project box.
func pan_to_task(name: String, id: String) -> void:
	apply_selection({ "_tag": "Task", "project": name, "id": id })
	var point := token_world_position(id)
	if name == line_of_token(id) and point.is_finite():
		show_dots([id])
		fit(Rect2(point, Vector2.ZERO).grow(500.0))
	else:
		pan_to_project(name)


## The project whose box holds `point`, "" when it is on none.
func _project_under(point: Vector2) -> String:
	for box in project_boxes:
		if box["rect"].has_point(point):
			return box["name"]
	return ""


## Flies the camera to a terminal's card, opening its dot first when it is a
## task's agent. False when the floor has no such card.
## A card fills the window only on the flat floor, where a deck is a stack, so
## the camera aims at the card's stacked place.
func fly_to_card(address: String) -> bool:
	if dot_of.has(address):
		show_dots([dot_of[address]])
	if not stacked.has(address):
		return false
	fit(stacked[address])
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
	if not next.is_empty():
		block_selected = ""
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


## A plugin's PanToPoint: moves the camera so a world point stands at the free
## rect's centre, at the same zoom.
func pan_to_point(x: float, y: float) -> void:
	goal_pos = _pos_holding(Vector2(x, y), free_rect().get_center(), goal_zoom)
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
	if zoom != before or tilt != _tilt_at(zoom):
		_set_tilt()
	camera.zoom = Vector2(zoom, zoom)
	camera.position = _xf * pos
	var screen := get_viewport_rect().size
	var mat := floor_rect.material as ShaderMaterial
	mat.set_shader_parameter("zoom", zoom)
	mat.set_shader_parameter("origin", _xf * pos - screen * 0.5 / zoom)
	mat.set_shader_parameter("to_floor", Projection(Vector4(_xf_inv.x.x, _xf_inv.x.y, 0, 0), Vector4(_xf_inv.y.x, _xf_inv.y.y, 0, 0), Vector4(0, 0, 1, 0), Vector4(0, 0, 0, 1)))


## Once the camera has stood still for SNAP_AFTER, eases its zoom to the
## nearest one at which a font's cell is the world cell on screen. The point at
## the free rect's centre stays put, so a card the camera flew to stays centred.
func _snap_camera(delta: float) -> void:
	if anchor != null or _panning or not is_equal_approx(zoom, goal_zoom) or pos.distance_to(goal_pos) > 0.5 / zoom:
		_still = 0.0
		return
	_still += delta
	if _still < SNAP_AFTER:
		return
	var to := _snapped_zoom(goal_zoom)
	if not is_equal_approx(to, goal_zoom):
		_zoom_at(to / goal_zoom, free_rect().get_center())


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


## The floor transform follows the zoom: `tilt` and the transform are the ones
## `zoom` asks for.
## The floor's tilt at zoom `z`: `Bands.tilt`, except that the card being typed
## into stays live at any zoom, so the floor lies flat while one is.
func _tilt_at(z: float) -> float:
	return 0.0 if typing_card != "" else Bands.tilt(z)


func _set_tilt() -> void:
	var before := tilt
	tilt = _tilt_at(zoom)
	_xf = Bands.floor_transform(tilt)
	_xf_inv = _xf.affine_inverse()
	world.transform = _xf
	world.show_floor({ "tilt": tilt, "zoom": zoom })
	if (tilt > 0.0) != (before > 0.0) and not cards.is_empty():
		# A strip column is a deck on the tilted floor and a stack on the flat
		# one; the cards change between the two at once, without a slide.
		_relayout(feed.terminals, cards)
	elif tilt != before:
		# Towers stand in the flat plane, so a new tilt moves them.
		if _scene.has("towers"):
			_stand_towers()
		_labelled = []


## The camera position that puts `world_point` under `screen_point` at `z`.
func _pos_holding(world_point: Vector2, screen_point: Vector2, z: float) -> Vector2:
	var xf := Bands.floor_transform(_tilt_at(z))
	return xf.affine_inverse() * (xf * world_point - (screen_point - get_viewport_rect().size * 0.5) / z)


## The flat point under a screen point: the plane the camera moves in.
func screen_to_flat(p: Vector2) -> Vector2:
	return _xf * pos + (p - get_viewport_rect().size * 0.5) / zoom


## The floor point under a screen point.
func screen_to_world(p: Vector2) -> Vector2:
	return _xf_inv * screen_to_flat(p)


## The flat point a floor point stands at under the floor transform.
func flat_of(p: Vector2) -> Vector2:
	return _xf * p


## The screen point a floor point is at, the other way round.
func world_to_screen(p: Vector2) -> Vector2:
	return flat_to_screen(_xf * p)


## The screen point a flat point is at.
func flat_to_screen(p: Vector2) -> Vector2:
	return (p - _xf * pos) * zoom + get_viewport_rect().size * 0.5


## The floor rectangle that holds everything on screen.
func view_rect() -> Rect2:
	var screen := get_viewport_rect().size
	var box := Rect2(screen_to_world(Vector2.ZERO), Vector2.ZERO)
	for corner in [Vector2(screen.x, 0), screen, Vector2(0, screen.y)]:
		box = box.expand(screen_to_world(corner))
	return box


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


## Sets the world font size. Each card keeps its size and takes the grid that
## fits it at the new font, and its terminal is resized to that grid, as a
## corner drag does. A card's size is kept from the first change, so stepping
## the font up and back returns the card to the grid it had instead of
## losing a cell each time. The camera stays where it is.
func set_font_size(font: int) -> void:
	_font_note_until = Time.get_ticks_msec() + int(FONT_NOTE_S * 1000.0)
	if font == font_size:
		return
	# The zoomed card's size is the window's; the size it goes back to is the
	# zoom's to keep.
	var zoomed: String = _zoomed.get("address", "")
	for address in cards:
		var key: String = Terminals.key_of(cards[address].record)
		if address != zoomed and not _kept.has(key):
			_kept[key] = cards[address].size()
	font_size = font
	_save_settings()
	for address in cards:
		var card: Node2D = cards[address]
		var key: String = Terminals.key_of(card.record)
		card.font_size = font_size
		if address == zoomed:
			continue
		# No window cap: the card keeps the size it has, even one the canvas
		# did not size (a terminal larger than the window fits at its own grid).
		var grid := Cell.grid_for(_kept[key] - Vector2(0, Cell.TITLE_H), font_size)
		if grid == Terminals.grid_of(card.record):
			held.erase(key)
			card.held = Vector2i.ZERO
		else:
			held[key] = grid
			card.held = grid
	_save_view()
	_relayout(feed.terminals)
	_frame_zoomed()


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
	return FloorPlan.header_least(plugins.world_headers().get(project, Vector2.ZERO)).y


# --- input -----------------------------------------------------------------

## Keys go to the typing card before anything else sees them, so the canvas's
## own bare shortcuts (F, C, R...) are letters in the terminal while typing.
## What the keymap takes while a card types (a prefixed key, or a `typing`
## action such as Ctrl+= or Shift+Esc) never reaches the terminal.
func _input(event: InputEvent) -> void:
	if not event is InputEventKey:
		return
	if not event.pressed:
		_pan_keys.erase(event.keycode)
	if typing_card == "":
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
		_pan_keys.clear()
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
			if hit == "" and _click_stand(event.position):
				return
			if hit != "":
				if not dot_of.has(hit):
					show_dots([])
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
				select(hit)
			if event.double_click:
				if hit == "" or not fly_to_card(hit):
					fit(_all_bounds())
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
	_pan_keys.clear()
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
				_pan_keys.clear()
		"cancel":
			prefix_pending = false
		"action":
			prefix_pending = false
			var action: String = got["action"]
			if action.begins_with("pan_"):
				if typing or get_viewport().gui_get_focus_owner() != null:
					return false
				_pan_keys[event.keycode] = DIRECTIONS[action.trim_prefix("pan_")]
			else:
				_run_action(action, _key_card(action))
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
	if action.begins_with("pan_"):
		_scroll_by(_xf_inv.basis_xform(DIRECTIONS[action.trim_prefix("pan_")] * PAN_STEP))
		return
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
			show_dots([])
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
		"move_column_left":
			_edit_strip(card, func(columns, root): return FloorPlan.move_column(columns, root, -1))
		"move_column_right":
			_edit_strip(card, func(columns, root): return FloorPlan.move_column(columns, root, 1))
		"consume_left":
			_edit_strip(card, func(columns, root): return FloorPlan.consume_or_expel(columns, root, -1))
		"consume_right":
			_edit_strip(card, func(columns, root): return FloorPlan.consume_or_expel(columns, root, 1))
		"float":
			toggle_float(card)
		"cycle_width":
			_edit_strip(card, func(columns, root): return FloorPlan.cycle_width(columns, root))
		"maximise":
			_edit_strip(card, func(columns, root): return FloorPlan.maximise(columns, root))
		"zoom_card":
			toggle_zoom(typing_card if typing_card != "" else card)
		"panel_move_to":
			plugins.open_move_menu()
		"panel_next":
			plugins.next_panel()
		"panels_reset":
			plugins.reset_layout()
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


## The pipeline dot under screen point `at`: the task's id, '' when none. Dots
## stand on their block's stack, so they are picked where they are drawn.
func _dot_at(at: Vector2) -> String:
	return Line.token_at(drawn_tokens(), screen_to_flat(at), DOT_SLACK_PX / zoom)


## Every token as drawn now, in the flat plane: { key: { at, side } }.
func drawn_tokens() -> Dictionary:
	return towers.drawn_tokens()


## Where token `key` stands on the floor; Vector2.INF when it is not drawn.
func token_world_position(key: String) -> Vector2:
	var name := line_of_token(key)
	if name == "":
		return Vector2.INF
	var belt: Dictionary = belts[name]
	return belt["origin"] + belt["tokens"][key]["at"] * belt["scale"]


## The project whose line draws token `key`, "" when no line does.
func line_of_token(key: String) -> String:
	for name in belts:
		if belts[name]["tokens"].has(key):
			return name
	return ""


## The tower under screen point `at` of the given kind ("block" or "project"),
## its data, or {}. The nearest one to the viewer wins, as it is drawn on top.
func tower_at(at: Vector2, kind: String) -> Dictionary:
	return towers.at(screen_to_flat(at), kind)


## A press on a stack of tokens: a dot selects its task (the plugins' task detail panel
## opens on it) and opens or closes its deck, a block selects itself, a
## project's tower selects the project.
## All stop typing. False when none is there.
func _click_stand(at: Vector2) -> bool:
	var key := _dot_at(at)
	if key != "":
		type_into("")
		block_selected = ""
		set_selection({ "_tag": "Task", "id": key, "project": line_of_token(key) })
		show_dots([] if opened.has(key) else [key])
		return true
	show_dots([])
	var block := tower_at(at, "block")
	if not block.is_empty():
		type_into("")
		set_selection({})
		block_selected = block["id"]
		_labelled = []
		return true
	# A project's tower shows its state: a press on it goes to what waits for
	# the operator there, if anything does. Tilted, it also selects the
	# project; flat, the tower lies in the header, which a press drags.
	var tower := tower_at(at, "project")
	if tower.is_empty():
		return false
	type_into("")
	if Attention.project_states(feed.terminals).get(tower["project"], {}).get("needs", 0) > 0:
		return attention.jump(tower["project"])
	if tilt == 0.0:
		return false
	block_selected = ""
	set_selection({ "_tag": "Project", "name": tower["project"] })
	return true


## Hovering a dot shows its task's title, id, step and time in the step. It is
## core code because no plugin element follows the pointer over the floor.
func _show_tip(screen_at: Vector2, card_hit: String) -> void:
	var key := _dot_at(screen_at) if card_hit == "" else ""
	var token = Line.token_of(Line.box_of(factory, line_of_token(key)), key) if key != "" else null
	_tip.visible = token != null
	if token != null:
		_tip.text = Line.tooltip_text(token, Time.get_unix_time_from_system())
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
	var hit := ""
	for i in range(world.get_child_count() - 1, -1, -1):
		var node := world.get_child(i)
		if node.get_script() != CardScript or not Rect2(node.position, node.frame_size()).has_point(at):
			continue
		if hit == "" or node.z_index > cards[hit].z_index:
			hit = node.address
	return hit


# --- placing projects and cards ----------------------------------------------

## A press on a card's title bar. An opened dot's card stands where its dot
## puts it, so its drag moves its project instead.
func _begin_move(address: String, at: Vector2) -> void:
	_move_project = project_of[address]
	if dot_of.has(address):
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
	_header_held = name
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
		spots["projects"][name] = _free_origin(name, at - _drag_offset)
	else:
		var key := Terminals.key_of(cards[_dragging].record)
		spots["terminals"][key] = _free_card_offset(key, FloorPlan.snap(at - _drag_offset) - spots["projects"][name])
	_move_started = true
	_relayout(feed.terminals)


## The button went up: the places the drag changed go to foreman.
func _finish_move() -> void:
	if _move_started:
		var keys := []
		if _dragging != "":
			keys.append(Terminals.key_of(cards[_dragging].record))
		var edit := FloorPlan.place_payload(spots, [_move_project], keys)
		_dragging = ""
		_moving = ""
		_move_started = false
		_edit_places(edit)
	elif _header_held != "":
		# A press and release on a header, with no move between, selects the project.
		block_selected = ""
		set_selection({ "_tag": "Project", "name": _header_held })
	_header_held = ""
	_dragging = ""
	_moving = ""
	_move_project = ""
	_move_started = false


## Where a region's origin goes when the hand holds it at `want`: the place
## nearest the hand, with the box on the grid, that clears every other region,
## so a drag only ever offers a free place and the region previews it as it
## moves.
func _free_origin(name: String, want: Vector2) -> Vector2:
	var box := _box_of(name)
	var offset: Vector2 = box["rect"].position - Vector2(box["origin"])
	return FloorPlan.nearest_free(box["rect"].size, FloorPlan.snap(want + offset), _other_regions(name)) - offset


## Where a dragged card's offset goes when the hand holds it at offset `want`
## (on the grid): the place nearest it at which the card's region, grown to
## wrap the card, still clears every other region. A card drag offers only free
## places, as a region drag does; with none near the hand the card stays where
## it last stood, which was free.
func _free_card_offset(key: String, want: Vector2) -> Vector2:
	var name := _move_project
	var origin: Vector2 = spots["projects"][name]
	var size: Vector2 = cards[_dragging].size()
	# A card's region wraps the header above it, so the card keeps a header's
	# height of room above it from the regions it nears.
	var others: Array[Rect2] = []
	for rect in _other_regions(name):
		others.append(rect.grow_individual(0, 0, 0, FloorPlan.PROJECT_HEADER))
	var candidates := FloorPlan.free_spots(size, origin + want, others).map(func(at): return at - origin)
	candidates.sort_custom(func(a, b): return a.distance_squared_to(want) < b.distance_squared_to(want))
	var before := _pinned_origins(project_boxes)
	var shown := _on_floor(attention.without_settled(feed.terminals))
	var trial := spots.duplicate(true)
	for offset in candidates:
		trial["terminals"][key] = offset
		if _pinned_origins(_arranged(shown, trial)["projects"]) == before:
			return offset
	return spots["terminals"].get(key, want)


## Every region's rect but `name`'s.
func _other_regions(name: String) -> Array[Rect2]:
	var out: Array[Rect2] = []
	for box in project_boxes:
		if box["name"] != name:
			out.append(box["rect"])
	return out


## The origin of each pinned region in `boxes` (arrange's list): a card drag
## that would move any of them pushes into a neighbour.
func _pinned_origins(boxes: Array) -> Dictionary:
	var out := {}
	for box in boxes:
		if spots["projects"].has(box["name"]):
			out[box["name"]] = box["origin"]
	return out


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
	if payload["projects"].is_empty() and payload["terminals"].is_empty() and payload.get("strips", {}).is_empty():
		return
	FloorPlan.apply(spots, payload)
	ui.send_call("CanvasPlace", payload)
	_relayout(feed.terminals)


## Changes the strip of the column `address` stands in (a sub-agent's root's
## column) with `edit` (columns, root -> columns) and saves the whole strip.
## A float and a line card stand in no strip, so nothing changes.
func _edit_strip(address: String, edit: Callable) -> void:
	var root: String = root_of.get(address, address)
	var project: String = project_of.get(root, "")
	var columns: Array = strips.get(project, [])
	var changed: Array = edit.call(columns, root)
	if changed == columns:
		return
	_edit_places({ "projects": {}, "terminals": {}, "strips": { project: FloorPlan.strip_keys(changed, feed.terminals) } })


## New terminals of the selected card's project open just right of its
## column, as niri opens a window right of the focused one, and the strip is
## saved. With no card selected, they stand at the strip's end.
func _open_beside_focus(fresh: Array) -> void:
	if fresh.is_empty() or not cards.has(selected):
		return
	_edit_strip(selected, func(columns, root): return FloorPlan.open_beside(columns, root, fresh))


## Whether a terminal's key stands in its project's saved strip: such a
## terminal has a column already, though its card is new (it came back from
## settled, or the feed reconnected).
func _in_saved_strip(record: Dictionary) -> bool:
	var key := Terminals.key_of(record)
	return spots["strips"].get(Terminals.project_of(record), []).any(func(column): return column.get("cards", []).has(key))


## Floats card `address` where it stands, or puts a float back into its
## project's strip. A float's spot is an offset from its project's placed
## origin, so floating places the project where it stands, as a drag does.
func toggle_float(address: String) -> void:
	if not cards.has(address) or dot_of.has(address):
		return
	var key := Terminals.key_of(cards[address].record)
	if spots["terminals"].has(key):
		_edit_places({ "projects": {}, "terminals": { key: null } })
		return
	var project: String = project_of[address]
	if not spots["projects"].has(project):
		spots["projects"][project] = _box_of(project)["origin"]
	spots["terminals"][key] = FloorPlan.snap(cards[address].position - spots["projects"][project])
	_edit_places(FloorPlan.place_payload(spots, [project], [key]))
	world.move_child(cards[address], -1)


## foreman's FloorLayout: the places of every client's drags. A drag in
## progress keeps its own; its release is sent and comes back.
func _on_layout(value: Dictionary) -> void:
	# The panels' places go to the HUD, which holds them while a panel is dragged.
	plugins.set_panels(value.get("canvas", {}).get("panels"))
	if _move_started:
		return
	spots = FloorPlan.spots_of(value)
	_spots_seen = true
	_forget_stale(feed.terminals)
	_relayout(feed.terminals)


## The operator's panel edits (already applied by the HUD) go to foreman, which
## applies them to the saved layout in the same order.
func _send_panel_edits(edits: Array) -> void:
	ui.send_call("CanvasPlace", { "projects": {}, "terminals": {}, "panels": edits })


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


# --- zoom ------------------------------------------------------------------

## Zooms `address` to fill the window under the top bar, as tmux zooms a
## pane: its terminal is resized to the grid that fits there, the camera
## stands at 1:1 with the card's corner under the bar, and the HUD keeps
## only the top bar and the overlay. A second call, on any card, unzooms:
## the card takes back the grid it had and the camera its place. A card
## that showed its terminal's own grid is held at that grid afterwards,
## because only a plain attach resizes the terminal back.
func toggle_zoom(address: String) -> void:
	if not _zoomed.is_empty():
		_end_zoom(true)
		_relayout(feed.terminals)
		return
	if not cards.has(address):
		return
	var key: String = Terminals.key_of(cards[address].record)
	_zoomed = {
		"address": address,
		"size": cards[address].size(),
		"follows": not _holds(_on_floor(attention.without_settled(feed.terminals))).has(key),
		"camera": [goal_zoom, goal_pos],
	}
	plugins.zoomed = true
	_relayout(feed.terminals)
	_frame_zoomed()


## Ends the zoom: the HUD and the camera come back. With `restore`, the card
## takes back the size it had, at the font size now: a hold of the
## operator's is set to it, and so is a card that followed its terminal.
## Without, the card left the floor or another client sized its terminal,
## which wins. The caller lays the floor out again.
func _end_zoom(restore: bool) -> void:
	var was := _zoomed
	_zoomed = {}
	plugins.zoomed = false
	var key: String = Terminals.key_of(cards[was["address"]].record) if cards.has(was["address"]) else ""
	if restore and key != "" and (was["follows"] or held.has(key)):
		held[key] = Cell.grid_for(was["size"] - Vector2(0, Cell.TITLE_H), font_size)
		_save_view()
	goal_zoom = was["camera"][0]
	goal_pos = was["camera"][1]
	anchor = null


## The grid that fills the window under the top bar at the 1:1 zoom, where a
## world unit is a screen pixel.
func _zoom_grid() -> Vector2i:
	var area := (get_viewport_rect().size - Vector2(0, plugins.top_height())) * _screen_scale()
	return Cell.grid_for(area - Vector2(0, Cell.TITLE_H), font_size)


## Stands the camera at 1:1 with the zoomed card's corner under the top bar.
func _frame_zoomed() -> void:
	if _zoomed.is_empty() or not places.has(_zoomed["address"]):
		return
	goal_zoom = 1.0 / _screen_scale()
	goal_pos = _pos_holding(places[_zoomed["address"]].position, Vector2(0, plugins.top_height()), goal_zoom)
	anchor = null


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
	_kept.erase(Terminals.key_of(card.record))
	card.held = grid
	_save_view()
	_relayout(feed.terminals)


## Another client sized the terminal after the card did; the card follows
## it, and its strip column lets go of its width (`_let_go_widths`). This
## runs inside `_on_terminals`, whose relayout places the card.
func _on_released(address: String) -> void:
	if _zoomed.get("address", "") == address:
		_end_zoom(false)
	held.erase(Terminals.key_of(cards[address].record))
	_kept.erase(Terminals.key_of(cards[address].record))
	_released.append(address)
	_save_view()


## The columns of `addresses`, which another client resized, go back to as
## wide as their cards, and the strip is saved: the last client to size a
## terminal wins, a width included.
func _let_go_widths(addresses: Array) -> void:
	for address in addresses:
		if cards.has(address):
			_edit_strip(address, func(columns, root): return FloorPlan.with_width(columns, root, ""))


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
	_kept.erase(Terminals.key_of(card.record))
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


## user://settings.json: { font_size }. Kept apart from layout.json, whose holds
## go with their terminals. The edge lists' widths and the panels' places are
## foreman's (the FloorLayout stream's `panels`).
func _load_settings() -> void:
	if not FileAccess.file_exists(SETTINGS_FILE):
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(SETTINGS_FILE))
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	if typeof(parsed.get("font_size")) in [TYPE_INT, TYPE_FLOAT]:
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

## The first key the operator has bound to `action`, as the cap shows it.
func first_key(action: String) -> String:
	for a in keymap["actions"]:
		if a["name"] == action and not a["keys"].is_empty():
			return Keymap.display(keymap, a["keys"][0])
	return "unbound"


## Status shows connection problems, pending keys, waiting work and how to
## leave a terminal mode. Notes show font changes and key binding errors.
func _update_hud() -> void:
	var status := []
	for note in [feed_note, factory_note, plugins.note, attention.summary()]:
		if note != "":
			status.append(note)
	if prefix_pending:
		var prefix: String = keymap["prefix"]["chord"]
		var pending := "%s … waiting for a command key" % prefix
		if typing_card != "":
			pending += " (%s again types it)" % prefix
		status.append(pending)
	if not _zoomed.is_empty():
		status.append("zoomed terminal (%s to return)" % first_key("zoom_card"))
	if typing_card != "":
		status.append("typing into %s (%s to stop)" % [Terminals.title_of(cards[typing_card].record), first_key("stop_typing")])
	hud.text = "   ·   ".join(status)
	hud.visible = not status.is_empty()

	var lines: Array = keys_errors.duplicate()
	if Time.get_ticks_msec() < _font_note_until:
		lines.append("font size %d  ·  %s larger  ·  %s smaller  ·  %s back to %d" % [font_size, first_key("font_larger"), first_key("font_smaller"), first_key("font_reset"), Cell.FONT_SIZE])
	notes.text = "\n".join(lines)
	notes.visible = notes.text != ""
