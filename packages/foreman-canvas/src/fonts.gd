## The canvas's text font. Signed-distance-field rendering keeps titles sharp
## at every zoom, where a bitmap font would blur when the camera moves close.
extends RefCounted

static var _ui: Font


static func ui() -> Font:
	if _ui == null:
		var font := SystemFont.new()
		font.font_names = PackedStringArray(["JetBrains Mono", "Inter", "DejaVu Sans Mono", "monospace"])
		font.multichannel_signed_distance_field = true
		font.msdf_pixel_range = 16
		_ui = font
	return _ui
