## The canvas's attention: which terminals and projects need the operator, shown
## where they stand, and one key (J) that flies to each in turn.
##
## It is core, not a plugin, because it draws on cards and projects, hides a card,
## and binds keys, and the plugin vocabulary has no element for any of them.
## Sounds, notifications and the list of what needs you are the
## `agent-attention` plugin: the plugin host runs once per machine, so one
## process notifies once however many canvases are open.
##
## - Each project shows its most urgent state (blocked > done > working > idle) as
##   a dot, a count and an outline while something in it needs the operator.
## - Looking at a terminal (typing into it, or arriving at it with J) writes
##   its turn to the `herdr.seen` label, so a finished turn stops asking.
## - S settles the hovered card away: it leaves the floor, still running, until
##   it needs the operator again. Shift+S brings every settled card back. The
##   settled set is kept in `user://layout.json` by the canvas.
extends Node2D

const Attention := preload("res://src/attention.gd")
const Terminals := preload("res://src/terminals.gd")
const Colours := preload("res://src/theme.gd")
const Fonts := preload("res://src/fonts.gd")

const MARK_PX := 11.0          # a project's dot, in screen pixels
const OUTLINE_PX := 4.0
const TOKEN_VIEW := Vector2(1400, 800)  # world size the camera fits around a token

## The operator's settled terminals, `Terminals.key_of` -> true.
var settled := {}
## Writes a label: (address, key, value). Replaceable.
var labeller := Callable(self, "_hc_label")

## The settled set changed, so the floor must be rebuilt and the set saved.
signal settled_changed

var _canvas: Node2D
var _alert_since := {}         # task key -> when the canvas first saw its alert
var _cursor = null             # the item J last flew to
var _marking := {}             # address -> the turn a label write is under way for
var _projects := []                # [{ name, rect }]
var _states := {}              # project -> { state, needs }
var _zoom_seen := 0.0


func setup(canvas: Node2D) -> void:
	_canvas = canvas
	z_index = 1


func _process(_delta: float) -> void:
	if _canvas != null and not is_equal_approx(_canvas.zoom, _zoom_seen):
		_zoom_seen = _canvas.zoom
		queue_redraw()


# --- readings --------------------------------------------------------------

## Takes the terminals hc reports. Returns the ones to draw (the settled ones
## that do not need the operator are left out), and lets the settled ones that
## do need it come back.
func observe(terminals: Dictionary) -> Dictionary:
	var kept := Attention.unsettled(settled, terminals)
	if kept.size() != settled.size():
		settled = kept
		settled_changed.emit.call_deferred()
	_forget_marks(terminals)
	return Attention.shown(terminals, settled)


## `terminals` less the settled ones.
func without_settled(terminals: Dictionary) -> Dictionary:
	return Attention.shown(terminals, settled)


## Takes a Factory reading: remembers when each task alert first appeared.
func observe_factory(factory: Dictionary) -> void:
	var now := int(Time.get_unix_time_from_system() * 1000.0)
	var next := {}
	for key in Attention.alert_keys(factory):
		next[key] = _alert_since.get(key, now)
	_alert_since = next


## Takes the projects (name and world rect) the canvas laid out, and redraws their marks.
func mark_projects(projects: Array, terminals: Dictionary) -> void:
	_projects = projects
	_states = Attention.project_states(terminals)
	queue_redraw()


## What the HUD says: how many cards and tasks wait for the operator, how many
## cards are settled away.
func summary() -> String:
	var waiting := Attention.queue(_canvas.feed.terminals, _canvas.factory, _alert_since).size()
	var parts := []
	if waiting > 0:
		parts.append("%d need you (%s)" % [waiting, _canvas.first_key("next_attention")])
	if not settled.is_empty():
		parts.append("%d settled (%s)" % [settled.size(), _canvas.first_key("unsettle_all")])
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
## Settling does nothing for a terminal that needs the operator or is pinned.
func toggle_settle(address: String) -> void:
	var record: Dictionary = _canvas.feed.terminals.get(address, {})
	if record.is_empty():
		return
	var key := Terminals.key_of(record)
	if settled.has(key):
		settled.erase(key)
	elif not Attention.holds_place(record):
		settled[key] = true
	else:
		return
	settled_changed.emit()


## P: pins the card the operator points at, or unpins it, through the label
## herdr-app's own pin uses. hc reports the label back and the floor follows.
func toggle_pin(address: String) -> void:
	var record: Dictionary = _canvas.feed.terminals.get(address, {})
	if record.is_empty():
		return
	labeller.call(address, Terminals.PIN_LABEL, "" if Terminals.is_pinned(record) else "1")


## Brings one settled card back (a peek at it).
func unsettle(address: String) -> void:
	var record: Dictionary = _canvas.feed.terminals.get(address, {})
	if not record.is_empty() and settled.erase(Terminals.key_of(record)):
		settled_changed.emit()


func unsettle_all() -> void:
	if settled.is_empty():
		return
	settled = {}
	settled_changed.emit()


# --- drawing ---------------------------------------------------------------

## Each project's mark: a dot in its most urgent state's colour at the top right,
## sized to stay readable when the camera is far out, a count of what needs the
## operator, and an outline in that colour while anything does.
func _draw() -> void:
	if _canvas == null:
		return
	var z: float = maxf(_canvas.zoom, 0.001)
	var font := Fonts.ui()
	for box in _projects:
		var entry: Dictionary = _states.get(box["name"], {})
		if entry.is_empty():
			continue
		var colour := Colours.pick("status_", entry["state"])
		var r: Rect2 = box["rect"].grow(60)
		var radius := maxf(MARK_PX / z, 40.0)
		if entry["needs"] > 0:
			draw_rect(r, colour, false, maxf(OUTLINE_PX / z, 8.0))
		var centre := Vector2(r.end.x - radius * 1.6, r.position.y + radius * 1.6)
		draw_circle(centre, radius, colour)
		if entry["needs"] > 0:
			draw_string(font, centre - Vector2(radius * 2.8, -radius * 0.7), str(entry["needs"]), HORIZONTAL_ALIGNMENT_RIGHT, radius * 2.0, int(radius * 2.0), colour)
