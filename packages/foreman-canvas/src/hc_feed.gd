## Follows `hc events --json` and keeps the folded terminal map current.
##
## One long-lived process feeds the whole canvas: its first line is a
## snapshot of every live terminal, later lines are events. A reader thread
## hands each line to the main thread, which folds it. If the stream ends
## (hc server restart), the feed starts it again after RETRY seconds.
extends Node

signal changed(terminals: Dictionary)
signal down(reason: String)

const Terminals := preload("res://src/terminals.gd")
const RETRY := 2.0

var terminals := {}
var _thread: Thread
var _pid := -1
var _stopping := false


func _ready() -> void:
	_start()


func _exit_tree() -> void:
	_stopping = true
	if _pid > 0:
		OS.kill(_pid)
	if _thread:
		_thread.wait_to_finish()


func _start() -> void:
	var pipe := OS.execute_with_pipe("hc", PackedStringArray(["events", "--json"]))
	if pipe.is_empty():
		down.emit("could not start `hc events`; is hc on PATH?")
		get_tree().create_timer(RETRY).timeout.connect(_start)
		return
	_pid = pipe["pid"]
	_thread = Thread.new()
	_thread.start(_read.bind(pipe["stdio"]))


func _read(stdio: FileAccess) -> void:
	while not _stopping:
		var line := stdio.get_line()
		if stdio.get_error() != OK and line == "":
			break
		if line != "":
			_take.call_deferred(line)
	_ended.call_deferred()


func _take(line: String) -> void:
	var next := Terminals.fold(terminals, line)
	if next != terminals:
		terminals = next
		changed.emit(terminals)


func _ended() -> void:
	if _stopping:
		return
	_thread.wait_to_finish()
	_thread = null
	_pid = -1
	down.emit("`hc events` ended; reconnecting")
	get_tree().create_timer(RETRY).timeout.connect(_start)
