## The canvas's attention: which terminals and projects need the operator, shown
## where they stand, announced when they start to, and one key (J) that flies
## to each in turn.
##
## It is core, not a plugin, because the plugin host has no stream of terminal
## states, no vocabulary to draw on a lot or a card, no sound, and no key
## binding. When those exist the cycle and the notifications can move out; the
## order and the alert rules (`attention.gd`) are already pure.
##
## - Each lot shows its most urgent state (blocked > done > working > idle) as
##   a dot, and an outline while something in it needs the operator.
## - Looking at a terminal (typing into it, or arriving at it with J) writes
##   its turn to the `herdr.seen` label, so a finished turn stops asking.
## - A terminal newly blocked or done sounds a tone and raises a desktop
##   notification (`notify-send`). `user://attention.json` turns either off:
##   { "sound": false, "notify": false }.
## - S settles the hovered card away: it leaves the floor, still running, until
##   it needs the operator again. Shift+S brings every settled card back. The
##   settled set is kept in `user://layout.json` by the canvas.
extends Node2D

const Attention := preload("res://src/attention.gd")
const Terminals := preload("res://src/terminals.gd")
const Colours := preload("res://src/theme.gd")
const Fonts := preload("res://src/fonts.gd")
const FactoryWorld := preload("res://src/factory_world.gd")

const CONFIG_FILE := "user://attention.json"
const MARK_PX := 11.0          # a lot's dot, in screen pixels
const OUTLINE_PX := 4.0
const TOKEN_VIEW := Vector2(1400, 800)  # world size the camera fits around a token

## The operator's settled terminals, `Terminals.key_of` -> true.
var settled := {}
var sound_on := true
var notify_on := true
## Sends a desktop notification: (title, body). Replaceable.
var notifier := Callable(self, "_notify_send")
## Writes a label: (address, key, value). Replaceable.
var labeller := Callable(self, "_hc_label")
## The kind of the last tone played ("blocked" or "done", "" for none).
var last_sound := ""

signal raised(address: String, kind: String)
## The settled set changed, so the floor must be rebuilt and the set saved.
signal settled_changed

var _canvas: Node2D
var _noted = null              # Attention.arrivals' memory; null until the first reading
var _alert_since := {}         # task key -> when the canvas first saw its alert
var _cursor = null             # the item J last flew to
var _marking := {}             # address -> the turn a label write is under way for
var _lots := []                # [{ name, rect }]
var _states := {}              # project -> { state, needs }
var _zoom_seen := 0.0
var _player: AudioStreamPlayer
var _sounds := {}


func setup(canvas: Node2D) -> void:
	_canvas = canvas
	z_index = 1
	_load_config()
	_player = AudioStreamPlayer.new()
	add_child(_player)
	_sounds = { "blocked": _tone([880.0, 660.0]), "done": _tone([523.0, 784.0]) }


func _process(_delta: float) -> void:
	if _canvas != null and not is_equal_approx(_canvas.zoom, _zoom_seen):
		_zoom_seen = _canvas.zoom
		queue_redraw()


# --- readings --------------------------------------------------------------

## Takes the terminals hc reports. Returns the ones to draw: the settled ones
## that do not need the operator are left out. Alerts about the terminals that
## began to need the operator, and the settled ones that did come back.
func observe(terminals: Dictionary) -> Dictionary:
	var kept := Attention.unsettled(settled, terminals)
	if kept.size() != settled.size():
		settled = kept
		settled_changed.emit.call_deferred()
	var result := Attention.arrivals(_noted, terminals)
	_noted = result["noted"]
	for item in result["raised"]:
		_announce(item["address"], item["kind"], item["record"])
	_forget_marks(terminals)
	return Attention.shown(terminals, settled)


## The terminals to draw: hc's, less the settled ones.
func shown() -> Dictionary:
	return Attention.shown(_canvas.feed.terminals, settled)


## Takes a Factory reading: remembers when each task alert first appeared.
func observe_factory(factory: Dictionary) -> void:
	var now := int(Time.get_unix_time_from_system() * 1000.0)
	var next := {}
	for key in Attention.alert_keys(factory):
		next[key] = _alert_since.get(key, now)
	_alert_since = next


## Takes the lots (name and world rect) the canvas laid out, and redraws their marks.
func mark_lots(lots: Array, terminals: Dictionary) -> void:
	_lots = lots
	_states = Attention.project_states(terminals)
	queue_redraw()


## What the HUD says: how many cards and tasks wait for the operator, how many
## cards are settled away.
func summary() -> String:
	var waiting := Attention.queue(_canvas.feed.terminals, _canvas.factory, _alert_since).size()
	var parts := []
	if waiting > 0:
		parts.append("%d need you (J)" % waiting)
	if not settled.is_empty():
		parts.append("%d settled (shift+S)" % settled.size())
	return "   ".join(parts)


# --- seen ------------------------------------------------------------------

## The operator looks at a terminal: writes its turn to `herdr.seen` unless the
## label already holds it, so herdr-app and this canvas agree on what was seen.
func mark_seen(address: String) -> void:
	var record: Dictionary = _canvas.feed.terminals.get(address, {})
	if record.is_empty() or not Attention.is_unseen(record):
		return
	var turn := Attention.turn_of(record)
	if _marking.get(address, -1) >= turn:
		return
	_marking[address] = turn
	labeller.call(address, Attention.SEEN_LABEL, str(turn))


## Forgets a label write once hc reports its label (or the terminal went).
func _forget_marks(terminals: Dictionary) -> void:
	for address in _marking.keys():
		if not terminals.has(address) or Attention.seen_turn(terminals[address]) >= _marking[address]:
			_marking.erase(address)


func _hc_label(address: String, key: String, value: String) -> void:
	OS.create_process("hc", PackedStringArray(["label", address, "%s=%s" % [key, value]]))


# --- the cycle -------------------------------------------------------------

## J: flies to the next card or task that needs the operator, oldest first, and
## wraps. A card is marked seen on arrival. Returns whether it went anywhere.
func jump() -> bool:
	var items := Attention.queue(_canvas.feed.terminals, _canvas.factory, _alert_since)
	# The cursor may name something already answered, so try each item once.
	for i in items.size():
		var item = Attention.next_in(items, _cursor)
		_cursor = item
		if _fly_to(item):
			return true
	return false


func _fly_to(item: Dictionary) -> bool:
	if item["kind"] == "card":
		if not _canvas.fly_to_card(item["address"]):
			return false
		mark_seen(item["address"])
		return true
	var at: Vector2 = _canvas.belt.token_position(item["key"])
	if at != Vector2.INF:
		var centre: Vector2 = _canvas.belt.position + at
		_canvas.fit(Rect2(centre - TOKEN_VIEW * 0.5, TOKEN_VIEW))
		return true
	return item["project"] != "" and _canvas.pan_to_project(item["project"])


## The card the operator points at goes away, or comes back when it was settled.
## Settling does nothing for a terminal that needs the operator.
func toggle_settle(address: String) -> void:
	var record: Dictionary = _canvas.feed.terminals.get(address, {})
	if record.is_empty():
		return
	var key := Terminals.key_of(record)
	if settled.has(key):
		settled.erase(key)
	elif not Attention.needs_operator(record):
		settled[key] = true
	else:
		return
	settled_changed.emit()


func unsettle_all() -> void:
	if settled.is_empty():
		return
	settled = {}
	settled_changed.emit()


# --- alerts ----------------------------------------------------------------

func _announce(address: String, kind: String, record: Dictionary) -> void:
	raised.emit(address, kind)
	if sound_on:
		_play(kind)
	if notify_on:
		var what := "needs you" if kind == "blocked" else "finished"
		notifier.call("foreman: %s %s" % [Terminals.title_of(record), what], Terminals.program_of(record))


func _play(kind: String) -> void:
	last_sound = kind
	_player.stream = _sounds[kind]
	_player.play()


func _notify_send(title: String, body: String) -> void:
	OS.create_process("notify-send", PackedStringArray(["--app-name=foreman-canvas", title, body]))


## A short beep per frequency: a sine with a fade at both ends.
func _tone(freqs: Array) -> AudioStreamWAV:
	var rate := 22050
	var each := int(rate * 0.14)
	var data := PackedByteArray()
	for freq in freqs:
		for i in each:
			var envelope := minf(1.0, minf(i, each - i) / 400.0)
			var sample := int(sin(TAU * freq * i / rate) * envelope * 0.35 * 32767.0)
			data.append(sample & 0xff)
			data.append((sample >> 8) & 0xff)
	var wav := AudioStreamWAV.new()
	wav.format = AudioStreamWAV.FORMAT_16_BITS
	wav.mix_rate = rate
	wav.data = data
	return wav


func _load_config() -> void:
	if not FileAccess.file_exists(CONFIG_FILE):
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(CONFIG_FILE))
	if typeof(parsed) == TYPE_DICTIONARY:
		sound_on = bool(parsed.get("sound", true))
		notify_on = bool(parsed.get("notify", true))


# --- drawing ---------------------------------------------------------------

## Each lot's mark: a dot in its most urgent state's colour at the top left,
## sized to stay readable when the camera is far out, and an outline in that
## colour while something in the lot needs the operator.
func _draw() -> void:
	if _canvas == null:
		return
	var z: float = maxf(_canvas.zoom, 0.001)
	var font := Fonts.ui()
	for lot in _lots:
		var entry: Dictionary = _states.get(lot["name"], {})
		if entry.is_empty():
			continue
		var colour := Colours.pick("status_", entry["state"])
		var r: Rect2 = lot["rect"].grow(60)
		var radius := maxf(MARK_PX / z, 40.0)
		if entry["needs"] > 0:
			draw_rect(r, colour, false, maxf(OUTLINE_PX / z, 8.0))
		var centre := Vector2(r.end.x - radius * 1.6, r.position.y + radius * 1.6)
		draw_circle(centre, radius, colour)
		if entry["needs"] > 0:
			draw_string(font, centre - Vector2(radius * 2.8, -radius * 0.7), str(entry["needs"]), HORIZONTAL_ALIGNMENT_RIGHT, radius * 2.0, int(radius * 2.0), colour)
