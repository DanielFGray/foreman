## The canvas side of tools/plugin-wire.ts: the real canvas scene, headless,
## with a stub terminal feed, talking to the fake plugin host that
## `--plugins-url=` names. Once the first patch has built nodes that listen,
## it operates each control once, in node order: a click, a typed text and its
## Enter, a chosen row. plugin-wire.ts ends the process when its scenario is
## over; TIMEOUT is a backstop.
extends SceneTree

const TIMEOUT := 30.0
## What the operator types into an input, and the row they choose.
const TYPED := "term-2"
const CHOSEN := 1

var _canvas: Node
var _clicked := false


func _init() -> void:
	_canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = _canvas.get_node("Feed")
	_canvas.remove_child(real)
	real.free()
	_canvas.add_child(stub)
	root.add_child(_canvas)
	await create_timer(TIMEOUT).timeout
	printerr("plugin_wire.gd: the scenario did not end within %d s" % TIMEOUT)
	quit(1)


func _process(_delta: float) -> bool:
	if _clicked:
		return false
	for view in _canvas.plugins.views.values():
		# The operator, once, on each event a node listens for, in node order.
		var ids: Array = view._nodes.keys()
		ids.sort()
		for id in ids:
			var n = view._nodes[id]
			for name in n.listens:
				_clicked = true
				_operate(n, name)
	return false


## What the operator does to `n`'s control to cause `event`: the same as
## tools/plugin-wire.ts's stand-in for the herdr floor sends.
func _operate(n, name: String) -> void:
	match name:
		"click":
			if n.control is Button:
				(n.control as Button).pressed.emit()
			else:
				# A line is a row the pointer releases over.
				var release := InputEventMouseButton.new()
				release.button_index = MOUSE_BUTTON_LEFT
				n.control.gui_input.emit(release)
		"change":
			if n.control is TextEdit:
				(n.control as TextEdit).text = TYPED
				(n.control as TextEdit).text_changed.emit()
			else:
				(n.control as LineEdit).text = TYPED
				(n.control as LineEdit).text_changed.emit(TYPED)
		"submit":
			(n.control as LineEdit).text_submitted.emit(TYPED)
		"select":
			if n.control is OptionButton:
				(n.control as OptionButton).item_selected.emit(CHOSEN)
			else:
				(n.control as ItemList).item_selected.emit(CHOSEN)


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
