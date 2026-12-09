## Checks Layout's cell metrics against the godotty in addons/: a Terminal of
## Layout.term_size(grid, FONT_SIZE) at FONT_SIZE, and of Layout.term_px(grid, font) at
## every font in Layout.CELLS, must report exactly that grid to the program
## inside. Needs a display (scripts/test runs it under xvfb-run) and the addon.
extends SceneTree

const Layout := preload("res://src/layout.gd")
const GRIDS := [Vector2i(80, 24), Vector2i(150, 56), Vector2i(200, 120), Vector2i(37, 9)]
const FONT_GRID := Vector2i(37, 9)


func _init() -> void:
	if not ClassDB.class_exists("Terminal"):
		printerr("godotty is not loaded; run scripts/fetch-godotty")
		quit(1)
		return
	var dir := OS.get_user_data_dir().path_join("probe")
	DirAccess.make_dir_recursive_absolute(dir)
	# Each case: the grid wanted, the font, and the Terminal's size in pixels.
	var cases := []
	for grid in GRIDS:
		cases.append([grid, Layout.FONT_SIZE, Layout.term_size(grid, Layout.FONT_SIZE)])
	for font in Layout.fonts():
		cases.append([FONT_GRID, font, Layout.term_px(FONT_GRID, font)])
	# One viewport holds them all, so the grids are not clipped by the window.
	var holder := SubViewport.new()
	holder.size = Vector2i(4096, 4096)
	root.add_child(holder)
	for i in cases.size():
		var script := dir.path_join("size%d.sh" % i)
		var f := FileAccess.open(script, FileAccess.WRITE)
		f.store_string("#!/bin/sh\nstty size > '%s/size%d'\nsleep 5\n" % [dir, i])
		f.close()
		OS.execute("chmod", PackedStringArray(["+x", script]))
		var t: Control = ClassDB.instantiate("Terminal")
		t.font_size = cases[i][1]
		t.login_shell = false
		t.shell = script
		t.size = cases[i][2]
		holder.add_child(t)
	await create_timer(3.0).timeout
	var failed := 0
	for i in cases.size():
		var got := FileAccess.get_file_as_string(dir.path_join("size%d" % i)).strip_edges()
		var want := "%d %d" % [cases[i][0].y, cases[i][0].x]
		if got != want:
			failed += 1
			printerr("FAIL grid %s at font %d: Terminal reported '%s'" % [cases[i][0], cases[i][1], got])
	print("probe: %d terminals, %d failed" % [cases.size(), failed])
	quit(1 if failed > 0 else 0)
