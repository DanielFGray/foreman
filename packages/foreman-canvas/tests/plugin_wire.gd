## The canvas side of tools/plugin-wire.ts: the real canvas scene, headless,
## with a stub terminal feed, talking to the fake plugin host that
## `--plugins-url=` names. Once the first patch has built a button, it clicks
## it, once. plugin-wire.ts ends the process when its scenario is over;
## TIMEOUT is a backstop.
extends SceneTree

const TIMEOUT := 30.0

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
		var button := _button_in(view.root)
		if button != null:
			_clicked = true
			button.pressed.emit()
	return false


func _button_in(node: Node) -> Button:
	if node is Button:
		return node
	for child in node.get_children():
		var found := _button_in(child)
		if found != null:
			return found
	return null


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
