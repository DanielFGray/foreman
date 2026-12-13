## One plugin view's node tree, kept from the patches the plugin host sends
## (`foreman-plugins/src/contract.ts`), as Godot Controls. The host's
## renderer has already computed the diff, so this only applies operations in
## order; it never compares trees.
##
## The tree holds two kinds of node. An element is drawn by the Control its tag
## names (TAGS). A text node has no Control: its text goes to the `text` or
## `button` element it sits under, which shows its text children joined in
## order. Node 0 is the view's container, made when the view opens.
##
## A `shapes` element draws rectangles, lines and text, scaled from the element's own units
## (its `width` and `height`) to its size on screen, and reports a mouse press
## in those units. A `key` element draws nothing: it binds a key chord, and
## `fire_chord` fires it; the canvas's keymap decides which chord the operator pressed.
##
## A `badge` element draws nothing here: it names a figure for a terminal's
## card, which the canvas draws (`badges`, `badges_changed`).
##
## `meter`, `chip`, `dot` and `line` are the HUD's widgets. Each keeps its props
## in its node and draws them whole in one setter (TAGS' `set`), so a widget's
## look lives here and a plugin only names its parts and roles.
##
## A `terminal` element holds a card (`card.gd`, the class the floor's cards
## are) for the hc terminal at its `address`; the canvas hands this view the
## terminals it knows with `set_terminals`.
##
## It touches no socket, so it runs headless in a test, and it tells the world
## only through `event`.
extends RefCounted

const Colours := preload("res://src/theme.gd")
const CardScript := preload("res://src/card.gd")

const Fonts := preload("res://src/fonts.gd")

## Emitted when the set of card figures this view names changed.
signal badges_changed

## Emitted when the operator triggers an event a node listens for. The plugin
## host receives it as an `Event` call.
signal event(view: String, node: int, name: String, payload: Dictionary)

## A Patch was applied: the view's key chords may have changed.
signal patched

## The operator pressed the title bar at this screen point: a drag may follow
## (`plugins.gd` decides).
signal grabbed(at: Vector2)

## The operator pressed the title bar's Move to button: the screen point under
## it, where the menu opens.
signal move_to_pressed(at: Vector2)

## The operator pressed the title bar's close button.
signal close_pressed

## What each tag of the plugin vocabulary draws as, and the props it answers.
## A tag the table lacks is drawn as an error placeholder.
const TAGS := {
	"stack": { "make": "_make_box", "vertical": true, "props": ["gap"] },
	"row": { "make": "_make_box", "vertical": false, "props": ["gap"] },
	"flow": { "make": "_make_flow", "props": ["gap"] },
	"text": { "make": "_make_label", "props": ["role"] },
	"button": { "make": "_make_button", "props": ["disabled", "keys"] },
	"panel": { "make": "_make_panel", "props": ["gap", "title"] },
	"input": { "make": "_make_input", "props": ["value", "placeholder", "disabled", "autofocus"] },
	"textarea": { "make": "_make_textarea", "props": ["width", "height", "value", "placeholder", "disabled", "autofocus"] },
	"select": { "make": "_make_select", "props": ["options", "selected", "disabled"] },
	"list": { "make": "_make_list", "props": ["items", "selected"] },
	"terminal": { "make": "_make_terminal", "props": ["address"] },
	"shapes": { "make": "_make_shapes", "props": ["width", "height", "shapes"] },
	"key": { "make": "_make_key", "props": ["chord"] },
	"badge": { "make": "_make_key", "props": ["address", "text", "role", "tip"] },
	"chip": { "make": "_make_chip", "set": "_set_chip", "props": ["role", "tip"] },
	"meter": { "make": "_make_meter", "set": "_set_meter", "props": ["label", "value", "figure", "role", "wide", "tip"] },
	"dot": { "make": "_make_dot", "set": "_set_dot", "props": ["role", "tip"] },
	"line": { "make": "_make_line", "set": "_set_line", "props": ["mark", "lead", "word", "role", "text", "wrap", "detail", "figure", "tip"] },
}

## A meter's track, in screen pixels: the ordinary one, and the `wide` one a
## bar leads with.
const METER_TRACK := Vector2(90, 8)
const METER_WIDE := Vector2(200, 12)
## Where a meter's fill turns from calm to working, and from working to
## blocked, when its plugin names no role.
const METER_WORKING := 0.6
const METER_BLOCKED := 0.85
## A status dot's radius, and a chip's padding across and down, in screen
## pixels.
const DOT_RADIUS := 4.0
## A command cell (a button given `keys`): one width for every cell, so a flow
## of them stands as a grid, and its padding across and down.
const COMMAND_WIDTH := 220.0
const COMMAND_ACROSS := 10
const COMMAND_DOWN := 6
const CHIP_ACROSS := 6
const CHIP_DOWN := 1
## A plain button's padding inside its frame.
const BUTTON_ACROSS := 8
const BUTTON_DOWN := 2

const DEFAULT_GAP := 4

var view := ""
var slot := ""
## The panel key (`<plugin id>/<view name>`), which names the view across mounts.
var key := ""
## The panel's title, as its title bar and the drag's ghost show it.
var title := ""
## Whether the plugin gave a close handler: the title bar then has a close button.
var closable := false
var _bar: Control
## The box that stacks the title bar over the content (the frame itself when
## the view has no title bar), and the scroller the content stands in while the
## panel floats.
var _column: Control
var _scroll: ScrollContainer
enum Width { CONTENT, TEXT, LIST }
## A bottom panel wraps its text. A side list also turns buttons and selects
## into rows that take the list's width.
var width := Width.CONTENT:
	set(value):
		width = value
		for n in _nodes.values():
			if n.tag in ["text", "button", "select"]:
				_wrap(n.control)
## Asked with a key pressed in an input of this view: whether a binding took it.
var route := Callable()
## The Control that goes in the slot: node 0's.
var root: Control

var _nodes := {}
## The hc terminals the canvas knows, address -> record.
var _terminals := {}
## Set while the plugin's own prop changes a control, so the control's signal
## is not taken for the operator.
var _applying := false
## Whether a `badge` was ever made, and the figures last told to the canvas.
var _badged := false
var _badges_told := {}
## Theme roles the `shapes` colours may name, as a set; filled on first use.
var _roles := {}


## One node of the view: an element, a text node (no Control), or the container.
class PNode:
	var id := 0
	var tag := ""
	var text := ""
	var control: Control
	## Where child Controls go: the control itself, unless it wraps one.
	var body: Control
	var parent: PNode
	var children: Array[PNode] = []
	var listens: Array = []
	## Whether the control's text is its text children, joined.
	var shows_text := false
	var selected := -1
	var title: Label
	var card: Node2D
	## A `shapes` element's drawing, and the units it is drawn in.
	var shapes: Array = []
	var units := Vector2(100, 100)
	## A `key` element's chord, as the plugin wrote it.
	var chord := ""
	## A `badge` element's figure: address, text, colour role and hover text.
	var badge := {}
	## A widget's props, as its setter draws them (TAGS' `set`).
	var props := {}
	## A widget's Controls, by the part each draws.
	var parts := {}
	## An input that takes the keyboard when it is in the tree.
	var autofocus := false


## A view made with a `title` wears a title bar above its content, inside its
## frame: the canvas's chrome, not part of the plugin's tree. A view with none
## (the top bar, an overlay, a project's text) is its content alone. The bar
## has a close button when the view is `closable`.
func _init(view_id: String, slot_name: String, title := "", closable := false) -> void:
	view = view_id
	slot = slot_name
	self.title = title
	self.closable = closable
	var panel := PanelContainer.new()
	# A view in a HUD slot is a panel, in the HUD's one frame. In the top bar
	# the bar is the frame, and in the world a view stands on the floor at its
	# project's place, where a frame would be a box lying on the floor: there
	# a view is bare.
	panel.theme_type_variation = "HudBare" if slot_name == "hud.top" or slot_name.begins_with("world.") else "HudPanel"
	# Shown once an element in it is (see `_sync`), so an empty view leaves no frame.
	panel.visible = false
	var body := VBoxContainer.new()
	_column = panel
	if title == "":
		panel.add_child(body)
	else:
		var bar := TitleBar.new(title, closable)
		_bar = bar
		bar.grabbed.connect(func(at): grabbed.emit(at))
		bar.move_to_pressed.connect(func(at): move_to_pressed.emit(at))
		bar.close_pressed.connect(func(): close_pressed.emit())
		var column := VBoxContainer.new()
		column.add_theme_constant_override("separation", int(DEFAULT_GAP))
		column.add_child(bar)
		column.add_child(body)
		panel.add_child(column)
		_column = column
	var container := PNode.new()
	container.tag = "container"
	container.control = panel
	container.body = body
	_nodes[0] = container
	root = panel


## The HUD's look, in one Theme its slots carry, so every view under them takes
## its chrome, faces, sizes and colours from here and a plugin names only
## structure and roles. Type variations name the type scale (`Fonts`):
## `HudTitle` a panel's title, `HudLabel` and `HudMuted` the small text,
## `HudFigure` a figure or an id in the mono face; `HudPanel` is a view's
## frame, `HudBar` the top bar, `HudBare` a view with no frame of its own.
static func hud_theme() -> Theme:
	if _hud_theme != null:
		return _hud_theme
	var t := Theme.new()
	t.default_font_size = Fonts.BODY
	t.set_color("font_color", "Label", Colours.role("text"))
	_variation(t, "HudTitle", "Label", Fonts.bold(), Fonts.TITLE, "text_bright")
	_variation(t, "HudLabel", "Label", null, Fonts.LABEL, "label")
	_variation(t, "HudMuted", "Label", null, Fonts.LABEL, "muted")
	_variation(t, "HudFigure", "Label", Fonts.ui(), Fonts.FIGURE, "text")
	_variation(t, "HudFigureMuted", "Label", Fonts.ui(), Fonts.FIGURE, "muted")
	_variation(t, "HudChip", "Label", null, Fonts.LABEL, "text")
	t.set_stylebox("normal", "HudChip", _box("clear", "border", CHIP_ACROSS, CHIP_DOWN))
	_variation(t, "HudStatus", "Label", null, Fonts.LABEL, "muted")
	_variation(t, "HudNote", "Label", null, Fonts.BODY, "label")
	t.set_stylebox("normal", "HudNote", _box("panel", "border", 12, 8))

	# A button wears a quiet frame, so it reads as something to click beside
	# the labels and figures around it; the pointer over it fills it.
	for state in ["normal", "focus", "disabled"]:
		t.set_stylebox(state, "Button", _box("clear", "border", BUTTON_ACROSS, BUTTON_DOWN))
	for state in ["hover", "pressed"]:
		t.set_stylebox(state, "Button", _box("raised", "border", BUTTON_ACROSS, BUTTON_DOWN))
	t.set_color("font_color", "Button", Colours.role("text"))
	t.set_color("font_hover_color", "Button", Colours.role("text_bright"))
	t.set_color("font_pressed_color", "Button", Colours.role("text_bright"))
	t.set_color("font_focus_color", "Button", Colours.role("text"))
	t.set_color("font_disabled_color", "Button", Colours.role("muted"))

	# A command cell is a box: the card's buttons read as a grid of commands.
	t.set_type_variation("HudCommand", "Button")
	for state in ["normal", "focus", "disabled"]:
		t.set_stylebox(state, "HudCommand", _box("surface", "border", COMMAND_ACROSS, COMMAND_DOWN))
	for state in ["hover", "pressed"]:
		t.set_stylebox(state, "HudCommand", _box("raised", "label", COMMAND_ACROSS, COMMAND_DOWN))

	t.set_type_variation("HudPanel", "PanelContainer")
	t.set_stylebox("panel", "HudPanel", _box("panel", "border", 14, 12))
	t.set_type_variation("HudBar", "PanelContainer")
	var bar := _box("panel", "", 14, 8)
	bar.set_corner_radius_all(0)
	bar.border_width_bottom = 1
	bar.border_color = Colours.role("border")
	t.set_stylebox("panel", "HudBar", bar)
	# A list row: no frame until the pointer is over a row that answers clicks.
	t.set_type_variation("HudLine", "PanelContainer")
	t.set_stylebox("panel", "HudLine", _box("clear", "", 4, 1))
	t.set_type_variation("HudLineHover", "PanelContainer")
	t.set_stylebox("panel", "HudLineHover", _box("raised", "", 4, 1))
	t.set_type_variation("HudTitleBar", "PanelContainer")
	var title_box := _box("clear", "", 0, 2)
	title_box.set_corner_radius_all(0)
	title_box.border_width_bottom = 1
	title_box.border_color = Colours.role("border")
	t.set_stylebox("panel", "HudTitleBar", title_box)
	# A title bar's buttons are small and quiet: the title is what the bar is for.
	t.set_type_variation("HudTitleButton", "Button")
	for state in ["normal", "focus", "disabled"]:
		t.set_stylebox(state, "HudTitleButton", _box("clear", "", 6, 0))
	for state in ["hover", "pressed"]:
		t.set_stylebox(state, "HudTitleButton", _box("raised", "", 6, 0))
	t.set_type_variation("HudBare", "PanelContainer")
	t.set_stylebox("panel", "HudBare", _box("clear", "", 0, 0))
	# The track and wide thumb show that the list continues past its edge.
	t.set_stylebox("scroll", "VScrollBar", _box("raised", "", 6, 1))
	t.set_stylebox("grabber", "VScrollBar", _box("muted", "", 6, 1))
	t.set_stylebox("grabber_highlight", "VScrollBar", _box("label", "", 6, 1))
	t.set_stylebox("grabber_pressed", "VScrollBar", _box("text", "", 6, 1))

	# Fields sit on the surface colour, framed by the border.
	for type in ["LineEdit", "TextEdit", "OptionButton", "ItemList"]:
		t.set_stylebox("normal", type, _box("surface", "border", 8, 4))
		t.set_stylebox("focus", type, _box("clear", "label", 8, 4))
		t.set_color("font_color", type, Colours.role("text"))
	t.set_stylebox("panel", "ItemList", _box("surface", "border", 4, 4))
	t.set_stylebox("hover", "OptionButton", _box("raised", "border", 8, 4))
	t.set_stylebox("pressed", "OptionButton", _box("raised", "border", 8, 4))
	t.set_color("font_placeholder_color", "LineEdit", Colours.role("muted"))
	_hud_theme = t
	return t


static var _hud_theme: Theme


static func _variation(t: Theme, name: String, base: String, font: Font, size: int, role: String) -> void:
	t.set_type_variation(name, base)
	if font != null:
		t.set_font("font", name, font)
	t.set_font_size("font_size", name, size)
	t.set_color("font_color", name, Colours.role(role))


## A box in the HUD's chrome: a fill and a 1 px border in colour roles ("" for
## none), the HUD's corner radius, and its padding across and down.
static func _box(fill: String, border: String, across: int, down: int) -> StyleBoxFlat:
	var box := StyleBoxFlat.new()
	box.bg_color = Colours.role(fill)
	if border != "":
		box.set_border_width_all(1)
		box.border_color = Colours.role(border)
	box.set_corner_radius_all(6)
	box.content_margin_left = across
	box.content_margin_right = across
	box.content_margin_top = down
	box.content_margin_bottom = down
	return box


## Applies one Patch's operations, in order.
func apply(ops: Array) -> void:
	_apply_ops(ops)
	if _badged:
		var now := badges()
		if now != _badges_told:
			_badges_told = now
			badges_changed.emit()


## The figures this view puts on cards: address -> { text, role, tip }, from the
## `badge` elements that are in its tree.
func badges() -> Dictionary:
	var found := {}
	_collect_badges(_nodes[0], found)
	return found


func _collect_badges(n: PNode, found: Dictionary) -> void:
	if n.tag == "badge" and n.badge.get("address", "") != "":
		found[n.badge["address"]] = { "text": n.badge.get("text", ""), "role": n.badge.get("role", ""), "tip": n.badge.get("tip", "") }
	for child in n.children:
		_collect_badges(child, found)


## The title bar's rectangle on the screen, or the frame's while it has none.
func bar_rect() -> Rect2:
	return (_bar if _bar != null else root).get_global_rect()


## Whether the content scrolls inside the frame, below the title bar: a panel
## that floats has a rectangle of its own, and content larger than it scrolls.
## A docked panel's edge scrolls instead. The content keeps its controls and
## event bindings when it changes.
func scroll_content(on: bool) -> void:
	var body: Control = _nodes[0].body
	if on == (body.get_parent() == _scroll and _scroll != null):
		return
	if _scroll == null:
		_scroll = ScrollContainer.new()
		_scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_AUTO
		_scroll.vertical_scroll_mode = ScrollContainer.SCROLL_MODE_AUTO
		_scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	var from: Node = body.get_parent()
	from.remove_child(body)
	if on:
		body.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		_scroll.add_child(body)
		_column.add_child(_scroll)
	else:
		_column.remove_child(_scroll)
		body.size_flags_horizontal = Control.SIZE_FILL
		_column.add_child(body)


## The size of the content's room in a frame `outer` big: what is left of it
## inside the frame's margins and below the title bar, in the frame's own unit
## (a canvas unit on the HUD). It holds no zoom and no screen scale.
func room_in(outer: Vector2) -> Vector2:
	var frame := root.get_theme_stylebox("panel").get_minimum_size()
	var bar := _bar.get_combined_minimum_size().y + DEFAULT_GAP if _bar != null else 0.0
	return Vector2(maxf(outer.x - frame.x, 0.0), maxf(outer.y - frame.y - bar, 0.0))


func _apply_ops(ops: Array) -> void:
	for op in ops:
		match op["_tag"]:
			"Create": _create(int(op["id"]), op["tag"])
			"Text": _text(int(op["id"]), op["text"], true)
			"SetText": _text(int(op["id"]), op["text"], false)
			"Prop": _prop(int(op["id"]), op["name"], op["value"])
			"Insert": _insert(int(op["parent"]), int(op["id"]), op["before"])
			"Remove": _remove(int(op["id"]))
			"Listen": _listen(int(op["id"]), op["events"])
	if root != null:
		# The view's frame shows only while something in it draws: a view that
		# is only key bindings, or an empty stack, leaves nothing on screen.
		root.visible = _nodes[0].children.any(_draws)
	patched.emit()


## Whether an element puts something on screen: a container when one of its
## children does or it has a title, any other element when its control shows.
func _draws(n: PNode) -> bool:
	if n.control == null or not n.control.visible:
		return false
	if n.tag in ["stack", "row", "flow", "panel"]:
		return (n.title != null and n.title.visible) or n.children.any(_draws)
	return true


## The chords of this view's `key` elements that listen for `press`, as the
## plugin wrote them. The canvas's keymap binds each one.
func key_chords() -> Array:
	var chords := []
	for id in _nodes:
		var n: PNode = _nodes[id]
		if n.tag == "key" and "press" in n.listens and n.chord != "" and not n.chord in chords:
			chords.append(n.chord)
	return chords


## Fires every `key` element of the chord `chord` that listens for `press`;
## whether one did.
func fire_chord(chord: String) -> bool:
	var fired := false
	for id in _nodes:
		var n: PNode = _nodes[id]
		if n.tag == "key" and n.chord == chord and "press" in n.listens:
			fired = true
			_fire(null, n, "press")
	return fired


## A key pressed while an input of this view has the keyboard. The input sees
## it before the canvas's unhandled-key stage does and keeps some for itself
## (Escape), so the keymap is asked here first (`route`, set by the canvas
## through the plugin host). A key that types a character is the input's own
## unless Ctrl, Alt or Meta is held.
func _key_from_input(input: InputEvent, control: Control) -> void:
	if not (input is InputEventKey and input.pressed and not input.echo):
		return
	if input.unicode != 0 and not (input.ctrl_pressed or input.alt_pressed or input.meta_pressed):
		return
	if route.is_valid() and route.call(input):
		control.accept_event()


## Takes the canvas's terminals: each `terminal` element shows the card of its
## address, from this record.
func set_terminals(terminals: Dictionary) -> void:
	_terminals = terminals
	for id in _nodes:
		if _nodes[id].card != null:
			_sync_card(_nodes[id])


## Drops the view: its container and every Control in it.
func close() -> void:
	for id in _nodes:
		var n: PNode = _nodes[id]
		if n.control != null and is_instance_valid(n.control):
			n.control.free()
	_nodes.clear()
	root = null


# --- operations ------------------------------------------------------------

func _create(id: int, tag: String) -> void:
	var n := PNode.new()
	n.id = id
	n.tag = tag
	_badged = _badged or tag == "badge"
	n.control = call(TAGS[tag]["make"], n, TAGS[tag]) if TAGS.has(tag) else _make_placeholder(tag)
	if n.body == null:
		n.body = n.control
	# A widget draws its parts as they are before any prop arrives.
	if TAGS.get(tag, {}).has("set"):
		call(TAGS[tag]["set"], n)
	_nodes[id] = n


func _text(id: int, text: String, create: bool) -> void:
	var n: PNode = PNode.new() if create else _nodes.get(id)
	if n == null:
		return
	n.id = id
	n.text = text
	_nodes[id] = n
	if n.parent != null:
		_show_text(n.parent)


func _prop(id: int, name: String, value) -> void:
	var n: PNode = _nodes.get(id)
	if n == null or not name in TAGS.get(n.tag, {}).get("props", []):
		return
	_applying = true
	var setter: String = TAGS[n.tag].get("set", "")
	if setter != "":
		n.props[name] = value
		call(setter, n)
		_applying = false
		return
	match name:
		"gap":
			var gap := int(value) if value != null else DEFAULT_GAP
			if n.body is FlowContainer:
				n.body.add_theme_constant_override("h_separation", gap)
				n.body.add_theme_constant_override("v_separation", gap)
			else:
				n.body.add_theme_constant_override("separation", gap)
		"title":
			n.title.text = value if value != null else ""
			n.title.visible = n.title.text != ""
		"role":
			# The colour role of the text. A role the theme lacks leaves the
			# text as it was, so a plugin naming one does not blank a card. A
			# badge's role names its figure's colour, and is not the text's.
			if n.tag == "text":
				var role := str(value) if value != null else ""
				if role != "":
					var colour = _role_colour(role)
					if colour != null:
						n.control.add_theme_color_override("font_color", colour)
			else:
				n.badge["role"] = value if value != null else ""
		"disabled":
			if n.control is LineEdit:
				(n.control as LineEdit).editable = value != true
			elif n.control is TextEdit:
				(n.control as TextEdit).editable = value != true
			else:
				(n.control as Button).disabled = value == true
		"value":
			var text: String = value if value != null else ""
			# The operator's own edit comes back as this prop: leave it, so the caret stays.
			if n.control is TextEdit:
				var area := n.control as TextEdit
				if area.text != text:
					area.text = text
					area.set_caret_line(area.get_line_count() - 1)
			else:
				var edit := n.control as LineEdit
				if edit.text != text:
					edit.text = text
					edit.caret_column = text.length()
		"placeholder":
			var hint: String = value if value != null else ""
			if n.control is TextEdit:
				(n.control as TextEdit).placeholder_text = hint
			else:
				(n.control as LineEdit).placeholder_text = hint
		"options":
			_set_options(n, value if value != null else [])
		"items":
			_set_items(n.control as ItemList, value if value != null else [])
		"selected":
			if n.control is OptionButton:
				var drop := n.control as OptionButton
				n.selected = int(value) if value != null else -1
				drop.select(n.selected if n.selected >= 0 and n.selected < drop.item_count else -1)
			else:
				var list := n.control as ItemList
				list.deselect_all()
				if value != null and int(value) >= 0 and int(value) < list.item_count:
					list.select(int(value))
		"address":
			if n.tag == "badge":
				n.badge["address"] = value if value != null else ""
			else:
				n.card.address = value if value != null else ""
				_sync_card(n)
		"text", "role", "tip":
			n.badge[name] = value if value != null else ""
		"width", "height":
			n.units[0 if name == "width" else 1] = maxf(float(value) if value != null else 100.0, 1.0)
			n.control.custom_minimum_size = n.units
			n.control.queue_redraw()
		"shapes":
			n.shapes = value if value != null else []
			n.control.queue_redraw()
		"chord":
			n.chord = value if value != null else ""
		"autofocus":
			n.autofocus = value == true
		"keys":
			_set_keys(n, value)
			_focus_later(n)
	_applying = false


func _insert(parent_id: int, id: int, before) -> void:
	var parent: PNode = _nodes.get(parent_id)
	var n: PNode = _nodes.get(id)
	if parent == null or n == null or id == 0:
		return
	_detach(n)
	n.parent = parent
	var at := parent.children.size()
	if before != null:
		var found := parent.children.find(_nodes.get(int(before)))
		if found >= 0:
			at = found
	parent.children.insert(at, n)
	_sync(parent)
	_focus_later(n)


func _remove(id: int) -> void:
	var n: PNode = _nodes.get(id)
	if n == null or id == 0:
		return
	_detach(n)
	_drop(n)


func _listen(id: int, events: Array) -> void:
	var n: PNode = _nodes.get(id)
	if n != null:
		n.listens = events.duplicate()
		if n.tag == "line":
			n.control.mouse_default_cursor_shape = Control.CURSOR_POINTING_HAND if "click" in events else Control.CURSOR_ARROW


# --- the tree --------------------------------------------------------------

## Takes `n` out of its parent, if it has one.
func _detach(n: PNode) -> void:
	var parent := n.parent
	if parent == null:
		return
	parent.children.erase(n)
	n.parent = null
	if n.control != null and n.control.get_parent() != null:
		n.control.get_parent().remove_child(n.control)
	_sync(parent)


## Gives an input the keyboard once it is in the tree, when it asked for it.
func _focus_later(n: PNode) -> void:
	if n.autofocus and n.control != null:
		_grab.call_deferred(n)


func _grab(n: PNode) -> void:
	if n.autofocus and is_instance_valid(n.control) and n.control.is_inside_tree() and n.control.is_visible_in_tree():
		n.control.grab_focus()


## Forgets `n` and its subtree, freeing their Controls.
func _drop(n: PNode) -> void:
	for child in n.children.duplicate():
		_drop(child)
	_nodes.erase(n.id)
	if n.control != null:
		n.control.free()


## Brings a parent's Controls, or its text, into line with its children.
func _sync(parent: PNode) -> void:
	if parent.shows_text:
		_show_text(parent)
		return
	var at := 0
	for child in parent.children:
		if child.control == null:
			continue
		if child.control.get_parent() != parent.body:
			parent.body.add_child(child.control)
		parent.body.move_child(child.control, at)
		at += 1


func _show_text(n: PNode) -> void:
	var parts := PackedStringArray()
	for child in n.children:
		if child.control == null:
			parts.append(child.text)
	n.control.text = "".join(parts)


# --- Controls by tag -------------------------------------------------------

func _make_box(_n: PNode, spec: Dictionary) -> Control:
	return VBoxContainer.new() if spec["vertical"] else HBoxContainer.new()


## A `flow` lines its children up left to right and wraps them where the width
## runs out. It wraps only when it is given a width, so it and the view that
## holds it take the width their containers give: in a slot of several views
## (`hud.bottom`), the rest of the bar beside the others.
func _make_flow(_n: PNode, _spec: Dictionary) -> Control:
	root.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var flow := HFlowContainer.new()
	flow.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	return flow


func _make_label(n: PNode, _spec: Dictionary) -> Control:
	n.shows_text = true
	var label := Label.new()
	_wrap(label)
	return label


func _make_button(n: PNode, _spec: Dictionary) -> Control:
	n.shows_text = true
	var button := Button.new()
	button.pressed.connect(func(): _fire(null, n, "click"))
	_wrap(button)
	return button


## A text or a button wraps and takes its container's width while the view
## `wraps`, and keeps its own width otherwise. A select cannot wrap: it takes
## the width and cuts its text, where elsewhere it is as wide as its longest
## option.
func _wrap(control: Control) -> void:
	if control.has_meta("command"):
		return
	var wraps := width == Width.LIST or (width == Width.TEXT and control is Label)
	control.size_flags_horizontal = Control.SIZE_EXPAND_FILL if wraps else Control.SIZE_FILL
	if wraps and control is Label:
		root.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	if control is OptionButton:
		(control as OptionButton).fit_to_longest_item = not wraps
		(control as OptionButton).clip_text = wraps
		return
	control.set("autowrap_mode", TextServer.AUTOWRAP_WORD_SMART if wraps else TextServer.AUTOWRAP_OFF)
	if control is Button:
		# A wrapped button is a row of a list: it reads from the left.
		(control as Button).alignment = HORIZONTAL_ALIGNMENT_LEFT if wraps else HORIZONTAL_ALIGNMENT_CENTER


## A button given `keys` is a command cell: framed, COMMAND_WIDTH wide, its
## keys in the figure face before its text, which is cut with an ellipsis.
## `keys` may be empty: a command no key runs. Null makes it a plain button.
func _set_keys(n: PNode, value) -> void:
	var button := n.control as Button
	var key: Label = n.parts.get("keys")
	if value == null:
		button.remove_meta("command")
		button.theme_type_variation = ""
		button.custom_minimum_size.x = 0.0
		button.clip_text = false
		for state in ["normal", "focus", "disabled", "hover", "pressed"]:
			button.remove_theme_stylebox_override(state)
		if key != null:
			key.free()
			n.parts.erase("keys")
		_wrap(button)
		return
	if key == null:
		key = Label.new()
		key.theme_type_variation = "HudFigureMuted"
		key.mouse_filter = Control.MOUSE_FILTER_IGNORE
		key.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
		key.set_anchors_and_offsets_preset(Control.PRESET_LEFT_WIDE)
		button.add_child(key)
		n.parts["keys"] = key
	button.set_meta("command", true)
	button.theme_type_variation = "HudCommand"
	button.size_flags_horizontal = Control.SIZE_FILL
	button.alignment = HORIZONTAL_ALIGNMENT_LEFT
	button.autowrap_mode = TextServer.AUTOWRAP_OFF
	button.clip_text = true
	button.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
	button.custom_minimum_size.x = COMMAND_WIDTH
	key.text = str(value)
	key.offset_left = COMMAND_ACROSS
	# The text starts past the keys: each state's box keeps its look and
	# gains the keys' width on its left.
	var width := Fonts.ui().get_string_size(key.text, HORIZONTAL_ALIGNMENT_LEFT, -1, Fonts.FIGURE).x
	var left: float = COMMAND_ACROSS + (ceilf(width) + 8.0 if key.text != "" else 0.0)
	for state in ["normal", "focus", "disabled", "hover", "pressed"]:
		var box := hud_theme().get_stylebox(state, "HudCommand").duplicate() as StyleBoxFlat
		box.content_margin_left = left
		button.add_theme_stylebox_override(state, box)


## A titled section: its heading (hidden while it is empty) above its children.
## It draws no frame of its own: the view it stands in is the HUD's panel.
func _make_panel(n: PNode, _spec: Dictionary) -> Control:
	var outer := VBoxContainer.new()
	outer.add_theme_constant_override("separation", 8)
	n.title = Label.new()
	n.title.visible = false
	n.title.theme_type_variation = "HudTitle"
	outer.add_child(n.title)
	n.body = VBoxContainer.new()
	outer.add_child(n.body)
	return outer


func _make_input(n: PNode, _spec: Dictionary) -> Control:
	var edit := LineEdit.new()
	edit.custom_minimum_size.x = 160
	edit.gui_input.connect(_key_from_input.bind(edit))
	edit.text_changed.connect(_fire.bind(n, "change", "value"))
	edit.text_submitted.connect(_fire.bind(n, "submit", "value"))
	return edit


## Several lines of text. `change` carries the whole text; Enter adds a line.
func _make_textarea(n: PNode, _spec: Dictionary) -> Control:
	var area := TextEdit.new()
	n.units = Vector2(160, 72)
	area.custom_minimum_size = n.units
	area.wrap_mode = TextEdit.LINE_WRAPPING_BOUNDARY
	area.gui_input.connect(_key_from_input.bind(area))
	area.text_changed.connect(func(): _fire(area.text, n, "change", "value"))
	return area


func _make_select(n: PNode, _spec: Dictionary) -> Control:
	var drop := OptionButton.new()
	drop.item_selected.connect(_fire.bind(n, "select", "index"))
	_wrap(drop)
	return drop


func _make_list(n: PNode, _spec: Dictionary) -> Control:
	var list := ItemList.new()
	list.auto_height = true
	list.item_selected.connect(_fire.bind(n, "select", "index"))
	return list


## The card of an hc terminal, in a Control that is as big as the card's frame.
## Its record comes from `set_terminals`; with none, the card is as the floor
## draws a terminal it has no record of.
func _make_terminal(n: PNode, _spec: Dictionary) -> Control:
	var slot := Control.new()
	slot.mouse_filter = Control.MOUSE_FILTER_IGNORE
	n.card = CardScript.new()
	slot.add_child(n.card)
	slot.custom_minimum_size = n.card.frame_size()
	# The card's frame changes as its record and screen come and go.
	n.card.draw.connect(_fit_slot.bind(n))
	return slot


## A rectangle drawing. Its `shapes` are in `units`; the drawing is as big as
## the control is, so a press reports where it is in the same units.
class Drawing extends Control:
	var node: PNode

	func _get_tooltip(at: Vector2) -> String:
		var point := at * node.units / size
		for i in range(node.shapes.size() - 1, -1, -1):
			var shape: Dictionary = node.shapes[i]
			if shape.has("tip") and Rect2(shape.x, shape.y, shape.w, shape.h).has_point(point):
				return shape.tip
		return ""


## `chip`: its text in a frame, both in its role's colour.
func _make_chip(n: PNode, _spec: Dictionary) -> Control:
	n.shows_text = true
	var chip := Label.new()
	chip.theme_type_variation = "HudChip"
	chip.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	chip.mouse_filter = Control.MOUSE_FILTER_PASS
	return chip


func _set_chip(n: PNode) -> void:
	var chip := n.control as Label
	var role = n.props.get("role")
	if _role_colour(role) == null:
		chip.remove_theme_color_override("font_color")
		chip.remove_theme_stylebox_override("normal")
	else:
		chip.add_theme_color_override("font_color", Colours.role(role))
		chip.add_theme_stylebox_override("normal", _box("clear", role, CHIP_ACROSS, CHIP_DOWN))
	chip.tooltip_text = _string(n.props.get("tip"))


## `meter`: its label above a track, its figure beside the track.
func _make_meter(n: PNode, _spec: Dictionary) -> Control:
	var meter := VBoxContainer.new()
	meter.add_theme_constant_override("separation", 2)
	meter.mouse_filter = Control.MOUSE_FILTER_PASS
	var label := Label.new()
	label.theme_type_variation = "HudLabel"
	meter.add_child(label)
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 8)
	row.mouse_filter = Control.MOUSE_FILTER_IGNORE
	meter.add_child(row)
	var track := Track.new()
	track.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	row.add_child(track)
	var figure := Label.new()
	figure.theme_type_variation = "HudFigure"
	row.add_child(figure)
	n.parts = { "label": label, "track": track, "figure": figure }
	return meter


func _set_meter(n: PNode) -> void:
	var label: Label = n.parts["label"]
	label.text = _string(n.props.get("label"))
	label.visible = label.text != ""
	var figure: Label = n.parts["figure"]
	figure.text = _string(n.props.get("figure"))
	var track: Track = n.parts["track"]
	track.custom_minimum_size = METER_WIDE if n.props.get("wide") == true else METER_TRACK
	track.back = Colours.role("surface")
	var value = n.props.get("value")
	track.fraction = clampf(float(value), 0.0, 1.0) if value != null else 0.0
	var colour = _role_colour(n.props.get("role"))
	track.fill = colour if colour != null else Colours.role(meter_role(track.fraction))
	# A reading that cannot be had: an empty track, and the figure says why.
	if value == null:
		figure.add_theme_color_override("font_color", Colours.role("muted"))
	else:
		figure.remove_theme_color_override("font_color")
	track.queue_redraw()
	n.control.tooltip_text = _string(n.props.get("tip"))


## The status role a meter's fill wears at `fraction` when its plugin names
## none: calm, then working, then blocked as it fills.
static func meter_role(fraction: float) -> String:
	if fraction >= METER_BLOCKED:
		return "status_blocked"
	if fraction >= METER_WORKING:
		return "status_working"
	return "status_done"


## `dot`: a status as a coloured dot.
func _make_dot(n: PNode, _spec: Dictionary) -> Control:
	var dot := Dot.new()
	dot.mouse_filter = Control.MOUSE_FILTER_PASS
	n.parts = { "dot": dot }
	return dot


func _set_dot(n: PNode) -> void:
	_colour_dot(n.parts["dot"], n.props.get("role"))
	n.control.tooltip_text = _string(n.props.get("tip"))


## A list row's subject takes the room between the other parts. It can wrap
## when the reader needs the whole subject.
func _make_line(n: PNode, _spec: Dictionary) -> Control:
	var line := PanelContainer.new()
	line.theme_type_variation = "HudLine"
	line.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	line.gui_input.connect(_press_line.bind(n))
	line.mouse_entered.connect(func(): if "click" in n.listens: line.theme_type_variation = "HudLineHover")
	line.mouse_exited.connect(func(): line.theme_type_variation = "HudLine")
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 8)
	row.mouse_filter = Control.MOUSE_FILTER_IGNORE
	line.add_child(row)
	var mark := Dot.new()
	mark.mouse_filter = Control.MOUSE_FILTER_IGNORE
	row.add_child(mark)
	n.parts = { "mark": mark }
	for part in ["lead", "word", "text", "detail", "figure"]:
		var label := Label.new()
		label.theme_type_variation = "HudFigureMuted" if part in ["lead", "detail", "figure"] else ""
		row.add_child(label)
		n.parts[part] = label
	var text: Label = n.parts["text"]
	text.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	text.clip_text = true
	text.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
	return line


func _set_line(n: PNode) -> void:
	var mark: Dot = n.parts["mark"]
	mark.visible = _string(n.props.get("mark")) != ""
	_colour_dot(mark, n.props.get("mark"))
	for part in ["lead", "word", "text", "detail", "figure"]:
		var label: Label = n.parts[part]
		label.text = _string(n.props.get(part))
		label.visible = label.text != ""
	var subject: Label = n.parts["text"]
	var wrap: bool = n.props.get("wrap") == true
	subject.clip_text = not wrap
	subject.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART if wrap else TextServer.AUTOWRAP_OFF
	subject.text_overrun_behavior = TextServer.OVERRUN_NO_TRIMMING if wrap else TextServer.OVERRUN_TRIM_ELLIPSIS
	var colour = _role_colour(n.props.get("role"))
	if colour == null:
		n.parts["word"].remove_theme_color_override("font_color")
	else:
		n.parts["word"].add_theme_color_override("font_color", colour)
	n.control.tooltip_text = _string(n.props.get("tip"))


func _press_line(input: InputEvent, n: PNode) -> void:
	if input is InputEventMouseButton and not input.pressed and input.button_index == MOUSE_BUTTON_LEFT:
		_fire(null, n, "click")


func _colour_dot(dot: Dot, role) -> void:
	var colour = _role_colour(role)
	dot.colour = colour if colour != null else Colours.role("muted")
	dot.queue_redraw()


static func _string(value) -> String:
	return str(value) if value != null else ""


## The title bar of a panel: its title over a hairline, the Move to button and,
## for a closable panel, the close button. A press on the title starts a drag,
## which the HUD core follows.
class TitleBar extends PanelContainer:
	signal grabbed(at: Vector2)
	signal move_to_pressed(at: Vector2)
	signal close_pressed

	func _init(title: String, closable: bool) -> void:
		theme_type_variation = "HudTitleBar"
		mouse_filter = Control.MOUSE_FILTER_STOP
		mouse_default_cursor_shape = Control.CURSOR_MOVE
		var row := HBoxContainer.new()
		row.mouse_filter = Control.MOUSE_FILTER_IGNORE
		var label := Label.new()
		label.text = title
		label.theme_type_variation = "HudLabel"
		label.mouse_filter = Control.MOUSE_FILTER_IGNORE
		label.clip_text = true
		label.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
		label.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		row.add_child(label)
		var move := _button("Move to")
		move.name = "MoveTo"
		move.pressed.connect(func(): move_to_pressed.emit(move.get_global_rect().position + Vector2(0.0, move.size.y)))
		row.add_child(move)
		if closable:
			var close := _button("×")
			close.name = "Close"
			close.pressed.connect(func(): close_pressed.emit())
			row.add_child(close)
		add_child(row)

	## A quiet button that never takes the keyboard: the panel's own controls
	## and the keymap keep it.
	static func _button(text: String) -> Button:
		var button := Button.new()
		button.text = text
		button.theme_type_variation = "HudTitleButton"
		button.focus_mode = Control.FOCUS_NONE
		button.mouse_default_cursor_shape = Control.CURSOR_ARROW
		return button

	func _gui_input(event: InputEvent) -> void:
		if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT and event.pressed:
			grabbed.emit(get_global_transform() * event.position)
			accept_event()


## A meter's track: `back` across, `fill` from the left for `fraction` of it.
class Track extends Control:
	var fraction := 0.0
	var fill: Color
	var back: Color

	func _init() -> void:
		mouse_filter = Control.MOUSE_FILTER_IGNORE

	func _draw() -> void:
		draw_rect(Rect2(Vector2.ZERO, size), back)
		if fraction > 0.0:
			draw_rect(Rect2(Vector2.ZERO, Vector2(size.x * fraction, size.y)), fill)


## A status dot, centred in its box.
class Dot extends Control:
	var colour: Color

	func _init() -> void:
		custom_minimum_size = Vector2.ONE * (DOT_RADIUS * 2.0 + 2.0)
		size_flags_vertical = Control.SIZE_SHRINK_CENTER

	func _draw() -> void:
		draw_circle(size * 0.5, DOT_RADIUS, colour)


func _make_shapes(n: PNode, _spec: Dictionary) -> Control:
	var area := Drawing.new()
	area.node = n
	area.clip_contents = true
	area.custom_minimum_size = n.units
	area.draw.connect(_draw_shapes.bind(n, area))
	area.gui_input.connect(_press_shapes.bind(n, area))
	return area


## A key binding: no drawing, no size, and nothing under the pointer.
func _make_key(_n: PNode, _spec: Dictionary) -> Control:
	var none := Control.new()
	none.visible = false
	none.mouse_filter = Control.MOUSE_FILTER_IGNORE
	return none


func _draw_shapes(n: PNode, area: Control) -> void:
	var scale := area.size / n.units
	for shape in n.shapes:
		match shape.get("_tag"):
			"Rect":
				var rect := Rect2(float(shape["x"]) * scale.x, float(shape["y"]) * scale.y, float(shape["w"]) * scale.x, float(shape["h"]) * scale.y)
				var fill = _role_colour(shape.get("fill"))
				if fill != null:
					area.draw_rect(rect, fill)
				var stroke = _role_colour(shape.get("stroke"))
				if stroke != null:
					area.draw_rect(rect, stroke, false, 1.0)
			"Polyline":
				var colour = _role_colour(shape.get("stroke"))
				var points := PackedVector2Array()
				for point in shape.get("points", []):
					points.append(Vector2(float(point[0]) * scale.x, float(point[1]) * scale.y))
				if colour != null and points.size() >= 2:
					area.draw_polyline(points, colour, float(shape.get("width", 1.0)))
			"Text":
				var colour = _role_colour(shape.get("fill"))
				if colour != null:
					_draw_text(area, shape, scale, colour)


## One line of a `Text` shape: `x` and `y` are the top of its box.
func _draw_text(area: Control, shape: Dictionary, scale: Vector2, colour: Color) -> void:
	var font := Fonts.ui()
	var px := maxi(1, roundi(float(shape.get("size", 12.0)) * scale.y))
	var text := str(shape.get("text", ""))
	var width := font.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, px).x
	var x := float(shape["x"]) * scale.x
	match shape.get("align", "left"):
		"center": x -= width * 0.5
		"right": x -= width
	area.draw_string(font, Vector2(x, float(shape["y"]) * scale.y + font.get_ascent(px)), text, HORIZONTAL_ALIGNMENT_LEFT, -1, px, colour)


## The colour of a theme role, or null for a missing or unknown one: a plugin
## names roles, and a theme without one draws nothing.
func _role_colour(role) -> Variant:
	if typeof(role) != TYPE_STRING:
		return null
	if _roles.is_empty():
		for name in Colours.roles():
			_roles[name] = true
	return Colours.role(role) if _roles.has(role) else null


func _press_shapes(input: InputEvent, n: PNode, area: Control) -> void:
	if not (input is InputEventMouseButton and input.pressed and input.button_index == MOUSE_BUTTON_LEFT):
		return
	if _applying or not "press" in n.listens:
		return
	var at: Vector2 = input.position * n.units / area.size
	event.emit(view, n.id, "press", { "x": at.x, "y": at.y })


## A patch may replace options without resending an unchanged selection.
func _set_options(n: PNode, options: Array) -> void:
	var drop := n.control as OptionButton
	drop.clear()
	for label in options:
		drop.add_item(str(label))
	drop.select(n.selected if n.selected >= 0 and n.selected < drop.item_count else -1)


func _set_items(list: ItemList, items: Array) -> void:
	list.clear()
	for label in items:
		list.add_item(str(label))


## Gives a `terminal` element's card the record of its address, and the
## terminal's screen when the card has a record to attach to.
func _sync_card(n: PNode) -> void:
	var record: Dictionary = _terminals.get(n.card.address, {})
	n.card.set_record(record)
	if record.is_empty():
		n.card.go_dark()
	else:
		n.card.go_live(n.card.font_size)
		n.card.present(n.card.font_size, 1.0, 1.0, true)
	_fit_slot(n)


func _fit_slot(n: PNode) -> void:
	n.control.custom_minimum_size = n.card.frame_size()


## What a tag the canvas does not know draws as: the view still shows, with
## the missing tag in sight for the plugin's author.
func _make_placeholder(tag: String) -> Control:
	var label := Label.new()
	label.text = "unknown element <%s>" % tag
	label.add_theme_color_override("font_color", Colours.role("error"))
	return label


## Sends an event the operator caused. `field` names the one payload field
## `value` fills ("" for an event with no payload); the Schema the plugin host
## decodes it with is the vocabulary's for that tag's event. The `bind` of a
## control's signal appends its arguments after `n`, `name` and `field`.
func _fire(value, n: PNode, name: String, field := "") -> void:
	if _applying or not name in n.listens:
		return
	event.emit(view, n.id, name, { field: value } if field != "" else {})
