## The canvas's side of the plugin host: it subscribes to the host's `Views`
## stream over a second socket (a `ui_client.gd`), keeps one `PluginView` per
## open view in its HUD slot, sends the operator's events back as `Event`
## calls, and passes a plugin's Commands to the canvas.
##
## A HUD slot is a Control on a CanvasLayer, so its views stay fixed on screen
## while the camera moves. A slot ignores the mouse where no view covers it,
## so the canvas under it still pans.
##
## The host remounts every view on each connection, so a lost connection
## drops them all, and the new connection's `Opened` frames bring them back.
## With no host listening the canvas works without plugins and says so.
extends Node

const PluginView := preload("res://src/plugin_view.gd")

## The slots a view may name, as the contract lists them.
const SLOTS := ["hud.left", "hud.right", "hud.top", "hud.bottom", "hud.overlay"]

## A plugin asked the camera to fly to a project's place.
signal pan_to(project: String)

## "" while the host is live; else why it is not, for the HUD.
var note := "plugins: connecting"

## Open views by id.
var views := {}

## The `ui_client.gd` this talks through. The canvas scene wires it.
var client: Node
var _slots := {}


func _ready() -> void:
	var layer := CanvasLayer.new()
	layer.layer = 10
	add_child(layer)
	for name in SLOTS:
		var slot := _make_slot(name)
		layer.add_child(slot)
		_slots[name] = slot


## Starts the `Views` subscription on `ui_client`, a client of the plugin host.
func connect_to(ui_client: Node) -> void:
	client = ui_client
	client.state.connect(_on_state)
	client.stream("Views", null, apply, func(why): _on_end(why))


## Takes one decoded `Views` frame.
func apply(frame: Dictionary) -> void:
	match frame["_tag"]:
		"Opened":
			_open(frame["view"], frame["slot"])
		"Patch":
			if views.has(frame["view"]):
				views[frame["view"]].apply(frame["ops"])
		"Closed":
			_close(frame["view"])
		"Command":
			var command: Dictionary = frame["command"]
			if command["_tag"] == "PanTo":
				pan_to.emit(command["project"])


# --- views -----------------------------------------------------------------

func _open(id: String, slot: String) -> void:
	_close(id)
	var view := PluginView.new(id, slot)
	view.event.connect(_send_event)
	views[id] = view
	_slots[slot].add_child(view.root)


func _close(id: String) -> void:
	if not views.has(id):
		return
	var view = views[id]
	views.erase(id)
	if view.root.get_parent() != null:
		view.root.get_parent().remove_child(view.root)
	view.close()


func _send_event(view: String, node: int, name: String, payload: Dictionary) -> void:
	if client != null:
		client.send_call("Event", { "view": view, "node": node, "event": name, "payload": payload })


func _on_state(text: String) -> void:
	note = "" if text == "live" else "plugins: " + text
	if text != "live":
		for id in views.keys():
			_close(id)


func _on_end(why: String) -> void:
	note = "plugins: Views " + why


## A fixed-on-screen container for one slot's views.
func _make_slot(name: String) -> Control:
	var slot: Control
	match name:
		"hud.left":
			slot = VBoxContainer.new()
			slot.set_anchors_and_offsets_preset(Control.PRESET_LEFT_WIDE)
		"hud.right":
			slot = VBoxContainer.new()
			slot.set_anchors_and_offsets_preset(Control.PRESET_RIGHT_WIDE)
			slot.alignment = BoxContainer.ALIGNMENT_BEGIN
		"hud.top":
			slot = HBoxContainer.new()
			slot.set_anchors_and_offsets_preset(Control.PRESET_TOP_WIDE)
		"hud.bottom":
			slot = HBoxContainer.new()
			slot.set_anchors_and_offsets_preset(Control.PRESET_BOTTOM_WIDE)
		_:
			slot = CenterContainer.new()
			slot.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	slot.mouse_filter = Control.MOUSE_FILTER_IGNORE
	return slot
