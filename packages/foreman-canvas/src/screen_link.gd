## Peeking at a terminal named in another terminal's screen. Pure.
##
## Ctrl-click an hc address in a card's screen and the canvas flies to that
## terminal's card, as herdr-app's Ctrl-click opens a peek. godotty offers no
## text of its screen, so the canvas reads it with `hc read --json`, which
## returns the screen as one line per row, and finds the word under the click.
## Only the address of a live terminal is a link; a name, or an address that is
## gone, is not.
extends RefCounted

## An hc address: `t7`, `t1b`, with an optional `machine/` before it.
const ADDRESS := "(?<![\\w/.-])(?:[\\w.-]+/)?t[0-9][0-9a-z]*(?![\\w/-])"

static var _regex: RegEx


## The live terminal the address under cell (`col`, `row`) of `text` names, or "".
## `text` is `hc read`'s screen (one line per row); `live` holds the addresses
## of the live terminals; `from` is the terminal showing the text, because a
## bare address names a terminal on that terminal's own machine.
static func address_at(text: String, col: int, row: int, live: Dictionary, from: String) -> String:
	var lines := text.split("\n")
	if row < 0 or row >= lines.size():
		return ""
	if _regex == null:
		_regex = RegEx.create_from_string(ADDRESS)
	for found in _regex.search_all(lines[row]):
		if col < found.get_start() or col >= found.get_end():
			continue
		var address := found.get_string()
		if not "/" in address and "/" in from:
			address = from.get_base_dir() + "/" + address
		return address if live.has(address) else ""
	return ""
