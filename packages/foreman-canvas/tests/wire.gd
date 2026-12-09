## The canvas side of tools/wire.ts: the real canvas scene, headless, with a
## stub terminal feed, talking to the fake UI server that `--url=` names
## (`ui_client.gd` reads it). wire.ts ends the process when its scenario is
## over; TIMEOUT is a backstop.
extends SceneTree

const TIMEOUT := 30.0


func _init() -> void:
	var canvas = load("res://src/canvas.tscn").instantiate()
	var stub := Node.new()
	stub.set_script(_stub_feed())
	stub.name = "Feed"
	var real: Node = canvas.get_node("Feed")
	canvas.remove_child(real)
	real.free()
	canvas.add_child(stub)
	root.add_child(canvas)
	await create_timer(TIMEOUT).timeout
	printerr("wire.gd: the scenario did not end within %d s" % TIMEOUT)
	quit(1)


func _stub_feed() -> GDScript:
	var s := GDScript.new()
	s.source_code = "extends Node\nsignal changed(terminals: Dictionary)\nsignal down(reason: String)\nvar terminals := {}\n"
	s.reload()
	return s
