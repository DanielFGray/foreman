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

const Layout := preload("res://src/layout.gd")

const MAX_LIVE := 12
const START_CELL_PX := 5.0
const KEEP_CELL_PX := 3.5
const MAX_TEXTURE := 4096.0
## The font sizes the operator can read at (Ctrl+= and Ctrl+-); Layout.FONT_SIZE
## is where Ctrl+0 returns.
## A zoom that is a font's reading zoom is a float; this much under a cell
## still holds it.
const FIT_SLACK := 0.001
const READING_MIN := 8
const READING_MAX := 60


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


## The font size to render a terminal of `grid` at, for a cell that is `cell`
## screen pixels: the largest font whose cell fits both ways and whose texture
## stays within MAX_TEXTURE, so each texel is one screen pixel. godotty rasters
## glyphs at the font size alone (a viewport scale only stretches its bitmap),
## so this is the only way to a crisp render. What the cell leaves over, up to
## the next font's size, is a gutter of terminal background.
## Returns { font, scale }: `scale` is 1 when a font fits, else the factor to
## draw the nearest font at to fill the cell (below the smallest font's cell,
## or above the largest's).
static func render_font(cell: Vector2, grid: Vector2i) -> Dictionary:
	var fonts := Layout.fonts()
	var best := 0
	for font in fonts:
		var size := Layout.cell_px(font)
		if size.x > cell.x + FIT_SLACK or size.y > cell.y + FIT_SLACK or _long_side(grid, font) > MAX_TEXTURE:
			break
		best = font
	var edge: int = fonts[0] if best == 0 else best
	var c := Layout.cell_px(edge)
	var fill := minf(cell.x / c.x, cell.y / c.y)
	if best == 0:
		return { "font": edge, "scale": minf(fill, MAX_TEXTURE / _long_side(grid, edge)) }
	return { "font": best, "scale": fill if best == fonts[-1] else 1.0 }


## The camera zoom at which a cell is exactly `font`'s on screen, for a screen
## that draws `content_scale` pixels per canvas unit: the reading zoom.
static func zoom_for_font(font: int, content_scale: float) -> float:
	var c := Layout.cell_px(font)
	return maxf(c.x / Layout.CELL.x, c.y / Layout.CELL.y) / content_scale


## The reading font one step (`dir` is 1 or -1) from `font`: the next whose
## cell is taller, since a reading size is a cell height.
static func step_font(font: int, dir: int) -> int:
	var next := clampi(font + dir, READING_MIN, READING_MAX)
	while next != font and next > READING_MIN and next < READING_MAX and Layout.cell_px(next).y == Layout.cell_px(font).y:
		next += dir
	return next


static func _long_side(grid: Vector2i, font: int) -> float:
	var px := Layout.term_px(grid, font)
	return maxf(px.x, px.y)
