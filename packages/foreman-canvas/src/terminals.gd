## The hc terminals the canvas knows, folded from `hc events --json` lines.
##
## The first line of the stream is a snapshot of every live terminal; each
## later line is one event about one terminal. `fold` is pure, so the canvas
## state is a function of the lines read so far.
extends RefCounted

## Folds one line of `hc events --json` into `terminals` (address -> record)
## and returns the new map. A line it cannot read leaves the map as it was.
static func fold(terminals: Dictionary, line: String) -> Dictionary:
	var json := JSON.new()
	if json.parse(line) != OK:
		return terminals
	var parsed = json.data
	if typeof(parsed) != TYPE_DICTIONARY:
		return terminals
	if parsed.has("terminals"):
		return snapshot(parsed["terminals"])
	if parsed.get("method") != "event" or typeof(parsed.get("params")) != TYPE_DICTIONARY:
		return terminals
	var params: Dictionary = parsed["params"]
	var address = params.get("terminal")
	var type = params.get("type")
	var data = params.get("data")
	if typeof(address) != TYPE_STRING or typeof(type) != TYPE_STRING:
		return terminals
	if typeof(data) != TYPE_DICTIONARY:
		data = {}
	var next := terminals.duplicate()
	match type:
		"created":
			next[address] = data.duplicate()
		"removed", "finished":
			next.erase(address)
		_:
			if not next.has(address):
				return terminals
			next[address] = patched(next[address], type, data)
	return next


static func snapshot(list) -> Dictionary:
	var out := {}
	if typeof(list) != TYPE_ARRAY:
		return out
	for record in list:
		if typeof(record) == TYPE_DICTIONARY and typeof(record.get("address")) == TYPE_STRING:
			out[record["address"]] = record.duplicate()
	return out


## What one event leaves of a record. `foreground` carries the foreground
## process itself; every other type carries top-level fields of the record.
static func patched(record: Dictionary, type: String, data: Dictionary) -> Dictionary:
	var out := record.duplicate()
	if type == "foreground":
		out["foreground"] = data.duplicate()
	else:
		out.merge(data, true)
	return out


## The project a terminal belongs to: the part of herdr-app's `where` label
## before " / ", else the last folder of its working directory.
static func project_of(record: Dictionary) -> String:
	var labels = record.get("labels")
	if typeof(labels) == TYPE_DICTIONARY and typeof(labels.get("where")) == TYPE_STRING:
		return String(labels["where"]).get_slice(" / ", 0)
	var cwd = record.get("cwd")
	if typeof(cwd) == TYPE_STRING and cwd != "":
		return String(cwd).trim_suffix("/").get_file()
	return "elsewhere"


## The one-line name a card shows: the `where` label, else hc's name, else
## the address.
static func title_of(record: Dictionary) -> String:
	var labels = record.get("labels")
	if typeof(labels) == TYPE_DICTIONARY and typeof(labels.get("where")) == TYPE_STRING:
		return labels["where"]
	if typeof(record.get("name")) == TYPE_STRING:
		return record["name"]
	return String(record.get("address", "?"))


## What runs in the terminal: hc's agent name, else the foreground program.
static func program_of(record: Dictionary) -> String:
	if typeof(record.get("agent")) == TYPE_STRING:
		return record["agent"]
	var fg = record.get("foreground")
	if typeof(fg) == TYPE_DICTIONARY and typeof(fg.get("name")) == TYPE_STRING:
		return fg["name"]
	return ""


## The agent's state (working, idle, done, blocked...), or "" for a terminal
## whose program reports none. hc lists it as a string and streams it as a
## record with a `state`.
static func status_of(record: Dictionary) -> String:
	var status = record.get("status")
	if typeof(status) == TYPE_STRING:
		return status
	if typeof(status) == TYPE_DICTIONARY and typeof(status.get("state")) == TYPE_STRING:
		return status["state"]
	return ""


## When the terminal's status last changed (hc's `status_ms`), 0 for never.
static func status_ms_of(record: Dictionary) -> int:
	var ms = record.get("status_ms")
	return int(ms) if typeof(ms) in [TYPE_INT, TYPE_FLOAT] else 0


## Names one terminal for the canvas's saved view state: its address and
## when it was created, so a later terminal that reuses the address does not
## inherit what the operator did to the earlier one.
static func key_of(record: Dictionary) -> String:
	return "%s@%d" % [record.get("address", ""), int(record.get("created_ms", 0))]


## Whether closing the terminal would end work in progress, so the canvas asks
## first: an agent (it reports a status), or a command running in the shell
## (the foreground process is not the program the terminal started).
static func needs_confirm(record: Dictionary) -> bool:
	if status_of(record) != "":
		return true
	var fg = record.get("foreground")
	var argv = record.get("argv")
	if typeof(fg) != TYPE_DICTIONARY or typeof(argv) != TYPE_ARRAY or argv.is_empty():
		return false
	return String(fg.get("name", "")) != String(argv[0]).get_file()


## The task whose agent the terminal is (foreman's `fm.task` label), or "" for
## a terminal that is not a task's.
static func task_of(record: Dictionary) -> String:
	var labels = record.get("labels")
	if typeof(labels) == TYPE_DICTIONARY and typeof(labels.get("fm.task")) == TYPE_STRING:
		return labels["fm.task"]
	return ""


## Where a task's agent comes in its group: the author first, then the
## reviewer, then any other role. A task's agent with no `fm.role` is its author.
static func role_rank(record: Dictionary) -> int:
	var labels = record.get("labels")
	var role := "author"
	if typeof(labels) == TYPE_DICTIONARY and typeof(labels.get("fm.role")) == TYPE_STRING:
		role = labels["fm.role"]
	match role:
		"author":
			return 0
		"review":
			return 1
	return 2


## The terminal's grid in cells; hc reports it for every live terminal.
static func grid_of(record: Dictionary) -> Vector2i:
	return Vector2i(int(record.get("cols", 80)), int(record.get("rows", 24)))


## The label herdr-app keeps an agent's pin in (`terminal.pin`): any non-empty
## value is a pin, and an empty one removes it. The canvas writes the same label,
## so both screens agree on what is pinned.
const PIN_LABEL := "herdr.pinned"


static func is_pinned(record: Dictionary) -> bool:
	var labels = record.get("labels")
	return typeof(labels) == TYPE_DICTIONARY and String(labels.get(PIN_LABEL, "")) != ""


## The address of the terminal that started this one (`hc run` records it as
## `parent`), or "" for none. A remote terminal's parent can be a bare id, which
## names a terminal on the child's own machine.
static func parent_of(record: Dictionary) -> String:
	var parent = record.get("parent")
	if typeof(parent) != TYPE_STRING or parent == "":
		return ""
	var address := String(record.get("address", ""))
	if "/" in address and not "/" in parent:
		return address.get_base_dir() + "/" + parent
	return parent


## Whether `a` comes before `b` in a project's row: pinned first; then the
## terminals that are no task's agent; then each task's agents together, tasks
## by id, the author before the reviewer (`role_rank`); then by title.
static func before(a: Dictionary, b: Dictionary) -> bool:
	var pinned_a := is_pinned(a)
	if pinned_a != is_pinned(b):
		return pinned_a
	var ta := task_of(a)
	var tb := task_of(b)
	if ta != tb:
		# "" sorts before any id, so the loose terminals lead.
		return ta < tb
	if role_rank(a) != role_rank(b):
		return role_rank(a) < role_rank(b)
	return title_of(a) < title_of(b)
