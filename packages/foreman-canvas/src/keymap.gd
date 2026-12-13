## The canvas's keymap. Pure.
##
## One action table (`TABLE`: name, default keys, description) holds every key
## the canvas answers. The matching below, the command card and the palette
## (both read `published`), the file the operator edits and a settings panel to
## come all read it, so no key is described twice. Plugin `key` elements add
## actions of their own beside it (`build`'s `extra`), so the operator rebinds
## those the same way.
##
## A binding is a chord (`f`, `ctrl+=` written `ctrl+equal`, `shift+escape`) or
## the prefix token and a chord (`<prefix> f`). The prefix is itself the action
## named `prefix`, ctrl+a by default. Pressing it waits for a prefixed key, as
## tmux does, and pressing it twice is a literal press for the terminal that
## types. A prefixed binding works while a card types. A bare binding works
## only while none does, except the actions the table marks `typing`: they are
## how the operator leaves a card or resizes the font while it types.
##
## The operator's file is $XDG_CONFIG_HOME/foreman/keys.json, a flat object of
## action name to a binding or a list of bindings (`[]` unbinds); only bindings
## that differ from the defaults belong there (`diff`).
extends RefCounted

const PREFIX := "prefix"
const PREFIX_TOKEN := "<prefix>"
## The actions of plugins are named `plugin:<view>:<chord>`.
const PLUGIN := "plugin:"
## How long a pending prefix waits for its key.
const TIMEOUT_MS := 1500

## Names a chord may use, and the key codes of each.
const NAMED := {
	"escape": [KEY_ESCAPE], "enter": [KEY_ENTER, KEY_KP_ENTER], "tab": [KEY_TAB], "space": [KEY_SPACE],
	"slash": [KEY_SLASH], "up": [KEY_UP], "down": [KEY_DOWN], "left": [KEY_LEFT], "right": [KEY_RIGHT],
	"home": [KEY_HOME], "end": [KEY_END], "pageup": [KEY_PAGEUP], "pagedown": [KEY_PAGEDOWN],
	"backspace": [KEY_BACKSPACE], "delete": [KEY_DELETE], "comma": [KEY_COMMA], "period": [KEY_PERIOD],
	"equal": [KEY_EQUAL], "plus": [KEY_PLUS, KEY_KP_ADD], "minus": [KEY_MINUS, KEY_KP_SUBTRACT],
}
## Keys the shifted character is typed with: Shift does not count against them
## unless the binding names it.
const LOOSE_SHIFT := ["equal", "plus", "minus"]
## How a key is shown in the help.
const SHOWN := { "equal": "=", "plus": "+", "minus": "-", "escape": "esc" }
const MODIFIERS := ["ctrl", "alt", "shift", "meta"]
## A press of one of these alone is the start of a chord, not a key.
const MODIFIER_KEYS := [KEY_SHIFT, KEY_CTRL, KEY_ALT, KEY_META, KEY_CAPSLOCK, KEY_NUMLOCK, KEY_SCROLLLOCK]

## When an action applies, for a command card or palette that lists what the
## selection can do: `always`, `card` (a card is selected or hovered), `task`
## (a task is selected), `typing` (a card has the keyboard) or `mouse` (a
## gesture of `GESTURES`: listed, and run by no name).
const APPLIES := ["always", "card", "task", "typing", "mouse"]

## Every canvas action in the order the help lists them. `typing` actions work
## bare while a card types. The window actions come here later.
const TABLE := [
	{ "name": "prefix", "keys": ["ctrl+a"], "typing": true, "description": "prefix (twice types it)" },
	{ "name": "stop_typing", "applies": "typing", "keys": ["shift+escape"], "typing": true, "description": "stop typing" },
	{ "name": "type", "applies": "card", "keys": ["enter"], "description": "type into the selected" },
	{ "name": "select_left", "keys": ["left"], "description": "select left" },
	{ "name": "select_right", "keys": ["right"], "description": "select right" },
	{ "name": "select_up", "keys": ["up"], "description": "select up" },
	{ "name": "select_down", "keys": ["down"], "description": "select down" },
	{ "name": "pan_up", "keys": ["w"], "description": "pan up" },
	{ "name": "pan_left", "keys": ["a"], "description": "pan left" },
	{ "name": "pan_down", "keys": ["s"], "description": "pan down" },
	{ "name": "pan_right", "keys": ["d"], "description": "pan right" },
	{ "name": "leave_left", "applies": "typing", "keys": ["ctrl+shift+left"], "typing": true, "description": "leave typing, select left" },
	{ "name": "leave_right", "applies": "typing", "keys": ["ctrl+shift+right"], "typing": true, "description": "leave typing, select right" },
	{ "name": "leave_up", "applies": "typing", "keys": ["ctrl+shift+up"], "typing": true, "description": "leave typing, select up" },
	{ "name": "leave_down", "applies": "typing", "keys": ["ctrl+shift+down"], "typing": true, "description": "leave typing, select down" },
	{ "name": "fit", "keys": ["f", "home", "escape"], "description": "see everything" },
	{ "name": "crt", "keys": ["c"], "description": "CRT look" },
	{ "name": "tidy", "keys": ["t"], "description": "tidy" },
	{ "name": "next_attention", "keys": ["j"], "description": "next card needing you" },
	{ "name": "pin", "applies": "card", "keys": ["p"], "description": "pin the card" },
	{ "name": "settle", "applies": "card", "keys": ["alt+s"], "description": "settle the card" },
	{ "name": "unsettle_all", "keys": ["shift+s"], "description": "bring settled cards back" },
	{ "name": "move_column_left", "applies": "card", "keys": ["shift+left"], "description": "move its column left" },
	{ "name": "move_column_right", "applies": "card", "keys": ["shift+right"], "description": "move its column right" },
	{ "name": "consume_left", "applies": "card", "keys": ["comma"], "description": "into the column on the left, or out" },
	{ "name": "consume_right", "applies": "card", "keys": ["period"], "description": "into the column on the right, or out" },
	{ "name": "cycle_width", "applies": "card", "keys": ["r"], "description": "next column width: 1/3, 1/2, 2/3" },
	{ "name": "maximise", "applies": "card", "keys": ["m"], "description": "whole width for its column, or back" },
	{ "name": "float", "applies": "card", "keys": ["v"], "description": "float it, or put it back" },
	{ "name": "zoom_card", "applies": "card", "keys": ["<prefix> z"], "description": "fill the window with it, or back" },
	{ "name": "panel_move_to", "keys": ["<prefix> m"], "description": "move the active panel: its Move to menu" },
	{ "name": "panel_next", "keys": ["<prefix> n"], "description": "next panel" },
	{ "name": "panels_reset", "keys": ["<prefix> shift+r"], "description": "put every panel back at its default" },
	{ "name": "zoom_in", "keys": ["equal", "plus"], "description": "zoom in" },
	{ "name": "zoom_out", "keys": ["minus"], "description": "zoom out" },
	{ "name": "zoom_100", "keys": ["1"], "description": "zoom to 100%" },
	{ "name": "font_larger", "keys": ["ctrl+equal", "ctrl+plus"], "typing": true, "description": "font size up" },
	{ "name": "font_smaller", "keys": ["ctrl+minus"], "typing": true, "description": "font size down" },
	{ "name": "font_reset", "keys": ["ctrl+0"], "typing": true, "description": "font size reset" },
]


## The keymap for the operator's `overrides` (action -> binding or list of
## bindings) and the actions of plugins in `extra` (the same shape as `TABLE`
## entries; they win over the table where a key is bound twice). Returns
## { actions, prefix, errors }: each action carries its compiled `bindings`;
## an override that is not valid is an entry in `errors` and the action keeps
## its defaults.
static func build(overrides: Dictionary, extra: Array = []) -> Dictionary:
	var errors := []
	var actions := []
	var known := {}
	for spec in extra + TABLE:
		var name: String = spec["name"]
		known[name] = true
		var defaults := _canonical(spec["keys"])
		var keys := defaults
		if overrides.has(name):
			var got := _override(name, overrides[name])
			if got.has("error"):
				errors.append("%s: %s" % [name, got["error"]])
			else:
				keys = got["keys"]
		var bindings := []
		for text in keys:
			bindings.append(parse(text))
		actions.append({
			"name": name, "description": spec["description"], "typing": spec.get("typing", false),
			"applies": spec.get("applies", "always"),
			"default": defaults, "keys": keys, "bindings": bindings,
		})
	for name in overrides:
		if not known.has(name) and not name.begins_with(PLUGIN):
			errors.append("%s: no such action" % name)
	var prefix: Dictionary = actions.filter(func(a): return a["name"] == PREFIX)[0]["bindings"][0]
	return { "actions": actions, "prefix": prefix, "errors": errors }


## What an event means: { kind: "pending" } (the prefix, now waiting),
## { kind: "action", action } , { kind: "literal" } (the prefix again: a real
## press for the terminal that types), { kind: "cancel" } (a key the prefix has
## nothing for; it is swallowed) or { kind: "pass" } (not the keymap's).
## `pending` is whether the prefix was pressed and still waits; `typing`
## whether a card has the keyboard.
static func resolve(map: Dictionary, pending: bool, event: InputEventKey, typing: bool) -> Dictionary:
	if event.keycode in MODIFIER_KEYS:
		return { "kind": "pass" }
	if matches(map["prefix"], event):
		return { "kind": "literal" if pending else "pending" }
	var name := _find(map, event, pending, typing)
	if name != "":
		return { "kind": "action", "action": name }
	return { "kind": "cancel" if pending else "pass" }


## Whether a pending prefix pressed at `since_msec` has waited out its time.
static func expired(since_msec: int, now_msec: int) -> bool:
	return now_msec - since_msec >= TIMEOUT_MS


## The bindings of `map` that differ from the defaults, as they are written to
## the operator's file: action -> list of bindings.
static func diff(map: Dictionary) -> Dictionary:
	var out := {}
	for a in map["actions"]:
		if a["keys"] != a["default"]:
			out[a["name"]] = a["keys"]
	return out


## `{ overrides, errors }` read from the file at `path`. No file is no
## overrides; a file that is not a JSON object is one error.
static func read_file(path: String) -> Dictionary:
	if not FileAccess.file_exists(path):
		return { "overrides": {}, "errors": [] }
	var json := JSON.new()
	if json.parse(FileAccess.get_file_as_string(path)) != OK:
		return { "overrides": {}, "errors": ["keys.json: not JSON (line %d: %s)" % [json.get_error_line(), json.get_error_message()]] }
	if not json.data is Dictionary:
		return { "overrides": {}, "errors": ["keys.json: not an object of action to binding"] }
	return { "overrides": json.data, "errors": [] }


## The mouse gestures the canvas answers: what the operator does, and what it
## does. They are listed beside the actions, for the card's `?`, but run nothing.
const GESTURES := [
	["wheel", "pan"], ["ctrl+wheel", "zoom"], ["drag floor", "pan"], ["drag title", "move a card"],
	["drag project header", "move a project"], ["drag corner", "resize a card"], ["click ×", "close a card"],
	["click screen", "type into a card"], ["double-click", "fly to a card"],
]


## The action table as the plugin host sees it: each action's name, what it
## does, its keys as the operator reads them (`display`), when it applies and
## whether it is a typing action. Every action is listed, the prefix included.
static func published(map: Dictionary) -> Array:
	var out := []
	for a in map["actions"]:
		out.append({
			"name": a["name"], "description": a["description"],
			"keys": a["keys"].map(func(k): return display(map, k)),
			"applies": a["applies"], "typing": a["typing"],
		})
	for g in GESTURES:
		out.append({ "name": "mouse:" + g[0], "description": g[1], "keys": [g[0]], "applies": "mouse", "typing": false })
	return out


## A binding as the operator reads it: the prefix token is the prefix's key,
## and a key is the character on its cap.
static func display(map: Dictionary, binding: String) -> String:
	var text := binding.replace(PREFIX_TOKEN, map["prefix"]["chord"])
	for name in SHOWN:
		text = text.replace(name, SHOWN[name])
	return text


## Whether `event` is the key `chord` names (`ctrl+k`, `escape`), with exactly
## the modifiers it names. A chord that does not parse matches nothing.
static func chord_matches(chord: String, event: InputEventKey) -> bool:
	var parsed := parse_chord(chord)
	return not parsed.has("error") and matches(parsed, event)


## Whether `event` is the chord of a parsed binding (the prefix is the caller's).
static func matches(binding: Dictionary, event: InputEventKey) -> bool:
	if not event.keycode in binding["codes"]:
		return false
	if event.ctrl_pressed != binding["ctrl"] or event.alt_pressed != binding["alt"] or event.meta_pressed != binding["meta"]:
		return false
	return event.shift_pressed == binding["shift"] or (binding["key"] in LOOSE_SHIFT and not binding["shift"])


## `{ prefixed, chord, key, codes, ctrl, alt, shift, meta, text }` for a
## binding, or `{ error }`.
static func parse(text: String) -> Dictionary:
	var parts := text.strip_edges().to_lower().split(" ", false)
	if parts.is_empty() or parts.size() > 2 or (parts.size() == 2 and parts[0] != PREFIX_TOKEN):
		return { "error": "\"%s\" is not a key, or %s and a key" % [text, PREFIX_TOKEN] }
	var chord := parse_chord(parts[parts.size() - 1])
	if chord.has("error"):
		return chord
	chord["prefixed"] = parts.size() == 2
	chord["text"] = (PREFIX_TOKEN + " " if chord["prefixed"] else "") + chord["chord"]
	return chord


## `{ chord, key, codes, ctrl, alt, shift, meta }` for a chord such as
## `ctrl+shift+left`, or `{ error }`.
static func parse_chord(text: String) -> Dictionary:
	var parts := text.to_lower().split("+")
	var out := { "key": parts[parts.size() - 1], "ctrl": false, "alt": false, "shift": false, "meta": false }
	for m in parts.slice(0, parts.size() - 1):
		if not m in MODIFIERS or out[m]:
			return { "error": "\"%s\" is not a chord (modifiers: ctrl, alt, shift, meta, once each)" % text }
		out[m] = true
	out["codes"] = _codes(out["key"])
	if out["codes"].is_empty():
		return { "error": "\"%s\" names no key" % text }
	var canonical := []
	for m in MODIFIERS:
		if out[m]:
			canonical.append(m)
	canonical.append(out["key"])
	out["chord"] = "+".join(PackedStringArray(canonical))
	return out


static func _codes(name: String) -> Array:
	if NAMED.has(name):
		return NAMED[name]
	if name.length() == 1:
		var c := name.unicode_at(0)
		if c >= "a".unicode_at(0) and c <= "z".unicode_at(0):
			return [KEY_A + c - "a".unicode_at(0)]
		if c >= "0".unicode_at(0) and c <= "9".unicode_at(0):
			return [KEY_0 + c - "0".unicode_at(0), KEY_KP_0 + c - "0".unicode_at(0)]
	if name.begins_with("f") and name.substr(1).is_valid_int():
		var n := int(name.substr(1))
		if n >= 1 and n <= 12:
			return [KEY_F1 + n - 1]
	return []


static func _find(map: Dictionary, event: InputEventKey, prefixed: bool, typing: bool) -> String:
	for a in map["actions"]:
		if a["name"] == PREFIX or (typing and not prefixed and not a["typing"]):
			continue
		for b in a["bindings"]:
			if b["prefixed"] == prefixed and matches(b, event):
				return a["name"]
	return ""


static func _canonical(keys: Array) -> Array:
	return keys.map(func(k): return parse(k)["text"])


## The keys an override means, or `{ error }`.
static func _override(name: String, value) -> Dictionary:
	if not (value is String or value is Array):
		return { "error": "a binding is a string, or a list of them" }
	var list: Array = [value] if value is String else value
	var keys := []
	for item in list:
		if not item is String:
			return { "error": "a binding is a string, or a list of them" }
		var parsed := parse(item)
		if parsed.has("error"):
			return parsed
		keys.append(parsed["text"])
	if name == PREFIX and (keys.size() != 1 or parse(keys[0])["prefixed"]):
		return { "error": "the prefix is one key, with no prefix before it" }
	return { "keys": keys }
