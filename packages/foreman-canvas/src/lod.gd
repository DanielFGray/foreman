## Level of detail: which cards run a live terminal, and at what resolution.
## Pure.
##
## Each live card costs one `hc attach` process and one render target, so only
## cards on screen whose text could be read go live, nearest the centre first,
## at most MAX_LIVE. Readability is the height of one cell on screen, the same
## for every card whatever its grid. A card already live stays live down to a
## lower zoom than it takes to start, so a zoom that hovers at the threshold
## does not restart observers every frame.
extends RefCounted

const MAX_LIVE := 12
const START_CELL_PX := 5.0
const KEEP_CELL_PX := 3.5
const MAX_TEXTURE := 4096.0
const SCALES := [0.5, 1.0, 1.5, 2.0, 3.0]


## The addresses that should be live. `cards` is address -> world Rect2,
## `view` the visible world rect, `zoom` screen pixels per world unit,
## `live` the addresses live now, `cell_h` a cell's height in world units.
static func live_set(cards: Dictionary, view: Rect2, zoom: float, live: Dictionary, cell_h: float) -> Array:
	var centre := view.get_center()
	var picked := []
	for address in cards:
		var rect: Rect2 = cards[address]
		if not rect.intersects(view):
			continue
		var need := KEEP_CELL_PX if live.has(address) else START_CELL_PX
		if cell_h * zoom < need:
			continue
		picked.append(address)
	picked.sort_custom(func(a, b): return cards[a].get_center().distance_squared_to(centre) < cards[b].get_center().distance_squared_to(centre))
	return picked.slice(0, MAX_LIVE)


## The render scale for a terminal of `logical` pixels seen at `zoom`: the
## smallest step that is at least the zoom, so text stays sharp, and no
## larger than keeps the texture within MAX_TEXTURE on its long side.
static func render_scale(zoom: float, logical: Vector2) -> float:
	var want: float = SCALES[-1]
	for s in SCALES:
		if s >= zoom:
			want = s
			break
	var cap := MAX_TEXTURE / maxf(logical.x, logical.y)
	return maxf(SCALES[0], minf(want, cap))
