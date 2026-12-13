## One project's line on the canvas: where its tokens go and which agents
## stand on each token's dot, from a Factory value (`factory-view.ts`) and the project's laid-out
## drawing (`DrawingView`, from the Pipeline stream). Pure.
##
## foreman places each block (the drawing's x, y, w, h) and each task (the
## token's `node`); this file only puts things inside or under those places.
## The drawing is in foreman's pixels. Every project draws its own line, at
## the scale that fits the line to its project's region (`fit_scale`), so a
## long pipeline does not make its region wider than its terminals.
extends RefCounted

const Terminals := preload("res://src/terminals.gd")

## The largest scale a line is drawn at: a block is then about as wide as the
## card of the agent working at it. A short line in a wide region stops here.
const SCALE := 8.0
## A token's side, in drawing pixels, when its block has room (the herdr
## floor's TOKEN).
const TOKEN := 12.0


## The scale that draws `drawing` `width` world units wide, at most SCALE.
static func fit_scale(drawing: Dictionary, width: float) -> float:
	var drawn := float(drawing["width"])
	if drawn <= 0.0:
		return SCALE
	return minf(SCALE, width / drawn)


static func box_of(factory: Dictionary, project: String) -> Variant:
	for box in factory["boxes"]:
		if box["project"] == project:
			return box
	return null


## The drawn block that stands for pipeline node `node`: the block itself, or
## the composite whose expansion covers it. Null when the drawing has none.
static func block_of(drawing: Dictionary, node) -> Variant:
	if node == null:
		return null
	for block in drawing["blocks"]:
		if block["id"] == node or node in block.get("covers", []):
			return block
	return null


static func rect_of(block: Dictionary) -> Rect2:
	return Rect2(block["x"], block["y"], block["w"], block["h"])


## Where each token stands, in drawing pixels: { key: { at, side, state, block } }.
## A block's tokens share its rect in a grid of equal cells, shrinking below
## TOKEN when there are too many to fit, so every token stays inside the block
## foreman placed it at. A token at no block (blocked, landed, or a node this
## drawing lacks) is left out.
static func token_places(box: Dictionary, drawing: Dictionary) -> Dictionary:
	var by_block := {}
	for token in box["tokens"]:
		var block = block_of(drawing, token["node"])
		if block == null:
			continue
		if not by_block.has(block["id"]):
			by_block[block["id"]] = { "rect": rect_of(block), "tokens": [] }
		by_block[block["id"]]["tokens"].append(token)
	var out := {}
	for id in by_block:
		var rect: Rect2 = by_block[id]["rect"]
		var tokens: Array = by_block[id]["tokens"]
		var n := tokens.size()
		var cols := maxi(1, ceili(sqrt(n * rect.size.x / maxf(rect.size.y, 1.0))))
		var rows := ceili(float(n) / cols)
		var cell := Vector2(rect.size.x / cols, rect.size.y / rows)
		var side := minf(TOKEN, minf(cell.x, cell.y) * 0.8)
		for i in n:
			var at := rect.position + Vector2((i % cols + 0.5) * cell.x, (i / cols + 0.5) * cell.y)
			out[tokens[i]["key"]] = { "at": at, "side": side, "state": tokens[i]["state"], "block": id }
	return out


## Drawn task key -> the live terminal named by the token, if any.
static func drawn_tasks(box: Dictionary, drawing: Dictionary) -> Dictionary:
	var drawn := {}
	for token in box["tokens"]:
		if block_of(drawing, token["node"]) != null:
			drawn[token["key"]] = token["terminal"]
	return drawn


## A token's explicit terminal takes precedence over its label, then ancestry.
## A hand terminal with no drawn task stays in the strip.
static func dot_agents(drawn: Dictionary, terminals: Dictionary) -> Dictionary:
	var owner := {}
	for key in drawn:
		if drawn[key] != null and terminals.has(drawn[key]):
			owner[drawn[key]] = key
	for address in terminals:
		var task := Terminals.task_of(terminals[address])
		if drawn.has(task) and not owner.has(address):
			owner[address] = task
	var out := {}
	for address in terminals:
		var key := _nearest_task(address, terminals, owner)
		if key != "":
			out.get_or_add(key, []).append(address)
	return out


## Stop after at most one visit per terminal, even when parents form a cycle.
static func _nearest_task(address: String, terminals: Dictionary, owner: Dictionary) -> String:
	for i in terminals.size():
		if owner.has(address):
			return owner[address]
		if not terminals.has(address):
			break
		address = Terminals.parent_of(terminals[address])
	return ""


## The token whose square holds `point`, '' when none does. `drawn` is
## { key: { at: Vector2, side: float } }: each token's centre and side, as drawn
## (`Stage.drawn_tokens`), in the space `point` is in. `slack` grows every
## square on each side, so a dot too small to aim at can still be hit. Where
## squares overlap, the token whose centre is nearest wins.
static func token_at(drawn: Dictionary, point: Vector2, slack := 0.0) -> String:
	var best := ""
	var best_distance := INF
	var keys := drawn.keys()
	keys.sort()
	for key in keys:
		var half: float = drawn[key]["side"] * 0.5 + slack
		for at in drawn[key].get("centres", [drawn[key]["at"]]):
			if absf(point.x - at.x) > half or absf(point.y - at.y) > half:
				continue
			var distance := point.distance_squared_to(at)
			if distance < best_distance:
				best = key
				best_distance = distance
	return best


## The token `key` of the box, or null when the box has none.
static func token_of(box: Dictionary, key: String) -> Variant:
	for token in box["tokens"]:
		if token["key"] == key:
			return token
	return null


## What a token says when hovered: its title, then its id, step and the time
## it has spent in the step. `now` is Unix seconds.
static func tooltip_text(token: Dictionary, now: float) -> String:
	return "%s\n%s · step %s · %s" % [token["label"], token["key"], token["node"] if token["node"] != null else "-", elapsed_text(token["startedAt"], now)]


## How long since `started_at` (an ISO instant, or null): `45s`, `12m`, `3h 5m`,
## `2d 4h`. The same words as the task detail panel's (`plugins/src/duration.ts`).
static func elapsed_text(started_at, now: float) -> String:
	if started_at == null:
		return "not started"
	var seconds := maxi(0, int(now - Time.get_unix_time_from_datetime_string(started_at)))
	var minutes := seconds / 60
	var hours := minutes / 60
	if seconds < 60:
		return "%ds" % seconds
	if minutes < 60:
		return "%dm" % minutes
	if hours < 24:
		return "%dh %dm" % [hours, minutes % 60]
	return "%dd %dh" % [hours / 24, hours % 24]
