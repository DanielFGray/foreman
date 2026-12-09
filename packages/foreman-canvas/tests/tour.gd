## Screenshots of the canvas against the live hc server, for a reader to
## check by eye: everything, one lot close up, and one card with the CRT look.
## Run under a display: xvfb-run godot --path . --script res://tests/tour.gd -- <out dir>
extends SceneTree

func shot(name: String) -> void:
	var out: String = OS.get_cmdline_user_args()[0] if OS.get_cmdline_user_args().size() > 0 else OS.get_user_data_dir()
	root.get_texture().get_image().save_png(out.path_join(name + ".png"))


func _init() -> void:
	root.size = Vector2i(1600, 1000)
	var canvas = load("res://src/canvas.tscn").instantiate()
	root.add_child(canvas)
	await create_timer(2.0).timeout
	shot("1-all")
	var lot = canvas.lot_rects[0]["rect"]
	canvas.fit(lot)
	await create_timer(3.0).timeout
	shot("2-lot")
	var first = canvas.places.keys()[0]
	canvas.fit(canvas.places[first])
	await create_timer(3.0).timeout
	shot("3-card")
	canvas._on_key(_key(KEY_C))
	await create_timer(1.0).timeout
	shot("4-crt")
	quit()


func _key(code: Key) -> InputEventKey:
	var e := InputEventKey.new()
	e.keycode = code
	e.pressed = true
	return e
