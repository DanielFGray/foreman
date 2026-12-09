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
## It touches no socket, so it runs headless in a test, and it tells the world
## only through `event`.
extends RefCounted

const Colours := preload("res://src/theme.gd")

## Emitted when the operator triggers an event a node listens for. The plugin
## host receives it as an `Event` call.
signal event(view: String, node: int, name: String, payload: Dictionary)

## What each tag of the plugin vocabulary draws as, and the props it answers.
## A tag the table lacks is drawn as an error placeholder.
const TAGS := {
	"stack": { "make": "_make_box", "vertical": true, "props": ["gap"] },
	"row": { "make": "_make_box", "vertical": false, "props": ["gap"] },
	"text": { "make": "_make_label", "props": [] },
	"button": { "make": "_make_button", "props": ["disabled"] },
}

const DEFAULT_GAP := 4

var view := ""
var slot := ""
## The Control that goes in the slot: node 0's.
var root: Control

var _nodes := {}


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


func _init(view_id: String, slot_name: String) -> void:
	view = view_id
	slot = slot_name
	var panel := PanelContainer.new()
	var style := StyleBoxFlat.new()
	style.bg_color = Colours.role("panel")
	style.set_content_margin_all(10)
	style.set_corner_radius_all(6)
	panel.add_theme_stylebox_override("panel", style)
	var body := VBoxContainer.new()
	panel.add_child(body)
	var container := PNode.new()
	container.tag = "container"
	container.control = panel
	container.body = body
	_nodes[0] = container
	root = panel


## Applies one Patch's operations, in order.
func apply(ops: Array) -> void:
	for op in ops:
		match op["_tag"]:
			"Create": _create(int(op["id"]), op["tag"])
			"Text": _text(int(op["id"]), op["text"], true)
			"SetText": _text(int(op["id"]), op["text"], false)
			"Prop": _prop(int(op["id"]), op["name"], op["value"])
			"Insert": _insert(int(op["parent"]), int(op["id"]), op["before"])
			"Remove": _remove(int(op["id"]))
			"Listen": _listen(int(op["id"]), op["events"])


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
	n.control = call(TAGS[tag]["make"], n, TAGS[tag]) if TAGS.has(tag) else _make_placeholder(tag)
	n.body = n.control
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
	match name:
		"gap":
			n.control.add_theme_constant_override("separation", int(value) if value != null else DEFAULT_GAP)
		"disabled":
			(n.control as Button).disabled = value == true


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


func _make_label(n: PNode, _spec: Dictionary) -> Control:
	n.shows_text = true
	var label := Label.new()
	label.add_theme_color_override("font_color", Colours.role("text"))
	return label


func _make_button(n: PNode, _spec: Dictionary) -> Control:
	n.shows_text = true
	var button := Button.new()
	button.pressed.connect(_fire.bind(n, "click"))
	return button


## What a tag the canvas does not know draws as: the view still shows, with
## the missing tag in sight for the plugin's author.
func _make_placeholder(tag: String) -> Control:
	var label := Label.new()
	label.text = "unknown element <%s>" % tag
	label.add_theme_color_override("font_color", Colours.role("error"))
	return label


func _fire(n: PNode, name: String) -> void:
	if name in n.listens:
		event.emit(view, n.id, name, {})
