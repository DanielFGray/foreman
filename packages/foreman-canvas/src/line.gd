## One project's line on the canvas: where its tokens and its agents' cards
## go, from a Factory value (`factory-view.ts`) and the project's laid-out
## drawing (`DrawingView`, from the Pipeline stream). Pure.
##
## foreman places each block (the drawing's x, y, w, h) and each task (the
## token's `node`); this file only puts things inside or under those places.
## The drawing is in foreman's pixels. Every project draws its own line, at
## the scale that fits the line to its project's region (`fit_scale`), so a
## long pipeline does not make its region wider than its terminals.
extends RefCounted

## The largest scale a line is drawn at: a block is then about as wide as the
## card of the agent working at it. A short line in a wide region stops here.
const SCALE := 8.0
## A token's side, in drawing pixels, when its block has room (the herdr
## floor's TOKEN).
const TOKEN := 12.0
## How far below the drawing the agents' cards stand, and the gap between two.
const CARD_DROP := 400.0
const CARD_GAP := 60.0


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
		var at: Vector2 = drawn[key]["at"]
		var half: float = drawn[key]["side"] * 0.5 + slack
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
## `2d 4h`. The same words as the task card's (`plugins/task-card/card.ts`).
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


## Where the card of each token's agent stands, in world units from the
## line's top-left, with the drawing drawn `scale` times larger:
## { terminal: { at: Vector2, block: id } }, and the leader from each block
## with cards to the top of its cards. Cards stand in a group under their
## block, the group's middle under the block's middle, pushed right only as
## far as it takes to clear the group before it. `sizes` holds the card size
## of each terminal the canvas has; a token whose terminal is not there, or
## whose block the drawing lacks, has no card.
## Returns { cards, leaders: [{ block, from, to }], size }.
static func card_places(box: Dictionary, drawing: Dictionary, sizes: Dictionary, scale: float) -> Dictionary:
	var top := float(drawing["height"]) * scale + CARD_DROP
	var cards := {}
	var leaders := []
	var right := -INF
	var size := Vector2(float(drawing["width"]), float(drawing["height"])) * scale
	for group in _card_groups(box, drawing, sizes):
		var id: String = group["block"]["id"]
		var grid: Dictionary = group["grid"]
		var left := maxf(_mid_x(group["block"]) * scale - grid["size"].x * 0.5, right + CARD_GAP)
		for terminal in group["terminals"]:
			cards[terminal] = { "at": Vector2(left, top) + grid["places"][terminal], "block": id }
		var block_rect := rect_of(group["block"])
		leaders.append({
			"block": id,
			"from": Vector2(block_rect.get_center().x, block_rect.end.y) * scale,
			"to": Vector2(left + grid["size"].x * 0.5, top),
		})
		right = left + grid["size"].x
		size = size.max(Vector2(right, top + grid["size"].y))
	return { "cards": cards, "leaders": leaders, "size": size }


## How wide the line's agent cards stand when their groups stand side by
## side: the least width the line is drawn at, so its cards stay under it.
static func cards_width(box: Dictionary, drawing: Dictionary, sizes: Dictionary) -> float:
	var width := 0.0
	for group in _card_groups(box, drawing, sizes):
		width += (CARD_GAP if width > 0.0 else 0.0) + group["grid"]["size"].x
	return width


## The groups of agent cards, one per block with cards, in the order of their
## blocks along the line: [{ block, terminals, grid }].
static func _card_groups(box: Dictionary, drawing: Dictionary, sizes: Dictionary) -> Array:
	var by_block := {}
	for token in box["tokens"]:
		var terminal = token["terminal"]
		var block = block_of(drawing, token["node"])
		if terminal == null or block == null or not sizes.has(terminal):
			continue
		if not by_block.has(block["id"]):
			by_block[block["id"]] = { "block": block, "terminals": [] }
		if terminal not in by_block[block["id"]]["terminals"]:
			by_block[block["id"]]["terminals"].append(terminal)
	var groups := by_block.values()
	groups.sort_custom(func(a, b): return _mid_x(a["block"]) < _mid_x(b["block"]))
	for group in groups:
		group["terminals"].sort()
		group["grid"] = _grid(group["terminals"], sizes)
	return groups


static func _mid_x(block: Dictionary) -> float:
	return float(block["x"]) + float(block["w"]) * 0.5


## A group's cards in rows of about the square root of their count.
static func _grid(members: Array, sizes: Dictionary) -> Dictionary:
	var per_row := maxi(1, ceili(sqrt(members.size())))
	var places := {}
	var x := 0.0
	var y := 0.0
	var row_h := 0.0
	var width := 0.0
	for i in members.size():
		if i > 0 and i % per_row == 0:
			x = 0.0
			y += row_h + CARD_GAP
			row_h = 0.0
		var s: Vector2 = sizes[members[i]]
		places[members[i]] = Vector2(x, y)
		x += s.x + CARD_GAP
		width = maxf(width, x - CARD_GAP)
		row_h = maxf(row_h, s.y)
	return { "places": places, "size": Vector2(width, y + row_h) }
