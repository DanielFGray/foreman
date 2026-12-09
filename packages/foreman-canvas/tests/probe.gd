## Checks Layout's cell metrics against the godotty in addons/: a Terminal of
## Layout.term_size(grid) must report exactly that grid to the program inside.
## Needs a display (scripts/test runs it under xvfb-run) and the addon.
extends SceneTree

const Layout := preload("res://src/layout.gd")
const GRIDS := [Vector2i(80, 24), Vector2i(150, 56), Vector2i(200, 120), Vector2i(37, 9)]


func _init() -> void:
	if not ClassDB.class_exists("Terminal"):
		printerr("godotty is not loaded; run scripts/fetch-godotty")
		quit(1)
		return
	var dir := OS.get_user_data_dir().path_join("probe")
	DirAccess.make_dir_recursive_absolute(dir)
	for i in GRIDS.size():
		var script := dir.path_join("size%d.sh" % i)
		var f := FileAccess.open(script, FileAccess.WRITE)
		f.store_string("#!/bin/sh\nstty size > '%s/size%d'\nsleep 5\n" % [dir, i])
		f.close()
		OS.execute("chmod", PackedStringArray(["+x", script]))
		var t: Control = ClassDB.instantiate("Terminal")
		t.font_size = Layout.FONT_SIZE
		t.login_shell = false
		t.shell = script
		t.size = Layout.term_size(GRIDS[i])
		root.add_child(t)
	await create_timer(2.0).timeout
	var failed := 0
	for i in GRIDS.size():
		var got := FileAccess.get_file_as_string(dir.path_join("size%d" % i)).strip_edges()
		var want := "%d %d" % [GRIDS[i].y, GRIDS[i].x]
		if got != want:
			failed += 1
			printerr("FAIL grid %s: Terminal reported '%s'" % [GRIDS[i], got])
	print("probe: %d grids, %d failed" % [GRIDS.size(), failed])
	quit(1 if failed > 0 else 0)
