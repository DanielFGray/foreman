## What stands on the floor, as plain data from what the canvas knows: the
## towers (a project's activity, a block's stack of tokens), the belts between
## projects and the labels to place. Pure, so a test can read the heights and
## counts the screen is drawn from.
##
## Everything here is in floor units. The nodes that draw it turn those into
## the flat plane the camera looks at (`Bands.floor_transform`).
extends RefCounted

const Attention := preload("res://src/attention.gd")
const Heights := preload("res://src/heights.gd")
const Line := preload("res://src/line.gd")
const Links := preload("res://src/links.gd")
const Terminals := preload("res://src/terminals.gd")

## A project's tower is a square this long, at the right end of its header.
const TOWER_SIDE := 300.0
const TOWER_INSET := Vector2(60.0, 30.0)

## Label priorities: a label that collides with a higher one is dropped.
const P_NEEDS := 90
const P_SELECTED := 80
const P_PROJECT := 70
const P_STATS := 60
const P_BLOCK := 50
const P_GROUP := 40
const P_CARD := 30


## `model` holds:
## - boxes: arrange's [{ name, rect, origin }]
## - factory, drawing: the latest readings ({} until they arrive)
## - line: { project, origin, tokens } where the line's drawing stands and
##   `Line.token_places` for it, or {}
## - terminals: address -> hc record the cards show; places: address -> Rect2
## - live: address -> true for a card that draws its own title
## - selected: the selected card's address, "" for none
## - groups: `FloorPlan.task_groups`
## - needs: project -> how many factory tasks need the operator
## Returns { towers, belts, labels }.
static func build(model: Dictionary) -> Dictionary:
	var states := Attention.project_states(model["terminals"])
	var factory: Dictionary = model["factory"]
	var regions := {}
	var towers := []
	var labels := []
	for box in model["boxes"]:
		regions[box["name"]] = box["rect"]
		var name: String = box["name"]
		var entry: Dictionary = states.get(name, {})
		var needs: int = int(entry.get("needs", 0)) + int(model["needs"].get(name, 0))
		if needs > 0:
			entry = { "state": "blocked", "needs": needs }
		var fbox = Line.box_of(factory, name) if not factory.is_empty() else null
		var rect: Rect2 = box["rect"]
		towers.append({
			"id": "project:" + name, "kind": "project", "project": name,
			"rect": Rect2(Vector2(rect.end.x - TOWER_INSET.x - TOWER_SIDE, rect.position.y + TOWER_INSET.y), Vector2(TOWER_SIDE, TOWER_SIDE)),
			"height": Heights.tower(entry, fbox),
			"state": entry.get("state", "idle"), "needs": needs, "tokens": [],
		})
		if needs > 0:
			labels.append({ "id": "mark:" + name, "text": str(needs), "at": Vector2(rect.end.x, rect.position.y), "dy": -6.0, "px": 14.0, "priority": P_NEEDS, "kind": "mark" })
		labels.append({ "id": "name:" + name, "text": name, "at": Vector2(rect.get_center().x, rect.position.y), "dy": 0.0, "px": 15.0, "priority": P_PROJECT, "kind": "project" })
		var stats := stats_text(fbox)
		if stats != "":
			labels.append({ "id": "stats:" + name, "text": stats, "at": Vector2(rect.get_center().x, rect.position.y), "dy": 18.0, "px": 12.0, "priority": P_STATS, "kind": "stats" })
	var line: Dictionary = model["line"]
	if not line.is_empty():
		towers.append_array(_block_towers(model, line))
		for tower in towers:
			if tower["kind"] == "block":
				labels.append({ "id": tower["id"], "text": tower["block"], "at": tower["rect"].position, "dy": -2.0, "px": 12.0, "priority": P_BLOCK, "kind": "block" })
	for group in model["groups"]:
		labels.append({ "id": "group:%s:%s" % [group["project"], group["task"]], "text": group["task"], "at": group["anchor"].position, "dy": -4.0, "px": 12.0, "priority": P_GROUP, "kind": "group" })
	for address in model["places"]:
		if model["live"].has(address):
			continue
		var hot: bool = Attention.needs_operator(model["terminals"].get(address, {}))
		var priority := P_NEEDS if hot else (P_SELECTED if address == model["selected"] else P_CARD)
		labels.append({ "id": "card:" + address, "text": Terminals.title_of(model["terminals"].get(address, {})), "at": model["places"][address].position, "dy": 14.0, "px": 11.0, "priority": priority, "kind": "card" })
	return { "towers": towers, "belts": Links.belts(factory.get("links", []), regions), "labels": labels }


## The one row of counts a project's box shows: what waits, works and is
## blocked. "" for a project with nothing.
static func stats_text(fbox: Variant) -> String:
	if fbox == null:
		return ""
	var lanes := {}
	for token in fbox["tokens"]:
		lanes[token["lane"]] = lanes.get(token["lane"], 0) + 1
	var parts := []
	for pair in [["queue", "queued"], ["authoring", "writing"], ["review", "in review"], ["blocked", "blocked"], ["needs-you", "need you"]]:
		if lanes.get(pair[0], 0) > 0:
			parts.append("%d %s" % [lanes[pair[0]], pair[1]])
	return " · ".join(parts)


## A stack on each block of the line that holds tokens, as towers whose tokens
## stand on top.
static func _block_towers(model: Dictionary, line: Dictionary) -> Array:
	var drawing: Dictionary = model["drawing"]
	var by_block := {}
	for key in line["tokens"]:
		var place: Dictionary = line["tokens"][key]
		if not by_block.has(place["block"]):
			by_block[place["block"]] = []
		by_block[place["block"]].append({
			"key": key,
			"at": line["origin"] + place["at"] * Line.SCALE,
			"side": place["side"] * Line.SCALE,
			"state": place["state"],
		})
	var out := []
	for block in drawing["blocks"]:
		if not by_block.has(block["id"]):
			continue
		var r := Line.rect_of(block)
		out.append({
			"id": "block:%s:%s" % [line["project"], block["id"]], "kind": "block", "project": line["project"], "block": block["id"], "block_kind": block["kind"],
			"rect": Rect2(line["origin"] + r.position * Line.SCALE, r.size * Line.SCALE),
			"height": Heights.stack(by_block[block["id"]].size()),
			"state": "", "needs": 0, "tokens": by_block[block["id"]],
		})
	return out
