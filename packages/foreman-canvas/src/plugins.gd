## The canvas's side of the plugin host: it subscribes to the host's `Views`
## stream over a second socket (a `ui_client.gd`), keeps one `PluginView` per
## open view in its HUD slot, sends the operator's events back as `Event`
## calls, and passes a plugin's Commands to the canvas.
##
## A HUD slot is a Control on a CanvasLayer, so its views stay fixed on screen
## while the camera moves. A slot ignores the mouse where no view covers it,
## so the canvas under it still pans.
##
## The host remounts every view on each connection, so a lost connection
## drops them all, and the new connection's `Opened` frames bring them back.
## With no host listening the canvas works without plugins and says so.
extends Node

const PluginView := preload("res://src/plugin_view.gd")
const Keymap := preload("res://src/keymap.gd")
const Terminals := preload("res://src/terminals.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const Colours := preload("res://src/theme.gd")
const PanelLayout := preload("res://src/panel_layout.gd")

## The camera is sent at most this often, in seconds, while it moves.
const CAMERA_EVERY := 0.1

## The slots a view may name, as the contract lists them.
const SLOTS := ["hud.left", "hud.right", "hud.top", "hud.bottom", "hud.float", "hud.overlay"]
## The lists on the left and right edges: the places a panel docks. A list's
## texts wrap to its width, so a long row grows down, not over the floor.
const EDGES := ["hud.left", "hud.right"]
## The slots whose views are panels: the operator moves them, and each wears a
## title bar. `hud.float` is where a panel floats by default.
const PANELS := ["hud.left", "hud.right", "hud.float"]
## How thick the border of a floating panel is where the pointer resizes it, and
## how far a corner reaches along each side, in canvas units.
const RESIZE_EDGE := 6.0
const RESIZE_CORNER := 14.0
## How often the rooms are sent while a window resizes, in seconds.
const ROOM_EVERY := 0.15
## How far the pointer moves from a title bar before it is a drag, in screen
## pixels.
const DRAG_START := 6.0
## The HUD's frame, in screen pixels: the space between a slot and the
## window's edge or the next slot; an edge list's width until the operator
## drags its grip, and the least it may be; the most of the window's width an
## edge list takes, so the floor between them stays in view; and the most of
## the window's height the bottom strip takes before it scrolls.
const GAP := 8.0
const EDGE_WIDTH := 400.0
const EDGE_MIN := 240.0
const EDGE_SHARE := 0.4
const BOTTOM_SHARE := 0.32

## The prefix of a world slot that names a project: `world.project:<name>`.
## A view in such a slot stands at that project's place on the floor and moves
## with the camera. A HUD slot stays fixed on screen.
const WORLD_PROJECT := "world.project:"
## How thick the halo around a world view's text is, in screen pixels.
const FLOOR_TEXT_HALO := 6

## A plugin asked the camera to fly to a project's place.
signal pan_to(project: String)
signal pan_to_task(project: String, id: String)

## A plugin asked for the camera at a terminal's card, and the keyboard on it.
signal focus_terminal(address: String)

## A plugin asked for a terminal's card, wherever it is on the floor.
signal attach(address: String)

## A plugin asked for the camera over a point of the world.
signal pan_to_point(x: float, y: float)

## The figures plugins put on cards changed: address -> { text, role, tip }.
signal badges_changed(badges: Dictionary)

## The key actions of the open views changed: the canvas builds its keymap again.
signal keys_changed

## The operator changed the panel layout (a panel dropped on an edge, a grip
## dragged): the edits, which the canvas sends to foreman. The change is already
## applied here.
signal panels_edited(edits: Array)
signal top_height_changed

## Where each panel stands, as foreman keeps it (`panel_layout.gd`): the canvas
## gives it with `set_panels`, and the operator's own edits change it at once.
var panels := PanelLayout.empty()
## The panel layout that arrived while the operator held a panel or a grip: it
## is applied if the hold ends in nothing, and dropped if it ends in an edit,
## whose own reply carries it.
var _held_layout = null
## A drag of a title bar or a grip is under way, so a layout that arrives waits.
var _panel_drag := false
## The layout when the hold began, to tell a hold that changed nothing.
var _before := {}
## A card fills the window (the canvas's zoom): the edge lists, their grips
## and the bottom strip hide, and the top bar and the overlay stay.
var zoomed := false:
	set(value):
		zoomed = value
		_layout()
## The grip on each edge list's inner side: slot -> Grip.
var _grips := {}
## The title bar under the pointer's press: the panel key, and where the press
## was; `_dragging` once the pointer has gone DRAG_START from it.
var _grab_key := ""
var _grab_at := Vector2.ZERO
var _dragging := false
var _drag_overlay: DragOverlay
## What the held panel is: "" for a move, else the side or corner of a float the
## pointer resizes ("n", "se", ...). The float's rectangle when the press
## began, and the rectangle it stands at now, in canvas units.
var _resize := ""
var _grab_rect := Rect2()
var _drag_rect := Rect2()
## The panel the keyboard acts on: the one the operator last pressed or focused,
## by key. It wears an outline while it shows something.
var _active := ""
var _outline: ActiveOutline
## The Move to menu, and the key of the panel it was opened for.
var _menu: PopupMenu
var _menu_key := ""
## The floats' holders, by panel key, and the keys from the back to the front.
## The order is not saved: a restart shows the floats in layout order.
var _frames := {}
var _front := []
## The room each view last told the host, by view id, and whether the rooms must
## be worked out again, and the time to wait first.
var _rooms_sent := {}
var _rooms_due := false
var _rooms_wait := 0.0

## A plugin asked for this selection (a contract `Selectable`: a Dictionary
## with `_tag` Card, Task or Project), or {} to clear it.
signal select(selection: Dictionary)

## A plugin asked the canvas to run the keymap action `name` (a command card
## button or a palette row) on `selection`, the selection the operator saw when
## they asked ({} for none).
signal run_action(name: String, selection: Dictionary)

## Asked with a key pressed in an input of a view: whether a binding took it. The
## canvas sets it.
var route_input := Callable()

## "" while the host is live; else why it is not, for the HUD.
var note := "plugins: connecting"

## Open views by id.
var views := {}

## The `ui_client.gd` this talks through. The canvas scene wires it.
var client: Node
var _slots := {}
## The container each slot's views go in: the list inside the slot.
var _lists := {}
## The canvas's notes stand under the top bar over the floor.
var _notes: Label
## The world a world slot's views stand in: a node in world space, under the
## camera. The canvas sets it; without it a world slot has nowhere to go.
var world: Node2D
## Maps a floor point to the flat plane `world` lies in: a world view stands
## upright on the screen, so its place follows the floor under any tilt, and
## its shape does not.
var to_flat := func(point: Vector2) -> Vector2: return point
## The container each world's views go in, by project name.
var _worlds := {}
## The world's project boxes, name -> the world rectangle it stands in.
var _world_boxes := {}
## The camera's zoom, for the world's level of detail.
var _zoom := 0.0
var _keys_seen := []
var _terminals := {}
var _focus := ""
## Whether the host has the current focus: a lost connection forgets it.
var _focus_sent := false
## The selection the canvas last gave ({} for none), and whether the host has it.
var _selection := {}
var _selection_sent := false
## The keymap's action table, as the plugin host lists it (`Keymap.published`).
var _actions := []
var _actions_sent := false
## The floor and camera the host last got, as the payloads, and the latest the
## canvas gave. The floor goes when it changes; the camera when it changes and
## CAMERA_EVERY has passed. A lost connection forgets what the host has.
var _floor := {}
var _floor_sent := {}
var _camera := {}
var _camera_sent := {}
var _camera_wait := 0.0


func _ready() -> void:
	var layer := CanvasLayer.new()
	layer.layer = 10
	add_child(layer)
	for name in SLOTS:
		var slot := _make_slot(name)
		slot.theme = PluginView.hud_theme()
		layer.add_child(slot)
		_slots[name] = slot
		_lists[name] = _list_of(slot)
	for edge in EDGES:
		var grip := Grip.new()
		grip.pressed.connect(_begin_hold)
		grip.dragged.connect(_drag_edge.bind(edge))
		grip.released.connect(_release_edge.bind(edge))
		grip.reset.connect(_reset_edge.bind(edge))
		layer.add_child(grip)
		_grips[edge] = grip
		# A grip shows only beside a list that shows a view.
		_lists[edge].sort_children.connect(_show_grip.bind(edge))
	# Floats stand over the grips, and the modal overlay over the floats.
	layer.move_child(_slots["hud.float"], -1)
	layer.move_child(_slots["hud.overlay"], -1)
	_outline = ActiveOutline.new()
	layer.add_child(_outline)
	layer.move_child(_slots["hud.overlay"], -1)
	_menu = PopupMenu.new()
	_menu.theme = PluginView.hud_theme()
	for at in PanelLayout.MOVE_TO.size():
		_menu.add_item(PanelLayout.MOVE_TO[at]["label"], at)
	_menu.id_pressed.connect(_moved_to)
	add_child(_menu)
	get_viewport().gui_focus_changed.connect(_focused)
	_drag_overlay = DragOverlay.new()
	var drag_layer := CanvasLayer.new()
	drag_layer.layer = 12
	drag_layer.add_child(_drag_overlay)
	add_child(drag_layer)
	_slots["hud.top"].minimum_size_changed.connect(_layout)
	_lists["hud.bottom"].minimum_size_changed.connect(_layout)
	get_viewport().size_changed.connect(_layout)
	get_viewport().size_changed.connect(_rooms_changed)
	_layout.call_deferred()


## The status has the bar's width below its views. The notes stand over the
## floor between the edge lists.
func dock_status(status: Label, notes: Label) -> void:
	_notes = notes
	status.reparent(_slots["hud.top"].get_child(0), false)
	status.theme_type_variation = "HudStatus"
	status.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	status.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	var layer: CanvasLayer = _slots["hud.top"].get_parent()
	notes.reparent(layer, false)
	notes.theme = PluginView.hud_theme()
	notes.theme_type_variation = "HudNote"
	notes.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	notes.minimum_size_changed.connect(_layout)
	_layout()


func _process(delta: float) -> void:
	_camera_wait -= delta
	if _camera_wait <= 0.0 and not _camera.is_empty() and _camera != _camera_sent:
		_send_camera()
	_follow_outline()
	_rooms_wait -= delta
	if _rooms_due and _rooms_wait <= 0.0 and not _panel_drag:
		_send_rooms()


## The actions the views' `key` elements add to the canvas's keymap, one per
## view and chord, named `plugin:<view>:<chord>` (the view's id without its
## number, so the name outlives the session). Their default key is the chord.
func key_actions() -> Array:
	var actions := []
	for id in views:
		for chord in views[id].key_chords():
			var name := _action_name(id, chord)
			if actions.all(func(a): return a["name"] != name):
				actions.append({ "name": name, "keys": [chord], "typing": false, "description": "%s shortcut" % id.get_slice("#", 0) })
	return actions


## Fires the `key` elements the keymap action `name` stands for; whether any
## did.
func fire_action(name: String) -> bool:
	var fired := false
	for id in views:
		for chord in views[id].key_chords():
			if _action_name(id, chord) == name and views[id].fire_chord(chord):
				fired = true
	return fired


static func _action_name(view_id: String, chord: String) -> String:
	return "%s%s:%s" % [Keymap.PLUGIN, view_id.get_slice("#", 0), chord]


## Tells the canvas when the views' key actions are not what it last heard.
func _keys_maybe_changed() -> void:
	var now := key_actions()
	if now != _keys_seen:
		_keys_seen = now
		keys_changed.emit()


## Starts the `Views` subscription on `ui_client`, a client of the plugin host.
func connect_to(ui_client: Node) -> void:
	client = ui_client
	client.state.connect(_on_state)
	client.stream("Views", null, apply, func(why): _on_end(why))


## Takes one decoded `Views` frame.
func apply(frame: Dictionary) -> void:
	match frame["_tag"]:
		"Opened":
			_open(frame)
		"Patch":
			if views.has(frame["view"]):
				views[frame["view"]].apply(frame["ops"])
		"Closed":
			_close(frame["view"])
		"Command":
			var command: Dictionary = frame["command"]
			match command["_tag"]:
				"PanToTask":
					pan_to_task.emit(command["project"], command["id"])
				"PanTo":
					pan_to.emit(command["project"])
				"FocusTerminal":
					focus_terminal.emit(command["address"])
				"Attach":
					attach.emit(command["address"])
				"PanToPoint":
					pan_to_point.emit(command["x"], command["y"])
				"Select":
					select.emit(command["selection"] if command["selection"] != null else {})
				"RunAction":
					run_action.emit(command["name"], command["selection"] if command["selection"] != null else {})


## The hc terminals the floor shows, address -> record: what a view's
## `terminal` elements draw their cards from. The canvas calls this at each
## change of the terminals.
func set_terminals(terminals: Dictionary) -> void:
	_terminals = terminals
	for view in views.values():
		view.set_terminals(terminals)


# --- views -----------------------------------------------------------------

func _open(frame: Dictionary) -> void:
	var id: String = frame["view"]
	var slot: String = frame["slot"]
	_close(id)
	# A panel wears a title bar the operator drags.
	var view := PluginView.new(id, slot, frame["title"] if PANELS.has(slot) else "", frame["closable"] and PANELS.has(slot))
	view.key = frame["key"]
	view.root.set_meta("panel_key", view.key)
	view.grabbed.connect(_grab_panel.bind(view.key))
	view.move_to_pressed.connect(_open_menu.bind(view.key))
	view.close_pressed.connect(_send_event.bind(id, 0, "close", {}))
	view.set_terminals(_terminals)
	view.event.connect(_send_event)
	view.badges_changed.connect(_tell_badges)
	view.patched.connect(_keys_maybe_changed)
	view.route = func(event): return route_input.is_valid() and route_input.call(event)
	views[id] = view
	var project := _project_of_slot(slot)
	if project == "":
		view.width = _view_width(slot)
		# The overlay is its own input boundary; the edge lists own the scrollbars.
		view.root.mouse_force_pass_scroll_events = slot != "hud.overlay" and slot != "hud.float"
		_lists[slot].add_child(view.root)
		_order(_lists[slot], id, view.root)
		if PANELS.has(slot):
			_place_panels()
			_rooms_changed()
	else:
		var holder := _world_of(project)
		if holder == null:
			views.erase(id)
			view.close()
			return
		var list := world_list(holder)
		list.add_child(view.root)
		_order(list, id, view.root)


## Stands `view`'s frame in the list of `slot`, moving its controls, not
## rebuilding them; whether it moved. Docked frames pass wheel events up to the
## slot, which owns their scrollbars; a float is its own input boundary.
func _stand(view: PluginView, slot: String) -> bool:
	var list: Control = _lists[slot]
	view.root.mouse_force_pass_scroll_events = slot != "hud.overlay" and slot != "hud.float"
	if view.root.get_parent() == list:
		return false
	view.width = _view_width(slot)
	view.scroll_content(false)
	if view.root.get_parent() == null:
		list.add_child(view.root)
	else:
		view.root.reparent(list, false)
	return true


## Stands every panel where the layout puts it (`PanelLayout.placements`): the
## docked ones on their edge, the floating ones each in a holder of their own in
## the float slot, the last of `_front` in front.
func _place_panels() -> void:
	var by_key := _panel_views()
	var order := _order_of_panels(by_key)
	for edge in PanelLayout.EDGES:
		var slot: String = "hud." + edge
		var at := 0
		for key in order[edge]:
			_unfloat(key)
			_stand(by_key[key], slot)
			_lists[slot].move_child(by_key[key].root, at)
			at += 1
	var afloat: Array = order["floating"]
	_front = _front.filter(func(key): return afloat.has(key))
	_front.append_array(afloat.filter(func(key): return not _front.has(key)))
	for key in _frames.keys():
		if not afloat.has(key):
			_unfloat(key)
	for key in _front:
		var frame := _frame_of(by_key[key])
		_slots["hud.float"].move_child(frame, -1)
	_layout_floats()


## The open panels' views by key.
func _panel_views() -> Dictionary:
	var by_key := {}
	for view in views.values():
		if PANELS.has(view.slot):
			by_key[view.key] = view
	return by_key


## Where each open panel stands now (`PanelLayout.placements`), from the layout
## and each panel's default slot.
func _order_of_panels(by_key: Dictionary) -> Dictionary:
	var defaults := {}
	for key in by_key:
		var slot: String = by_key[key].slot
		defaults[key] = "float" if slot == "hud.float" else _edge_of_slot(slot)
	return PanelLayout.placements(panels, defaults)


## The holder `view` floats in, made on the first call: the view's frame fills
## it, and eight handles on its border resize it.
func _frame_of(view: PluginView) -> FloatFrame:
	if _frames.has(view.key):
		return _frames[view.key]
	var frame := FloatFrame.new()
	_slots["hud.float"].add_child(frame)
	frame.resize_pressed.connect(_grab_resize.bind(view.key))
	_frames[view.key] = frame
	view.scroll_content(true)
	view.root.mouse_force_pass_scroll_events = false
	view.width = PluginView.Width.CONTENT
	view.root.reparent(frame, false)
	frame.hold(view.root)
	return frame


## Takes the holder of the float `key` away, if it has one. The panel's frame
## is left to whoever stands it next.
func _unfloat(key: String) -> void:
	if not _frames.has(key):
		return
	var frame: FloatFrame = _frames[key]
	_frames.erase(key)
	frame.release()
	frame.queue_free()


## The float slot's frame for each float, at the rectangle the layout gives it
## (the default one while it gives none) in this window.
func _layout_floats() -> void:
	var window := get_viewport().get_visible_rect().size
	for key in _frames:
		if _panel_drag and _dragging and key == _grab_key:
			continue
		var frame: FloatFrame = _frames[key]
		var rect := PanelLayout.float_rect(panels.get("floating", {}).get(key, PanelLayout.DEFAULT_FLOAT), window)
		frame.position = rect.position
		frame.size = rect.size


## The layout's name of an edge list: `left` for `hud.left`.
static func _edge_of_slot(slot: String) -> String:
	return slot.trim_prefix("hud.")


func _view_width(slot: String) -> PluginView.Width:
	match slot:
		"hud.left", "hud.right":
			return PluginView.Width.LIST
		"hud.bottom":
			return PluginView.Width.TEXT
		_:
			return PluginView.Width.CONTENT


## Stands a view in its place in a slot's list: by view id, so the order of a
## stack does not depend on which plugin answered first (needs-you stands above
## the other lists on the left edge).
func _order(list: Node, id: String, root: Node) -> void:
	root.set_meta("view_id", id)
	var at := 0
	for sibling in list.get_children():
		if sibling != root and String(sibling.get_meta("view_id", "")) < id:
			at += 1
	list.move_child(root, at)


## The project a world slot is pinned to, or "" for a HUD slot.
func _project_of_slot(slot: String) -> String:
	if not slot.begins_with(WORLD_PROJECT):
		return ""
	return slot.trim_prefix(WORLD_PROJECT)


## The container a project's world views go in, made on the first one: a
## Node2D at the project's place, holding one list that stands the views one
## under the other, as a HUD slot's list does, so two views of one project
## share its place without drawing over each other.
func _world_of(project: String) -> Node:
	if _worlds.has(project):
		return _worlds[project]
	if world == null:
		# Without a world the view has nowhere to stand. It is dropped, and the
		# host mounts it again on the next connection.
		return null
	var holder := Node2D.new()
	holder.name = "World_" + project
	var list := VBoxContainer.new()
	list.name = "Views"
	list.theme = _floor_text_theme()
	holder.add_child(list)
	world.add_child(holder)
	_worlds[project] = holder
	_place_world(project)
	# A view made after the camera last moved stands at the zoom the camera is
	# at now, so it keeps its size on the screen.
	holder.scale = Vector2.ONE / _zoom if _zoom > 0.0 else Vector2.ONE
	return holder


## The holder of each project's world views, by project name: a Node2D in the
## flat plane whose one Control child (`world_list`) stands the views. The
## canvas places them among its labels, shows the ones that fit, and hides the
## rest.
func world_views() -> Dictionary:
	return _worlds


## The list in a world holder that stands its views one under the other.
static func world_list(holder: Node2D) -> Control:
	return holder.get_node("Views")


## Text standing on the floor has no panel behind it, so it wears a halo of
## the floor's colour: it reads over a tower, a belt or another region's plate.
## A button there is text too: the HUD's frame would stand over the floor.
static func _floor_text_theme() -> Theme:
	var theme: Theme = PluginView.hud_theme().duplicate()
	for type in ["Label", "Button", "LinkButton"]:
		theme.set_constant("outline_size", type, FLOOR_TEXT_HALO)
		theme.set_color("font_outline_color", type, Colours.role("floor"))
	var bare := StyleBoxEmpty.new()
	for state in ["normal", "hover", "pressed", "focus", "disabled"]:
		theme.set_stylebox(state, "Button", bare)
	return theme


## The screen rectangles the views in the HUD slots take, which the floor's
## text stands clear of.
func hud_rects() -> Array:
	var rects := [_slots["hud.top"].get_global_rect()]
	for key in _frames:
		var frame: Control = _frames[key]
		if frame.is_visible_in_tree():
			rects.append(frame.get_global_rect())
	for name in _lists:
		if name == "hud.top" or name == "hud.float":
			continue
		var slot: Rect2 = _slots[name].get_global_rect()
		for child in _lists[name].get_children():
			var control := child as Control
			if control != null and control.is_visible_in_tree():
				var visible := slot.intersection(control.get_global_rect())
				if visible.has_area():
					rects.append(visible)
	return rects


## How tall each project's header band must be, in world units, so the world
## view standing there does not lie over the project's cards. The view keeps
## its size on the screen, so the band it needs grows as the camera pulls
## back.
func world_headers() -> Dictionary:
	var headers := {}
	for project in _worlds:
		var tall: float = world_list(_worlds[project]).get_combined_minimum_size().y
		if tall > 0.0:
			# The holder is scaled by the camera's zoom, so the view's size on
			# the screen is the same whatever the zoom: the band it needs in
			# world units is that size over the zoom.
			var tall_world := tall
			if _zoom > 0.0:
				tall_world = tall / _zoom
			headers[project] = tall_world + FloorPlan.PROJECT_HEADER_Y * 2.0
	return headers


## A world view stands in its project's header band: the strip above the
## project's cards, where its name goes. A project the floor has no box for
## stands at the origin, and the canvas moves it when the box appears.
func _place_world(project: String) -> void:
	if not _worlds.has(project):
		return
	var holder: Node2D = _worlds[project]
	if _world_boxes.has(project):
		var box: Rect2 = _world_boxes[project]
		holder.position = to_flat.call(box.position + Vector2(FloorPlan.PROJECT_HEADER_X, FloorPlan.PROJECT_HEADER_Y))


func _close(id: String) -> void:
	if not views.has(id):
		return
	var view = views[id]
	views.erase(id)
	_rooms_sent.erase(id)
	if view.root.get_parent() != null:
		view.root.get_parent().remove_child(view.root)
	if PANELS.has(view.slot):
		_unfloat(view.key)
	# A world container with nothing in it goes, so a closed view leaves no
	# empty box on the floor.
	var project := _project_of_slot(view.slot)
	if project != "" and _worlds.has(project) and world_list(_worlds[project]).get_child_count() == 0:
		_worlds[project].queue_free()
		_worlds.erase(project)
	var had_badges: bool = not view.badges().is_empty()
	view.close()
	if had_badges:
		_tell_badges()
	# The view's chords leave the keymap with it, so the canvas unbinds them.
	_keys_maybe_changed()


## Every view's card figures, merged; the latest view to name an address wins.
func _tell_badges() -> void:
	var all := {}
	for view in views.values():
		all.merge(view.badges())
	badges_changed.emit(all)


## What the floor shows: each project's box, and each card with the project it
## stands in, as world rectangles. `boxes` is `[{ name, rect }]`, `places` is
## address -> Rect2, `project_of` is address -> project, and `terminals` gives
## each card its title. Sent to the host when it changes.
func set_floor(boxes: Array, places: Dictionary, project_of: Dictionary, terminals: Dictionary) -> void:
	var cards := []
	for address in places:
		cards.append({
			"address": address,
			"project": project_of.get(address, ""),
			"title": Terminals.title_of(terminals.get(address, {})),
			"rect": _rect_json(places[address]),
		})
	var projects := []
	for box in boxes:
		projects.append({ "name": box["name"], "rect": _rect_json(box["rect"]) })
	_floor = { "projects": projects, "cards": cards }
	# The world's views stand at their project's place, so the boxes move them.
	_world_boxes = {}
	for box in boxes:
		_world_boxes[box["name"]] = box["rect"]
	for project in _worlds:
		_place_world(project)
	if _floor.hash() != _floor_sent.hash():
		_send_floor()


## Where the camera looks: the world rectangle on screen, and the zoom.
func set_camera(view: Rect2, zoom: float) -> void:
	_camera = { "view": _rect_json(view), "zoom": zoom }
	_zoom = zoom
	_update_world_detail(zoom)


## A world's view keeps its size on screen: the holder is scaled by the
## camera's zoom, so the card does not shrink into unreadable text as the
## camera pulls back, while its place in the world still follows the project.
##
## The card is drawn at the size of a card, and the world unit it stands at is
## the project's, so a card is a fixed size on the screen and a fixed place on
## the floor.
func _update_world_detail(zoom: float) -> void:
	if zoom <= 0.0:
		return
	for project in _worlds:
		_worlds[project].scale = Vector2.ONE / zoom
		_place_world(project)


func _send_floor() -> void:
	if client != null and client.send_call("Floor", _floor):
		_floor_sent = _floor


func _send_camera() -> void:
	_camera_wait = CAMERA_EVERY
	if client != null and client.send_call("Camera", _camera):
		_camera_sent = _camera


func _rect_json(r: Rect2) -> Dictionary:
	return { "x": r.position.x, "y": r.position.y, "w": r.size.x, "h": r.size.y }


## The project the camera has settled on, "" when it rests on none. The host
## keeps the latest per connection, so it is sent when it changes and again
## when the connection is live again.
func set_focus(project: String) -> void:
	if project == _focus:
		return
	_focus = project
	_send_focus()


func _send_focus() -> void:
	if client == null:
		return
	_focus_sent = client.send_call("Focus", { "project": _focus if _focus != "" else null })


## What the canvas has selected, as a contract `Selectable` ({} for nothing).
## The host keeps the latest per connection, so it is sent when it changes and
## again when the connection is live again.
func set_selection(selection: Dictionary) -> void:
	if selection == _selection:
		return
	_selection = selection
	_send_selection()


func _send_selection() -> void:
	if client == null:
		return
	_selection_sent = client.send_call("Selection", { "selection": _selection if not _selection.is_empty() else null })


## Publishes the keymap's action table to the plugin host. The table is sent
## when the keymap is built and again when the connection is live again.
func set_actions(actions: Array) -> void:
	_actions = actions
	_send_actions()


func _send_actions() -> void:
	if client != null:
		_actions_sent = client.send_call("Actions", { "actions": _actions })


func _send_event(view: String, node: int, name: String, payload: Dictionary) -> void:
	if client != null:
		client.send_call("Event", { "view": view, "node": node, "event": name, "payload": payload })


func _on_state(text: String) -> void:
	note = "" if text == "live" else "plugins: " + text
	if text == "live" and _focus != "" and not _focus_sent:
		_send_focus()
	if text == "live" and not _selection.is_empty() and not _selection_sent:
		_send_selection()
	if text == "live" and not _floor.is_empty():
		_send_floor()
	if text == "live" and not _actions.is_empty() and not _actions_sent:
		_send_actions()
	if text == "live":
		_rooms_changed()
	if text != "live":
		_focus_sent = false
		_selection_sent = false
		_actions_sent = false
		_floor_sent = {}
		_camera_sent = {}
		_rooms_sent = {}
		for id in views.keys():
			_close(id)


func _on_end(why: String) -> void:
	note = "plugins: Views " + why


## A fixed-on-screen container for one slot's views; `_layout` gives it its
## place.
##
## The top bar gives each view its full width so a flow can wrap its groups.
## Its height follows the rows the views and the status occupy. Edge lists
## and the bottom strip scroll.
func _make_slot(name: String) -> Control:
	var slot: Control
	match name:
		"hud.top":
			slot = PanelContainer.new()
			slot.theme_type_variation = "HudBar"
			slot.mouse_filter = Control.MOUSE_FILTER_STOP
			slot.mouse_force_pass_scroll_events = false
			var column := VBoxContainer.new()
			column.add_theme_constant_override("separation", int(GAP))
			slot.add_child(column)
			var list := VBoxContainer.new()
			list.add_theme_constant_override("separation", int(GAP))
			column.add_child(list)
		"hud.left", "hud.right":
			var list := VBoxContainer.new()
			list.add_theme_constant_override("separation", int(GAP))
			slot = _scrolling(list, ScrollContainer.SCROLL_MODE_AUTO)
		"hud.bottom":
			var list := HBoxContainer.new()
			list.add_theme_constant_override("separation", int(GAP))
			slot = _scrolling(list, ScrollContainer.SCROLL_MODE_AUTO)
		"hud.float":
			# The frames of the floating panels stand in it at rectangles of
			# their own. It takes no input where no frame is.
			slot = Control.new()
			slot.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
			slot.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_:
			slot = CenterContainer.new()
			slot.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
			slot.mouse_filter = Control.MOUSE_FILTER_IGNORE
	return slot


## Where each slot stands in a window of `window` pixels, given the top bar's
## height and the height the bottom strip's views ask for: name -> Rect2, for
## the four edge slots, `notes` (the space under the top bar, between the
## edge lists, where the canvas's notes stand) and `free` (what the top bar and
## the edges that show something leave of the window: where the camera puts what
## it flies to). No two slots overlap, and each lies inside the window: the edge
## lists take what is left between the bars, and the bottom strip takes at most
## BOTTOM_SHARE of the height. A bottom strip with nothing to show asks for no
## height; `left_shown` and `right_shown` say whether each list shows a view.
static func slot_rects(window: Vector2, top: float, bottom_wants: float, left := EDGE_WIDTH, right := EDGE_WIDTH, left_shown := true, right_shown := true) -> Dictionary:
	left = edge_within(left, window.x)
	right = edge_within(right, window.x)
	var bottom := minf(bottom_wants, window.y * BOTTOM_SHARE)
	var below_top := top + GAP
	var above_bottom := window.y - GAP - (bottom + GAP if bottom > 0.0 else 0.0)
	var side := maxf(above_bottom - below_top, 0.0)
	var free_left := 2.0 * GAP + left if left_shown else 0.0
	var free_right := window.x - 2.0 * GAP - right if right_shown else window.x
	var free_bottom := above_bottom if bottom > 0.0 else window.y
	return {
		"hud.top": Rect2(0.0, 0.0, window.x, top),
		"hud.left": Rect2(GAP, below_top, left, side),
		"hud.right": Rect2(window.x - GAP - right, below_top, right, side),
		"hud.bottom": Rect2(GAP, window.y - GAP - bottom, window.x - 2.0 * GAP, bottom),
		"notes": Rect2(2.0 * GAP + left, below_top, maxf(window.x - 4.0 * GAP - left - right, 0.0), side),
		"free": Rect2(free_left, below_top, maxf(free_right - free_left, 0.0), maxf(free_bottom - below_top, 0.0)),
	}


## An edge list's width in a window `across` pixels wide: the width asked
## for, no less than EDGE_MIN and no more than EDGE_SHARE of the window. Two
## lists at the most leave a fifth of the window to the floor.
static func edge_within(width: float, across: float) -> float:
	return clampf(width, minf(EDGE_MIN, across * EDGE_SHARE), across * EDGE_SHARE)


## Takes foreman's panel layout (the `panels` of its `FloorLayout`): where each
## panel stands and each edge's size. A layout that arrives while the operator
## holds a panel or a grip waits for the hold to end.
func set_panels(layout: Variant) -> void:
	if _panel_drag:
		_held_layout = layout
		return
	panels = PanelLayout.read(layout)
	_place_panels()
	_layout()
	_rooms_changed()


## An edge list's width in a window `across` wide: the size the operator gave
## it as a share of the window, else EDGE_WIDTH, kept between EDGE_MIN and
## EDGE_SHARE of the window.
func edge_width(slot: String, across: float) -> float:
	var share := PanelLayout.size_of(panels, _edge_of_slot(slot))
	return edge_within(share * across if share >= 0.0 else EDGE_WIDTH, across)


## A grip's pointer at screen x `x`: the list's outer side stays put and its
## inner side follows the pointer. The size is saved when the grip lets go.
func _drag_edge(x: float, edge: String) -> void:
	var across := get_viewport().get_visible_rect().size.x
	var wanted := x - GAP if edge == "hud.left" else across - GAP - x
	_set_edge_size(edge, edge_within(wanted, across) / across)


## The edge list's size, as a share of the window; null puts the default back.
func _set_edge_size(slot: String, share: Variant) -> void:
	panels = PanelLayout.apply(panels, { "_tag": "EdgeSize", "edge": _edge_of_slot(slot), "size": share })
	_layout()


func _release_edge(slot: String) -> void:
	var edge := _edge_of_slot(slot)
	_end_hold([{ "_tag": "EdgeSize", "edge": edge, "size": _size_json(edge) }])


## The edge's size as the layout holds it: a share, or null for the default.
func _size_json(edge: String) -> Variant:
	var share := PanelLayout.size_of(panels, edge)
	return share if share >= 0.0 else null


func _reset_edge(slot: String) -> void:
	_begin_hold()
	_set_edge_size(slot, null)
	_end_hold([{ "_tag": "EdgeSize", "edge": _edge_of_slot(slot), "size": null }])


# --- the active panel, Move to and the keyboard -------------------------------

## The Move to menu of the active panel (the first panel shown when none is),
## under its title bar: the keyboard's way to the button on the title bar.
func open_move_menu() -> void:
	var key := active_key() if active_key() != "" else _first_shown()
	if key == "":
		return
	var bar := _view_of(key).bar_rect()
	_open_menu(Vector2(bar.position.x, bar.end.y), key)


## Makes the next panel that shows something the active one, in the order the
## panels stand: the left edge, the right edge, then the floats.
func next_panel() -> void:
	var shown := _shown_keys()
	if not shown.is_empty():
		_activate(shown[(shown.find(_active) + 1) % shown.size()])


## Puts every panel back at its default place and size.
func reset_layout() -> void:
	_apply_edits([{ "_tag": "Reset" }])


## The key of the active panel, or "" while none shows something.
func active_key() -> String:
	return _active if _is_shown(_active) else ""


## The keys of the panels that show something, in the order they stand.
func _shown_keys() -> Array:
	var by_key := _panel_views()
	var order := _order_of_panels(by_key)
	var keys := []
	for group in PanelLayout.EDGES + ["floating"]:
		keys.append_array(order[group].filter(func(key): return _is_shown(key)))
	return keys


func _first_shown() -> String:
	var shown := _shown_keys()
	return "" if shown.is_empty() else shown[0]


## Whether the panel `key` shows something: the HUD is up, and the view draws.
func _is_shown(key: String) -> bool:
	var view := _view_of(key)
	return not zoomed and view != null and PANELS.has(view.slot) and view.root.is_visible_in_tree()


func _activate(key: String) -> void:
	_active = key
	_follow_outline()


## The panel the operator pressed or focused a control of.
func _focused(control: Control) -> void:
	var at: Node = control
	while at != null:
		if at.has_meta("panel_key"):
			_activate(at.get_meta("panel_key"))
			return
		at = at.get_parent()


## A press at `at` makes the panel under it the active one.
func _activate_under(at: Vector2) -> void:
	for key in _shown_keys():
		if _view_of(key).root.get_global_rect().has_point(at):
			_activate(key)


## The outline stands on the active panel, and is gone while it shows nothing.
func _follow_outline() -> void:
	var shown := _is_shown(_active)
	_outline.visible = shown
	if shown:
		var rect := _view_of(_active).root.get_global_rect()
		_outline.position = rect.position
		_outline.size = rect.size


## Opens the Move to menu at `at`, for the panel `key`.
func _open_menu(at: Vector2, key: String) -> void:
	if _panel_drag:
		return
	_activate(key)
	_menu_key = key
	_menu.popup(Rect2i(Vector2i(at), Vector2i.ZERO))


## The menu's entry `index` was chosen: the panel it was opened for goes there.
func _moved_to(index: int) -> void:
	var window := get_viewport().get_visible_rect().size
	_apply_edits(PanelLayout.move_to(_menu_key, PanelLayout.MOVE_TO[index]["place"], _frame_rect(_menu_key), window))


## Applies `edits` to the layout at once and sends them to foreman, as the end of
## a drag does. Edits that change nothing change nothing. Waits out a drag.
func _apply_edits(edits: Array) -> void:
	if _panel_drag:
		return
	_begin_hold()
	_end_hold(edits)


# --- rooms -------------------------------------------------------------------

## The places or sizes of the panels may have changed: the rooms are worked out
## again once the window has settled, and the host is told those that differ
## from what it has.
func _rooms_changed() -> void:
	_rooms_due = true
	_rooms_wait = ROOM_EVERY


## The size of the room `view`'s content has in its place, in canvas units: the
## float's own rectangle, or the edge's, less the frame and the title bar.
func _room_of(view: PluginView) -> Vector2:
	if _frames.has(view.key):
		return view.room_in(_frames[view.key].size)
	var rects := _rects()
	for slot in EDGES:
		if view.root.get_parent() == _lists[slot]:
			return view.room_in(rects[slot].size)
	return Vector2.ZERO


## Tells the host each panel's room that it does not have yet. A hold in
## progress waits: a room is what a place gives once it has settled.
func _send_rooms() -> void:
	if client == null:
		return
	_rooms_due = false
	for id in views:
		var view = views[id]
		if not PANELS.has(view.slot):
			continue
		var room := _room_of(view)
		if room == Vector2.ZERO or _rooms_sent.get(id) == room:
			continue
		if client.send_call("Room", { "view": id, "w": room.x, "h": room.y }):
			_rooms_sent[id] = room
		else:
			_rooms_due = true


# --- holding a panel or a grip -----------------------------------------------

## A press on a panel's title bar: a drag follows once the pointer moves.
func _grab_panel(at: Vector2, key: String) -> void:
	_grab_key = key
	_grab_at = at
	_resize = ""
	_grab_rect = _frame_rect(key)


## A press on a side or corner of a float: the float is resized as the pointer
## moves.
func _grab_resize(dir: String, at: Vector2, key: String) -> void:
	_grab_key = key
	_grab_at = at
	_resize = dir
	_grab_rect = _frame_rect(key)


func _input(event: InputEvent) -> void:
	if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT and event.pressed:
		_raise_under(event.position)
		_activate_under(event.position)
	if _grab_key == "":
		return
	if event is InputEventMouseMotion:
		var wanted := 0.0 if _resize != "" else DRAG_START
		if not _dragging and event.position.distance_to(_grab_at) >= wanted:
			_begin_drag()
		if _dragging:
			_follow(event.position)
			get_viewport().set_input_as_handled()
	elif event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT and not event.pressed:
		if _dragging:
			_end_hold(_edits_at(event.position))
			get_viewport().set_input_as_handled()
		_stop_drag()
	elif event is InputEventKey and event.pressed and event.keycode == KEY_ESCAPE and _dragging:
		_end_hold([])
		_stop_drag()
		get_viewport().set_input_as_handled()


func _begin_drag() -> void:
	_dragging = true
	_begin_hold()
	_drag_rect = _grab_rect
	_raise(_grab_key)
	var held := _view_of(_grab_key)
	_drag_overlay.begin(_bands() if _resize == "" else {}, held.title if held != null else "")


func _stop_drag() -> void:
	_grab_key = ""
	_resize = ""
	_dragging = false
	_drag_overlay.end()


## The edits releasing the held panel at `pointer` asks for: a resize ends with
## the float's new rectangle; a move docks on the edge band under the pointer,
## and else floats the panel where it was dragged to.
func _edits_at(pointer: Vector2) -> Array:
	var window := get_viewport().get_visible_rect().size
	if _resize != "":
		var to := PanelLayout.shares_of(PanelLayout.resized(_grab_rect, _resize, pointer - _grab_at, window), window)
		to["_tag"] = "Float"
		return [{ "_tag": "Move", "key": _grab_key, "to": to }]
	return PanelLayout.target(_bands(), _grab_key, pointer, _held(window))


## The pointer moved to `pointer` while a panel is held: the drop overlay shows
## what a release would do. A float follows the pointer where a release would
## float it, or is resized as the pointer drags its side.
func _follow(pointer: Vector2) -> void:
	var window := get_viewport().get_visible_rect().size
	var edits := _edits_at(pointer)
	var rect := Rect2()
	if _resize != "":
		rect = PanelLayout.resized(_grab_rect, _resize, pointer - _grab_at, window)
	elif edits[0]["to"]["_tag"] == "Float":
		rect = PanelLayout.float_rect(edits[0]["to"], window)
	_drag_overlay.point_at(pointer, edits, rect, _frames.has(_grab_key) or _resize != "")
	if _frames.has(_grab_key) and rect.has_area():
		_drag_rect = rect
		_frames[_grab_key].position = rect.position
		_frames[_grab_key].size = rect.size


## The panel in hand, for the drop rule: the size it floats at, where in it the
## pointer holds it, and the window.
func _held(window: Vector2) -> Dictionary:
	return { "size": _grab_rect.size, "grab": _grab_at - _grab_rect.position, "window": window }


## Where the panel `key` stands now, as a rectangle on the screen: a float's
## frame, or a docked panel's frame (what it floats at when dragged off).
func _frame_rect(key: String) -> Rect2:
	if _frames.has(key):
		return Rect2(_frames[key].position, _frames[key].size)
	var view := _view_of(key)
	if view == null:
		return Rect2()
	var rect := view.root.get_global_rect()
	return PanelLayout.fit(rect, get_viewport().get_visible_rect().size)


func _view_of(key: String) -> PluginView:
	for view in views.values():
		if view.key == key:
			return view
	return null


## Puts the float `key` in front of the others. The order is not saved.
func _raise(key: String) -> void:
	if not _frames.has(key):
		return
	_front.erase(key)
	_front.append(key)
	_slots["hud.float"].move_child(_frames[key], -1)


## A press at `at` in a float puts that float in front of the others. The press
## goes on to the float's own controls.
func _raise_under(at: Vector2) -> void:
	for i in range(_front.size() - 1, -1, -1):
		var frame: Control = _frames[_front[i]]
		if frame.is_visible_in_tree() and frame.get_global_rect().has_point(at):
			if i != _front.size() - 1:
				_raise(_front[i])
			return


## The two side edges' drop targets: each edge's list, out to the window's
## border.
func _bands() -> Dictionary:
	var rects := _rects()
	var window := get_viewport().get_visible_rect().size
	var left: Rect2 = rects["hud.left"]
	var right: Rect2 = rects["hud.right"]
	return {
		"left": Rect2(0.0, left.position.y, left.end.x, left.size.y),
		"right": Rect2(right.position.x, right.position.y, window.x - right.position.x, right.size.y),
	}


## From here until `_end_hold`, a layout that arrives from foreman waits: it
## would put the panel the operator holds back in a place.
func _begin_hold() -> void:
	_panel_drag = true
	_before = panels.duplicate(true)
	_held_layout = null


## The hold ends with `edits`. Edits that change nothing, or none, end it like
## Escape: the layout from before the hold stands, and one that arrived meanwhile
## is applied. Otherwise the edits are kept, sent, and the held layout dropped:
## foreman's reply to them carries every edit it has applied.
func _end_hold(edits: Array) -> void:
	var after := _before
	for edit in edits:
		after = PanelLayout.apply(after, edit)
	_panel_drag = false
	if after == _before:
		panels = _before
		if _held_layout != null:
			var held = _held_layout
			_held_layout = null
			set_panels(held)
			return
	else:
		panels = after
		_held_layout = null
		panels_edited.emit(edits)
	_place_panels()
	_layout()
	_rooms_changed()


func _show_grip(edge: String) -> void:
	_grips[edge].visible = not zoomed and _shows_a_view(_lists[edge])


## How tall the top bar stands, in canvas units.
func top_height() -> float:
	return _slots["hud.top"].size.y


## What the top bar and the edges that show something leave of the window, in
## screen pixels: the rectangle the camera flies things into. Floating views
## do not reduce it. A zoomed card hides the edges, so it leaves the window
## below the top bar. Derived on each call, so it follows every layout change.
func free_rect() -> Rect2:
	var rects := _rects()
	if zoomed:
		var window := get_viewport().get_visible_rect().size
		var below_bar: float = rects["hud.top"].end.y
		return Rect2(0.0, below_bar, window.x, maxf(window.y - below_bar, 0.0))
	return rects["free"]


## Where each slot stands now (`slot_rects`), from the window, the top bar, the
## bottom strip's views and the edge sizes.
func _rects() -> Dictionary:
	var window := get_viewport().get_visible_rect().size
	var bottom_list: Control = _lists["hud.bottom"]
	var bottom_wants := bottom_list.get_combined_minimum_size().y if _shows_a_view(bottom_list) else 0.0
	var top: Control = _slots["hud.top"]
	return slot_rects(window, top.get_combined_minimum_size().y, bottom_wants, edge_width("hud.left", window.x), edge_width("hud.right", window.x), _shows_a_view(_lists["hud.left"]), _shows_a_view(_lists["hud.right"]))


func _shows_a_view(list: Control) -> bool:
	return list.get_children().any(func(c): return c is Control and c.visible)


## Gives every slot its place from `slot_rects`: called when the window, the
## top bar or the bottom strip's views change size.
func _layout() -> void:
	if not is_inside_tree():
		return
	var top: Control = _slots["hud.top"]
	var previous_top := top.size.y
	var rects := _rects()
	_place(top, rects["hud.top"])
	for name in ["hud.left", "hud.right", "hud.bottom"]:
		_place(_slots[name], rects[name])
		_slots[name].visible = not zoomed
	_slots["hud.float"].visible = not zoomed
	_layout_floats()
	for edge in EDGES:
		_show_grip(edge)
	# Each grip fills the gap on its list's inner side.
	var left: Rect2 = rects["hud.left"]
	var right: Rect2 = rects["hud.right"]
	_place(_grips["hud.left"], Rect2(left.end.x, left.position.y, GAP, left.size.y))
	_place(_grips["hud.right"], Rect2(right.position.x - GAP, right.position.y, GAP, right.size.y))
	if _notes != null:
		# As wide as its longest line, or the room, whichever is less: a
		# wrapping label asks for no width of its own.
		var room: Rect2 = rects["notes"]
		var font := _notes.get_theme_font("font")
		var lines := font.get_multiline_string_size(_notes.text, HORIZONTAL_ALIGNMENT_LEFT, -1, _notes.get_theme_font_size("font_size"))
		var frame := _notes.get_theme_stylebox("normal").get_minimum_size()
		_notes.size = Vector2(minf(room.size.x, ceilf(lines.x + frame.x) + 1.0), 0.0)
		_notes.position = Vector2(room.get_center().x - _notes.size.x * 0.5, room.position.y)
	if not is_equal_approx(top.size.y, previous_top):
		top_height_changed.emit()


## Stands a slot at `rect`, by its offsets from the window's top-left corner.
func _place(slot: Control, rect: Rect2) -> void:
	slot.set_anchors_preset(Control.PRESET_TOP_LEFT)
	slot.position = rect.position
	slot.size = rect.size


## A scrolling container for a list of views, scrolling down in `down` mode:
## the list is as long as it is, and the container keeps it in its slot's
## rect. Every list scrolls sideways: its texts wrap or its flows break to the
## width the slot gives, and something wider that cannot (a graph, a table, a
## word longer than the slot) scrolls rather than widening the slot past the
## window.
func _scrolling(list: BoxContainer, down: ScrollContainer.ScrollMode) -> Control:
	var scroll := HudScroll.new()
	scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_AUTO
	scroll.vertical_scroll_mode = down
	scroll.mouse_filter = Control.MOUSE_FILTER_STOP
	scroll.mouse_force_pass_scroll_events = false
	list.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	scroll.add_child(list)
	return scroll


## The slot clips to its full rectangle but only claims pointer input over a
## visible panel or scrollbar. Empty space in the slot belongs to the floor.
class HudScroll extends ScrollContainer:
	func _has_point(at: Vector2) -> bool:
		if not Rect2(Vector2.ZERO, size).has_point(at):
			return false
		for bar in [get_h_scroll_bar(), get_v_scroll_bar()]:
			if bar.visible and bar.get_rect().has_point(at):
				return true
		var list := get_child(0) as BoxContainer
		for panel: Control in list.get_children():
			if panel.visible and panel.get_rect().has_point(at - list.position):
				return true
		return false


## The container a slot's views go in.
func _list_of(slot: Control) -> Control:
	if slot is ScrollContainer:
		return (slot as ScrollContainer).get_child(0)
	if slot is PanelContainer:
		return slot.get_child(0).get_child(0)
	return slot


## The strip on an edge list's inner side that the operator drags to set the
## list's width. It sends `pressed` when the left button goes down on it, the
## pointer's screen x while the button holds it, `released` when the button lets
## go, and `reset` on a double click. A line in the label role shows it under
## the pointer.
class Grip extends Control:
	signal pressed
	signal dragged(x: float)
	signal released
	signal reset

	var _held := false
	var _over := false

	func _init() -> void:
		mouse_filter = Control.MOUSE_FILTER_STOP
		mouse_default_cursor_shape = Control.CURSOR_HSIZE
		mouse_entered.connect(func(): _over = true; queue_redraw())
		mouse_exited.connect(func(): _over = false; queue_redraw())

	func _gui_input(event: InputEvent) -> void:
		if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT:
			if event.double_click:
				reset.emit()
			elif event.pressed:
				_held = true
				pressed.emit()
			elif _held:
				_held = false
				released.emit()
			queue_redraw()
			accept_event()
		elif event is InputEventMouseMotion and _held:
			dragged.emit((get_global_transform() * event.position).x)
			accept_event()

	func _draw() -> void:
		if _over or _held:
			draw_rect(Rect2(size.x * 0.5 - 1.0, 0.0, 2.0, size.y), Colours.role("label"))


## A floating panel's holder: the panel's frame fills it, and a handle on each
## side and corner of its border resizes it. It sends `resize_pressed` with the
## side ("n", "se", ...) and the pointer's screen point.
class FloatFrame extends Control:
	signal resize_pressed(dir: String, at: Vector2)

	const SIDES := ["n", "s", "e", "w", "nw", "ne", "sw", "se"]
	const CURSORS := {
		"n": Control.CURSOR_VSIZE, "s": Control.CURSOR_VSIZE,
		"e": Control.CURSOR_HSIZE, "w": Control.CURSOR_HSIZE,
		"nw": Control.CURSOR_FDIAGSIZE, "se": Control.CURSOR_FDIAGSIZE,
		"ne": Control.CURSOR_BDIAGSIZE, "sw": Control.CURSOR_BDIAGSIZE,
	}

	var _handles := {}

	func _init() -> void:
		mouse_filter = Control.MOUSE_FILTER_IGNORE
		for dir in SIDES:
			var handle := Control.new()
			handle.mouse_filter = Control.MOUSE_FILTER_STOP
			handle.mouse_default_cursor_shape = CURSORS[dir]
			handle.gui_input.connect(_on_handle.bind(dir, handle))
			add_child(handle)
			_handles[dir] = handle

	## The panel's frame stands in the holder, under the handles.
	func hold(panel: Control) -> void:
		panel.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
		move_child(panel, 0)
		visible = panel.visible
		panel.visibility_changed.connect(func(): visible = panel.visible)

	## Takes the panel's frame out of the holder.
	func release() -> void:
		for child in get_children():
			if not _handles.values().has(child):
				remove_child(child)

	func _notification(what: int) -> void:
		if what == NOTIFICATION_RESIZED:
			_place_handles()

	func _place_handles() -> void:
		var e := RESIZE_EDGE
		var c := RESIZE_CORNER
		var w := size.x
		var h := size.y
		_stand_at(_handles["n"], Rect2(c, 0.0, maxf(w - 2.0 * c, 0.0), e))
		_stand_at(_handles["s"], Rect2(c, h - e, maxf(w - 2.0 * c, 0.0), e))
		_stand_at(_handles["w"], Rect2(0.0, c, e, maxf(h - 2.0 * c, 0.0)))
		_stand_at(_handles["e"], Rect2(w - e, c, e, maxf(h - 2.0 * c, 0.0)))
		_stand_at(_handles["nw"], Rect2(0.0, 0.0, c, c))
		_stand_at(_handles["ne"], Rect2(w - c, 0.0, c, c))
		_stand_at(_handles["sw"], Rect2(0.0, h - c, c, c))
		_stand_at(_handles["se"], Rect2(w - c, h - c, c, c))

	func _stand_at(handle: Control, rect: Rect2) -> void:
		handle.position = rect.position
		handle.size = rect.size

	func _on_handle(event: InputEvent, dir: String, handle: Control) -> void:
		if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT and event.pressed:
			resize_pressed.emit(dir, handle.get_global_transform() * event.position)
			handle.accept_event()


## What shows while a panel is dragged: a band over each edge it may dock on,
## brighter under the pointer when a drop there docks, and the panel's title
## following the pointer.
class DragOverlay extends Control:
	var _bands := {}
	var _title := ""
	var _pointer := Vector2.ZERO
	var _hot := ""
	var _preview := Rect2()
	var _ghost := true

	func _init() -> void:
		mouse_filter = Control.MOUSE_FILTER_IGNORE
		set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
		visible = false

	func begin(bands: Dictionary, title: String) -> void:
		_bands = bands
		_title = title
		_hot = ""
		_preview = Rect2()
		_ghost = true
		visible = true
		queue_redraw()

	## The pointer is at `pointer`, and a drop there would send `edits`. A drop
	## that floats the panel previews `rect`, where it would stand; `moving` says
	## the panel itself is following the pointer, so no ghost title is drawn.
	func point_at(pointer: Vector2, edits: Array, rect := Rect2(), moving := false) -> void:
		_pointer = pointer
		var to: Dictionary = edits[0]["to"] if not edits.is_empty() else {}
		_hot = to["edge"] if to.get("_tag") == "Dock" else ""
		_preview = rect if to.get("_tag") != "Dock" and not moving else Rect2()
		_ghost = not moving
		queue_redraw()

	func end() -> void:
		visible = false

	## The edge a drop at the pointer would dock on, or "".
	func hot_edge() -> String:
		return _hot

	## The rectangle a drop at the pointer would float the panel at, or an empty one.
	func preview() -> Rect2:
		return _preview

	func _draw() -> void:
		for edge in _bands:
			var colour := Colours.role("label")
			colour.a = 0.3 if edge == _hot else 0.1
			draw_rect(_bands[edge], colour)
		if _preview.has_area():
			var outline := Colours.role("label")
			outline.a = 0.8
			draw_rect(_preview, outline, false, 2.0)
		if not _ghost:
			return
		var font := get_theme_default_font()
		var size := get_theme_default_font_size()
		var at := _pointer + Vector2(14.0, 14.0)
		var box := Rect2(at - Vector2(6.0, font.get_ascent(size) + 2.0), font.get_string_size(_title, HORIZONTAL_ALIGNMENT_LEFT, -1, size) + Vector2(12.0, 6.0))
		draw_rect(box, Colours.role("surface"))
		draw_string(font, at, _title, HORIZONTAL_ALIGNMENT_LEFT, -1, size, Colours.role("text_bright"))


## The outline round the active panel: drawn over the panels, never in the way of
## the pointer.
class ActiveOutline extends Control:
	func _init() -> void:
		mouse_filter = Control.MOUSE_FILTER_IGNORE
		visible = false

	func _draw() -> void:
		var colour := Colours.role("label")
		colour.a = 0.8
		draw_rect(Rect2(Vector2.ZERO, size), colour, false, 2.0)
