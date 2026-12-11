## Zoom bands and level of detail. Pure.
##
## The camera's zoom puts the floor in one of four bands: overview and floor
## (isometric), live (flat, terminals run), and 1:1 (flat, at a font's snap
## zoom). The floor's tilt is one number from the zoom, so a live card is never
## skewed: it is 1 where the floor is isometric, falls to 0 across the top of
## the floor band, and is 0 from LIVE_ZOOM up.
##
## Which cards run a live terminal, and at what resolution:
## Each live card costs one `hc attach` process and one render target, so only
## cards on screen whose text could be read go live, nearest the centre first,
## at most MAX_LIVE. Readability is the height of one cell on screen, the same
## for every card whatever its grid. A card already live stays live down to a
## lower zoom than it takes to start, so a zoom that hovers at the threshold
## does not restart observers every frame.
extends RefCounted

const Cell := preload("res://src/cell.gd")

## Zoom bounds of the bands. The terminals go live at LIVE_ZOOM with a 20 px
## world cell (START_CELL_PX), the same zoom the floor is flat from.
const OVERVIEW_BELOW := 0.136
const LIVE_ZOOM := 0.25
const TILT_FULL_BELOW := 0.2
const OVERVIEW := "overview"
const FLOOR := "floor"
const LIVE := "live"
const EXACT := "1:1"

const MAX_LIVE := 12
const START_CELL_PX := 5.0
const KEEP_CELL_PX := 3.5
const MAX_TEXTURE := 4096.0
## A zoom that is a font's snap zoom is a float; this much under a cell still
## holds it.
const FIT_SLACK := 0.001
## The font sizes the operator can pick (Ctrl+= and Ctrl+-); Cell.FONT_SIZE
## is where Ctrl+0 returns.
const FONT_MIN := 8
const FONT_MAX := 60


## The addresses that should be live. `cards` is address -> world Rect2,
## `view` the visible world rect, `zoom` screen pixels per world unit,
## `live` the addresses live now, `cell_h` a cell's height in world units.
static func live_set(cards: Dictionary, view: Rect2, zoom: float, live: Dictionary, cell_h: float) -> Array:
	# Below LIVE_ZOOM the floor is tilted (at least partly), and a terminal is
	# never drawn skewed.
	if zoom < LIVE_ZOOM:
		return []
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


## The font size to render a terminal of `grid` at, for a cell that is `cell`
## screen pixels: the largest font whose cell is no taller than that and whose
## texture stays within MAX_TEXTURE, so each texel is one screen pixel. godotty
## rasters glyphs at the font size alone (a viewport scale only stretches its
## bitmap), so this is the only way to a crisp render. Only the height counts:
## cell widths are not proportional to heights, and a card whose text comes out
## a little wider or narrower than its layout cell draws its frame around the
## text it shows (Card.frame_size).
## Returns { font, scale }: `scale` is 1 when a font fits, else the factor to
## draw the nearest font at to fill the cell (below the smallest font's cell,
## or above the largest's).
static func render_font(cell: Vector2, grid: Vector2i) -> Dictionary:
	var fonts := Cell.fonts()
	var best := 0
	for font in fonts:
		if Cell.cell_px(font).y > cell.y + FIT_SLACK or _long_side(grid, font) > MAX_TEXTURE:
			break
		best = font
	var edge: int = fonts[0] if best == 0 else best
	var c := Cell.cell_px(edge)
	var fill := cell.y / c.y
	if best == 0:
		return { "font": edge, "scale": minf(fill, MAX_TEXTURE / _long_side(grid, edge)) }
	return { "font": best, "scale": fill if best == fonts[-1] else 1.0 }


## The camera zoom at which a world cell at `world_font` is exactly `font`'s
## cell high on screen, for a screen that draws `content_scale` pixels per
## canvas unit: a zoom at which `font` draws one texel per screen pixel and its
## rows fill the card's rows exactly.
static func zoom_for_font(font: int, world_font: int, content_scale: float) -> float:
	return Cell.cell_px(font).y / Cell.cell_px(world_font).y / content_scale


## The zoom a settled camera eases to: the nearest (in ratio) of the zooms at
## which some font's cell height equals the world cell's on screen, among those
## within `lo` and `hi`. A zoom outside the span of those zooms stays: no font
## draws there at its own size.
static func snap_zoom(zoom: float, world_font: int, content_scale: float, lo: float, hi: float) -> float:
	var best := zoom
	var gap := INF
	var first := INF
	var last := 0.0
	for font in Cell.fonts():
		var at := zoom_for_font(font, world_font, content_scale)
		if at < lo or at > hi:
			continue
		first = minf(first, at)
		last = maxf(last, at)
		var away := absf(log(zoom / at))
		if away < gap:
			gap = away
			best = at
	if zoom < first or zoom > last:
		return zoom
	return best


## The font one step (`dir` is 1 or -1) from `font`: the next whose cell is
## taller, since a font's size to the eye is its cell height.
static func step_font(font: int, dir: int) -> int:
	var next := clampi(font + dir, FONT_MIN, FONT_MAX)
	while next != font and next > FONT_MIN and next < FONT_MAX and Cell.cell_px(next).y == Cell.cell_px(font).y:
		next += dir
	return next


static func _long_side(grid: Vector2i, font: int) -> float:
	var px := Cell.term_px(grid, font)
	return maxf(px.x, px.y)


## The band `zoom` is in; `snapped` is whether the zoom rests at a font's snap
## zoom, which is what makes a live view 1:1.
static func band_of(zoom: float, snapped := false) -> String:
	if zoom < OVERVIEW_BELOW:
		return OVERVIEW
	if zoom < LIVE_ZOOM:
		return FLOOR
	return EXACT if snapped else LIVE


## How far the floor is tilted at `zoom`: 1 isometric, 0 flat top-down, and
## between them while the camera eases in across the top of the floor band.
static func tilt(zoom: float) -> float:
	return 1.0 - smoothstep(TILT_FULL_BELOW, LIVE_ZOOM, zoom)


## The transform from floor coordinates to the flat plane the camera looks at:
## the floor turned a quarter of a right angle and squashed to half its height
## (the usual 2:1 isometric diamond) in proportion to `tilt`. Identity at 0, so
## a flat view is the plain top-down floor.
static func floor_transform(tilt_amount: float) -> Transform2D:
	return Transform2D(0.0, Vector2(1.0, 1.0 - 0.5 * tilt_amount), 0.0, Vector2.ZERO) * Transform2D(tilt_amount * PI * 0.25, Vector2.ZERO)
