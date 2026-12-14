## What stands on the floor, as plain data from what the canvas knows: the
## towers (a project's activity, a block's stack of tokens), the belts between
## projects and the labels to place. Pure, so a test can read the heights and
## counts the screen is drawn from.
##
## Everything here is in floor units. The nodes that draw it turn those into
## the flat plane the camera looks at (`Bands.floor_transform`).
extends RefCounted

const Attention := preload("res://src/attention.gd")
const FloorPlan := preload("res://src/floor_plan.gd")
const Heights := preload("res://src/heights.gd")
const Line := preload("res://src/line.gd")
const Links := preload("res://src/links.gd")
const Terminals := preload("res://src/terminals.gd")

## Label priorities: a label that collides with a higher one is dropped.
const P_NEEDS := 90
const P_SELECTED := 80
const P_DECK := 75
const P_PROJECT := 70
const P_STATS := 60
const P_BLOCK := 50
const P_CARD := 30


## `model` holds:
## - boxes: arrange's [{ name, rect, origin }]
## - factory: the latest reading ({} until it arrives)
## - lines: project -> { drawing, origin, scale, tokens }: where each
##   project's line stands, the scale it is drawn at, its drawing and
##   `Line.token_places` for it
## - terminals: address -> hc record the cards show; places: address -> Rect2
## - live: address -> true for a card that draws its own title
## - selected: the selected card's address, "" for none
## - decks: `FloorPlan.arrange_family`'s decks (none on the flat floor)
## - dots: token key -> its agents bottom to top (`Line.dot_agents` in
##   `FloorPlan.deck_order`): each stands as a deck on its dot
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
		var needs: int = int(entry.get("needs", 0))
		var fbox = Line.box_of(factory, name) if not factory.is_empty() else null
		var rect: Rect2 = box["rect"]
		var tower := "project:" + name
		towers.append({
			"id": tower, "kind": "project", "project": name,
			"rect": FloorPlan.tower_rect(rect),
			"height": Heights.tower(entry, fbox),
			"state": Heights.state_of(entry, fbox), "needs": needs, "tokens": [],
		})
		# The name carries the count of what waits for the operator, so the two
		# are one rectangle and one placement. It stands where the project's
		# world view stands, at the left of the header, and the view covers it.
		var head := rect.position + Vector2(FloorPlan.PROJECT_HEADER_X, FloorPlan.PROJECT_HEADER_Y)
		labels.append({ "id": "name:" + name, "text": name if needs == 0 else "%s · %d need you" % [name, needs], "at": head, "dy": 0.0, "px": 15.0, "priority": P_NEEDS if needs > 0 else P_PROJECT, "kind": "project" })
		var stats := stats_text(fbox)
		if stats != "":
			labels.append({ "id": "stats:" + name, "text": stats, "at": head, "dy": 24.0, "px": 12.0, "priority": P_STATS, "kind": "stats" })
	for project in model["lines"]:
		var line: Dictionary = model["lines"][project]
		towers.append_array(_block_towers(project, line, model.get("dots", {}), model["terminals"]))
		# Every block's id shows once the block is as wide on screen as the
		# id: a line far off is its shapes alone, and its ids rise as the
		# camera nears.
		for block in line["drawing"]["blocks"]:
			var r := Line.rect_of(block)
			var area := Rect2(line["origin"] + r.position * line["scale"], r.size * line["scale"])
			labels.append({ "id": "block:%s:%s" % [project, block["id"]], "text": block["id"], "at": area.position, "dy": -2.0, "px": 12.0, "priority": P_BLOCK, "kind": "block", "within": area })
	labels.append_array(_dot_counts(model.get("dots", {})))
	# A deck names its top card and counts its cards; the cards under it are hidden.
	var under := {}
	for deck in model.get("decks", []):
		var top: String = deck["cards"][-1]
		for address in deck["cards"]:
			if address != top:
				under[address] = true
		labels.append({ "id": "deck:" + top, "text": "%d" % deck["cards"].size(), "at": deck["rect"].position + Vector2(deck["rect"].size.x, 0), "dy": -4.0, "px": 14.0, "priority": P_DECK, "kind": "deck" })
	for address in model["places"]:
		if model["live"].has(address) or under.has(address):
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
		var lane: String = token.get("lane", "")
		lanes[lane] = lanes.get(lane, 0) + 1
	var parts := []
	for pair in [["queue", "queued"], ["authoring", "writing"], ["review", "in review"], ["blocked", "blocked"], ["needs-you", "need you"]]:
		if lanes.get(pair[0], 0) > 0:
			parts.append("%d %s" % [lanes[pair[0]], pair[1]])
	return " · ".join(parts)


## The renderer anchors each count at the top card after lifting the tower.
static func _dot_counts(dots: Dictionary) -> Array:
	var labels := []
	for key in dots:
		if dots[key].size() > 1:
			labels.append({ "id": "dot:" + key, "text": str(dots[key].size()), "dot": key, "dy": -8.0, "px": 12.0, "priority": P_DECK, "kind": "deck" })
	return labels


## A stack on each block of `project`'s line that holds tokens, as towers
## whose tokens stand on top. Each token carries its deck: its agents' states
## and addresses, bottom to top (`dots`), empty for a task with no agent.
static func _block_towers(project: String, line: Dictionary, dots: Dictionary, terminals: Dictionary) -> Array:
	var drawing: Dictionary = line["drawing"]
	var scale: float = line["scale"]
	var by_block := {}
	for key in line["tokens"]:
		var place: Dictionary = line["tokens"][key]
		if not by_block.has(place["block"]):
			by_block[place["block"]] = []
		by_block[place["block"]].append({
			"key": key,
			"at": line["origin"] + place["at"] * scale,
			"side": place["side"] * scale,
			"state": place["state"],
			"deck": dots.get(key, []).map(func(address): return { "address": address, "state": Attention.state_of(terminals[address]) }),
		})
	var out := []
	for block in drawing["blocks"]:
		if not by_block.has(block["id"]):
			continue
		var r := Line.rect_of(block)
		out.append({
			"id": "block:%s:%s" % [project, block["id"]], "kind": "block", "project": project, "block": block["id"], "block_kind": block["kind"],
			"rect": Rect2(line["origin"] + r.position * scale, r.size * scale),
			"height": Heights.stack(by_block[block["id"]].size()),
			"state": "", "needs": 0, "tokens": by_block[block["id"]],
		})
	return out
