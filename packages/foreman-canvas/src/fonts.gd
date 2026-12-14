## The canvas's faces and the HUD's type scale. Signed-distance-field
## rendering keeps the floor's titles sharp at every zoom, where a bitmap font
## would blur when the camera moves close.
##
## The HUD reads in two faces: the body face (Godot's own sans) for words, and
## the mono face (`ui`, JetBrains Mono when installed) for figures and ids, so
## columns of numbers line up. Its sizes are a scale of four, named by role:
## a panel's title, body text, a label above or beside a figure, and a figure.
extends RefCounted

## The HUD's type scale, in pixels.
const TITLE := 16
const BODY := 14
const LABEL := 12
const FIGURE := 13

static var _ui: Font
static var _bold: Font


## The mono face: the floor's labels, and the HUD's figures and ids.
static func ui() -> Font:
	if _ui == null:
		var font := SystemFont.new()
		font.font_names = PackedStringArray(["JetBrains Mono", "Inter", "DejaVu Sans Mono", "monospace"])
		font.multichannel_signed_distance_field = true
		font.msdf_pixel_range = 16
		_ui = font
	return _ui


## A copy of `font` drawn from a signed distance field, so it stays sharp at
## any scale: text that stands on the floor scales with it.
static func sharp(font: Font) -> Font:
	if font is FontVariation:
		var variation: FontVariation = font.duplicate()
		variation.base_font = sharp(font.base_font)
		return variation
	var copy = font.duplicate()
	copy.multichannel_signed_distance_field = true
	copy.msdf_pixel_range = 16
	return copy


## The body face, emboldened: a panel's title.
static func bold() -> Font:
	if _bold == null:
		var font := FontVariation.new()
		font.base_font = ThemeDB.fallback_font
		font.variation_embolden = 0.6
		_bold = font
	return _bold
