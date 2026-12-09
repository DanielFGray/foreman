## Plain tests for the canvas's pure modules. Run: scripts/test
extends SceneTree

const Terminals := preload("res://src/terminals.gd")
const Layout := preload("res://src/layout.gd")
const Lod := preload("res://src/lod.gd")

var failures := 0
var count := 0


func check(name: String, ok: bool, detail = "") -> void:
	count += 1
	if not ok:
		failures += 1
		printerr("FAIL ", name, "  ", detail)


func _init() -> void:
	parse_tests()
	fold_tests()
	layout_tests()
	lod_tests()
	print("%d checks, %d failed" % [count, failures])
	quit(1 if failures > 0 else 0)


## Every script compiles, including the ones only the running canvas loads.
func parse_tests() -> void:
	for file in DirAccess.get_files_at("res://src"):
		if file.ends_with(".gd"):
			var script: GDScript = load("res://src/" + file)
			check("parses " + file, script != null and script.can_instantiate())


func line(type: String, address: String, data: Dictionary) -> String:
	return JSON.stringify({ "jsonrpc": "2.0", "method": "event", "params": { "type": type, "terminal": address, "data": data, "seq": 1 } })


func fold_tests() -> void:
	var snap := JSON.stringify({ "seq": 1, "terminals": [
		{ "address": "t1", "cols": 150, "rows": 56, "cwd": "/w/budget", "labels": { "where": "budget / 1" } },
		{ "address": "t2", "cols": 80, "rows": 24, "cwd": "/w/other/" },
	] })
	var t := Terminals.fold({}, snap)
	check("snapshot keys", t.keys().size() == 2 and t.has("t1") and t.has("t2"), t)
	check("project from where", Terminals.project_of(t["t1"]) == "budget")
	check("project from cwd", Terminals.project_of(t["t2"]) == "other")
	check("grid", Terminals.grid_of(t["t1"]) == Vector2i(150, 56))

	var t2 := Terminals.fold(t, line("created", "t3", { "address": "t3", "cols": 100, "rows": 30 }))
	check("created adds", t2.has("t3") and not t.has("t3"))
	var t3 := Terminals.fold(t2, line("foreground", "t3", { "name": "htop", "pid": 4 }))
	check("foreground nests", Terminals.program_of(t3["t3"]) == "htop", t3["t3"])
	var t4 := Terminals.fold(t3, line("status", "t3", { "status": { "state": "working" } }))
	check("status record", Terminals.status_of(t4["t3"]) == "working", t4["t3"])
	var resized := Terminals.fold(t4, line("size", "t3", { "cols": 120, "rows": 40 }))
	check("size event changes the grid", Terminals.grid_of(resized["t3"]) == Vector2i(120, 40))
	var t5 := Terminals.fold(t4, line("finished", "t3", { "exit_code": 0 }))
	check("finished drops", not t5.has("t3"))
	check("unknown terminal ignored", Terminals.fold(t, line("status", "t9", {})) == t)
	check("garbage ignored", Terminals.fold(t, "not json") == t)
	check("heartbeat ignored", Terminals.fold(t, JSON.stringify({ "method": "heartbeat" })) == t)
	check("status string", Terminals.status_of({ "status": "idle" }) == "idle")


func layout_tests() -> void:
	check("term size", Layout.term_size(Vector2i(110, 29)) == Vector2(1000, 590))
	var terms := {}
	for i in 5:
		terms["a%d" % i] = { "cols": 80, "rows": 24, "cwd": "/w/alpha" }
	terms["b0"] = { "cols": 80, "rows": 24, "cwd": "/w/beta" }
	var placed := Layout.arrange(terms)
	var cards: Dictionary = placed["cards"]
	check("every card placed", cards.size() == 6)
	check("two lots in name order", placed["lots"].map(func(l): return l["name"]) == ["alpha", "beta"])
	var rects := cards.values()
	var overlap := false
	for i in rects.size():
		for j in range(i + 1, rects.size()):
			if rects[i].intersects(rects[j]):
				overlap = true
	check("no overlaps", not overlap)
	check("fifth card wraps", cards["a4"].position.y > cards["a0"].position.y and cards["a4"].position.x == cards["a0"].position.x)
	check("lot holds its cards", placed["lots"][0]["rect"].encloses(cards["a3"]))
	var dragged := Layout.arrange(terms, { "b0": Vector2(-500, -500) })
	check("moved card keeps its spot", dragged["cards"]["b0"].position == Vector2(-500, -500))


func lod_tests() -> void:
	var cell := 20.0
	var cards := {}
	for i in 20:
		cards["c%d" % i] = Rect2(Vector2(i * 1000, 0), Vector2(900, 600))
	var view := Rect2(Vector2(0, 0), Vector2(20000, 1000))
	check("unreadable at far zoom", Lod.live_set(cards, view, 0.1, {}, cell).is_empty())
	var tall := { "t": Rect2(0, 0, 1800, 2400) }
	check("a tall card is no more readable", Lod.live_set(tall, Rect2(0, 0, 5000, 5000), 0.1, {}, cell).is_empty())
	var live := Lod.live_set(cards, view, 0.5, {}, cell)
	check("capped", live.size() == Lod.MAX_LIVE, live.size())
	check("nearest centre first", live[0] in ["c9", "c10"], live)
	var one := { "x": Rect2(0, 0, 900, 600) }
	check("between keep and start stays dark", Lod.live_set(one, Rect2(0, 0, 1000, 1000), 0.2, {}, cell).is_empty())
	check("live card kept above keep size", Lod.live_set(one, Rect2(0, 0, 1000, 1000), 0.2, { "x": true }, cell) == ["x"])
	check("off screen dark", Lod.live_set({ "x": Rect2(5000, 0, 900, 600) }, Rect2(0, 0, 1000, 1000), 1.0, {}, cell).is_empty())
	check("scale at least zoom", Lod.render_scale(1.2, Vector2(1000, 600)) == 1.5)
	check("scale floor", Lod.render_scale(0.05, Vector2(1000, 600)) == 0.5)
	check("texture cap", Lod.render_scale(3.0, Vector2(2000, 2400)) * 2400.0 <= Lod.MAX_TEXTURE + 0.01)
