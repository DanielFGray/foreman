## What needs the operator, from the hc terminals and foreman's Factory
## reading. Pure: every function maps readings to answers, so the order of
## the cycle, a project's colour and the alerts to raise are tested without a
## display. `attention_layer.gd` is the node that draws and sounds them.
##
## A terminal's state is the program's own report (hc's `status`). hc counts a
## `turn` for each time the status left `working`, and herdr-app keeps the last
## turn the operator saw in the terminal's `herdr.seen` label. A `done` whose
## turn is above that label finished while nobody looked; herdr-app shows a
## `done` that was seen as `idle`, and so does this module (`state_of`).
extends RefCounted

const Terminals := preload("res://src/terminals.gd")

## The label herdr-app keeps the last seen turn in. The canvas writes the same
## label when the operator looks at a terminal, so both screens agree.
const SEEN_LABEL := "herdr.seen"

## How urgent each state is: blocked > done > working > idle. `error` is as
## urgent as `blocked`: the program stopped and only the operator can say what
## happens next.
const RANK := { "blocked": 4, "error": 4, "done": 3, "working": 2, "idle": 1 }


static func rank(state: String) -> int:
	return RANK.get(state, 0)


## The turn count hc reports for the terminal.
static func turn_of(record: Dictionary) -> int:
	return int(record.get("turn", 0))


## The last turn the operator saw, or 0 when no screen has written the label.
static func seen_turn(record: Dictionary) -> int:
	var labels = record.get("labels")
	if typeof(labels) != TYPE_DICTIONARY:
		return 0
	return String(labels.get(SEEN_LABEL, "0")).to_int()


## Whether the terminal has a turn the operator has not looked at.
static func is_unseen(record: Dictionary) -> bool:
	return turn_of(record) > seen_turn(record)


## The state the canvas draws: the reported one, except that a `done` the
## operator has seen is `idle`. "" for a program that reports none.
static func state_of(record: Dictionary) -> String:
	var state := Terminals.status_of(record)
	if state == "done" and not is_unseen(record):
		return "idle"
	return state


## Whether the terminal waits for the operator: it is blocked or in error, or
## it finished a turn the operator has not seen.
static func needs_operator(record: Dictionary) -> bool:
	return rank(state_of(record)) >= RANK["done"]


## The most urgent of `states` ("" for none).
static func strongest(states: Array) -> String:
	var best := ""
	for state in states:
		if rank(state) > rank(best):
			best = state
	return best


## Each project's most urgent state and how many of its terminals need the
## operator: { project: { state, needs } }. A project whose terminals report
## nothing is left out.
static func project_states(terminals: Dictionary) -> Dictionary:
	var out := {}
	for address in terminals:
		var record: Dictionary = terminals[address]
		var state := state_of(record)
		if state == "":
			continue
		var project := Terminals.project_of(record)
		var entry: Dictionary = out.get(project, { "state": "", "needs": 0 })
		entry["state"] = strongest([entry["state"], state])
		if needs_operator(record):
			entry["needs"] += 1
		out[project] = entry
	return out


## Everything that needs the operator, oldest first, as items
## `{ id, kind, address | key, project, since }`. A card item is a terminal
## that needs the operator, since the program last changed its status
## (`status_ms`). A token item is a task of the Factory with an alert about it;
## `alert_since` says when the canvas first saw that alert (a Factory alert has
## no time of its own). A task whose agent's terminal already stands in the
## queue is that card's item, not a second one.
static func queue(terminals: Dictionary, factory: Dictionary, alert_since := {}) -> Array:
	var items := []
	var carded := {}
	for address in terminals:
		if needs_operator(terminals[address]):
			carded[address] = true
			items.append({
				"id": address, "kind": "card", "address": address,
				"project": Terminals.project_of(terminals[address]),
				"since": int(terminals[address].get("status_ms", 0)),
			})
	for alert in factory.get("alerts", []):
		if alert.get("scope") != "task" or alert.get("key") == null:
			continue
		var key: String = alert["key"]
		var token = token_of(factory, key)
		if token != null and token["terminal"] != null and carded.has(token["terminal"]):
			continue
		items.append({
			"id": "token:" + key, "kind": "token", "key": key,
			"project": alert.get("project") if alert.get("project") != null else "",
			"since": int(alert_since.get(key, 0)),
		})
	items.sort_custom(func(a, b): return _before(a, b))
	return items


static func token_of(factory: Dictionary, key: String) -> Variant:
	for box in factory.get("boxes", []):
		for token in box["tokens"]:
			if token["key"] == key:
				return token
	return null


## The keys of the Factory's task alerts.
static func alert_keys(factory: Dictionary) -> Array:
	var keys := []
	for alert in factory.get("alerts", []):
		if alert.get("scope") == "task" and alert.get("key") != null:
			keys.append(alert["key"])
	return keys


## The first item after `after` (an item, or null before the first jump) in
## `items`' order, wrapping to the oldest. Null when `items` is empty. A cursor
## that left the queue (the operator answered it) still orders correctly,
## because it is compared as a value.
static func next_in(items: Array, after: Variant) -> Variant:
	if items.is_empty():
		return null
	if after != null:
		for item in items:
			if _before(after, item):
				return item
	return items[0]


## The queue's order: oldest first, ties by id.
static func _before(a: Dictionary, b: Dictionary) -> bool:
	if a["since"] != b["since"]:
		return a["since"] < b["since"]
	return String(a["id"]) < String(b["id"])


## What `noted` becomes, and which terminals to alert about, after a reading.
## `noted` maps an address to the key of the thing that needs the operator
## (a block at its `status_ms`, a done at its turn); null before the first
## reading, which only sets the baseline so a restart does not ring for what
## already waited. A terminal alerts once per key and again after it stops
## needing the operator. Returns { noted, raised: [{ address, kind, record }] }
## where kind is "blocked" (also for error) or "done".
static func arrivals(noted: Variant, terminals: Dictionary) -> Dictionary:
	var next := {}
	var raised := []
	for address in terminals:
		var record: Dictionary = terminals[address]
		if not needs_operator(record):
			continue
		var state := state_of(record)
		var kind := "done" if state == "done" else "blocked"
		var key := "%s@%d" % [kind, int(record.get("status_ms", 0)) if kind == "blocked" else turn_of(record)]
		next[address] = key
		if noted != null and noted.get(address) != key:
			raised.append({ "address": address, "kind": kind, "record": record })
	return { "noted": next, "raised": raised }


## The terminals to draw: all of them except those the operator settled that do
## not need the operator. `settled` maps `Terminals.key_of` to true.
static func shown(terminals: Dictionary, settled: Dictionary) -> Dictionary:
	if settled.is_empty():
		return terminals
	var out := {}
	for address in terminals:
		var record: Dictionary = terminals[address]
		if not (settled.has(Terminals.key_of(record)) and not needs_operator(record)):
			out[address] = record
	return out


## `settled` without the terminals that need the operator again (a settled
## terminal comes back when it does), and without those hc no longer lists.
static func unsettled(settled: Dictionary, terminals: Dictionary) -> Dictionary:
	var live := {}
	for address in terminals:
		live[Terminals.key_of(terminals[address])] = needs_operator(terminals[address])
	var out := {}
	for key in settled:
		if live.has(key) and not live[key]:
			out[key] = true
	return out
