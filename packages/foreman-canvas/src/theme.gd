## The canvas's colours, as one theme: named roles, each a colour. Every colour
## the floor draws, and the palette, foreground, background and cursor of every
## terminal, come from the theme named by `current`. A theme is plain data, so
## a settings panel can switch it by changing `current` (a card reads it when
## it builds a terminal; the floor reads it as it draws).
##
## A theme has three parts:
##   "colours"   role -> hex colour (`#rrggbb`, or `#rrggbbaa` for a see-through one)
##   "ansi"      the terminal's 16 colours, in ANSI order (see ANSI_NAMES)
##   "semantic"  role -> the name of another role: what the floor means by a
##               colour (a status, a token state, a close button) says which
##               base colour carries it, so the meaning follows the theme
##
## The ANSI colours are also roles, by their names ("red", "bright_blue").
## godotty has no palette property, so a terminal is coloured the way any
## terminal is: by the OSC 4, 10, 11 and 12 sequences `terminal_setup()` prints.
extends RefCounted

const ANSI_NAMES := [
	"black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
	"bright_black", "bright_red", "bright_green", "bright_yellow",
	"bright_blue", "bright_magenta", "bright_cyan", "bright_white",
]

const THEMES := {
	"one-dark": {
		"colours": {
			# The terminal and the card's body.
			"background": "#1a1b21",
			"foreground": "#d7dae0",
			"cursor": "#f0c674",
			# The card's chrome and text.
			"surface": "#262832",
			"raised": "#30333f",
			"border": "#363a46",
			"text": "#d7dae0",
			"text_bright": "#ffffff",
			"muted": "#8b92a5",
			"label": "#aab2c5",
			"shadow": "#00000059",
			# The floor and the lots on it.
			"floor": "#121317",
			"grid_dot": "#333740",
			"panel": "#0d0e12d9",
			"plate": "#0d0e12cc",
			"lot_fill": "#ffffff06",
			"lot_edge": "#ffffff12",
			# The production line.
			"wire": "#4c566a",
			"block_agent": "#3b4252",
			"block_gate": "#2e3440",
			"block_source": "#2b3a42",
			"block_land": "#2b3d33",
			"block_other": "#2a2d37",
		},
		"ansi": [
			"#2c313a", "#e06c75", "#98c379", "#e5b567", "#61afef", "#c678dd", "#56b6c2", "#abb2bf",
			"#5c6370", "#ef7a85", "#a9d18e", "#f0c674", "#7fb4ca", "#d68ef0", "#6fc7d4", "#d7dae0",
		],
		"semantic": {
			"status_working": "yellow",
			"status_blocked": "red",
			"status_idle": "bright_blue",
			"status_done": "green",
			"status_other": "bright_black",
			"token_blocked": "red",
			"token_waiting": "yellow",
			"token_running": "green",
			"token_ended": "bright_blue",
			"token_parked": "magenta",
			"token_gone": "bright_black",
			"token_idle": "white",
			"token_other": "white",
			"token_landed": "cyan",
			"typing": "bright_yellow",
			"close": "red",
			"leader": "yellow",
			"block_edge": "bright_black",
			"error": "bright_red",
		},
	},
}

## The theme the floor and the terminals use.
static var current := "one-dark"


## The colour of a role in the current theme. An unknown role is a bug in the
## caller, so it stops here instead of drawing the wrong colour.
static func role(name: String) -> Color:
	var c: Variant = _resolve(THEMES[current], name, 0)
	assert(c != null, "theme %s has no colour role '%s'" % [current, name])
	return c if c != null else Color.MAGENTA


## The role `prefix + key`, or `prefix + "other"` when the theme has none for
## the key: a status or a block kind the canvas does not know still draws.
static func pick(prefix: String, key: String) -> Color:
	return role(prefix + key) if has(prefix + key) else role(prefix + "other")


static func has(name: String, theme := current) -> bool:
	return _resolve(THEMES[theme], name, 0) != null


## Every role the theme defines: base, ANSI and semantic.
static func roles(theme := current) -> Array:
	var t: Dictionary = THEMES[theme]
	return t["colours"].keys() + ANSI_NAMES + t["semantic"].keys()


## A terminal's colours as the shell escapes that set them: OSC 4 for each of
## the 16 palette entries, then 10 (foreground), 11 (background), 12 (cursor).
## The text is written for `printf`, so a program that prints it first leaves
## the terminal drawn in the theme.
static func terminal_setup(theme := current) -> String:
	var t: Dictionary = THEMES[theme]
	var osc := ""
	for i in 16:
		osc += "\\033]4;%d;%s\\033\\\\" % [i, t["ansi"][i]]
	for pair in [[10, "foreground"], [11, "background"], [12, "cursor"]]:
		osc += "\\033]%d;%s\\033\\\\" % [pair[0], t["colours"][pair[1]]]
	return osc


## A role's colour, or null when the theme has no such role (or its chain of
## semantic names loops).
static func _resolve(t: Dictionary, name: String, depth: int) -> Variant:
	if t["colours"].has(name):
		return Color(t["colours"][name])
	var i := ANSI_NAMES.find(name)
	if i >= 0:
		return Color(t["ansi"][i])
	if t["semantic"].has(name) and depth < 8:
		return _resolve(t, t["semantic"][name], depth + 1)
	return null
