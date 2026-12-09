## Decodes the Factory values `tools/arbitrary.ts` wrote against the
## contract, headless: every positive value must decode, every negative must
## be refused. Writes what the canvas reads of each positive value to
## `godot-projection.jsonl`, for `scripts/check-decode` to compare with
## Effect's. Run: godot --headless --path . --script res://tests/decode.gd -- <dir>
##
## A value Godot's JSON parser refuses is counted apart from one the contract
## refuses: the first is a limit of the parser, the second of the decoder.
extends SceneTree

const Contract := preload("res://src/contract.gd")


func _init() -> void:
	var dir: String = OS.get_cmdline_user_args()[0]
	var positives := _lines(dir.path_join("positive.jsonl"))
	var negatives := _lines(dir.path_join("negative.jsonl"))
	var projection := FileAccess.open(dir.path_join("godot-projection.jsonl"), FileAccess.WRITE)

	var unparsed := 0
	var refused := 0
	var causes := {}
	for i in positives.size():
		var json := JSON.new()
		if json.parse(positives[i]) != OK:
			unparsed += 1
			causes[json.get_error_message()] = causes.get(json.get_error_message(), 0) + 1
			if unparsed <= 3:
				printerr("positive %d: Godot's JSON parser refuses it: %s" % [i, json.get_error_message()])
			projection.store_line("null")
			continue
		var decoded := Contract.decode("Factory", json.data)
		if decoded.has("error"):
			refused += 1
			if refused <= 5:
				printerr("positive %d refused: %s" % [i, decoded["error"].left(400)])
			projection.store_line("null")
			continue
		projection.store_line(JSON.stringify(_projection(decoded["value"])))
	projection.close()

	var accepted := 0
	var negatives_unparsed := 0
	for i in negatives.size():
		var json := JSON.new()
		if json.parse(negatives[i]) != OK:
			negatives_unparsed += 1
			continue
		var negative: Dictionary = json.data
		if Contract.decode("Factory", negative["value"]).has("value"):
			accepted += 1
			if accepted <= 5:
				printerr("negative %d accepted: %s at %s" % [i, negative["kind"], negative["path"]])

	print("godot: %d of %d positive decoded; %d refused by the contract, %d refused by Godot's JSON parser %s" % [
		positives.size() - unparsed - refused, positives.size(), refused, unparsed, JSON.stringify(causes)])
	print("godot: %d of %d negatives refused by the contract, %d wrongly accepted, %d not parsed (not counted)" % [
		negatives.size() - negatives_unparsed - accepted, negatives.size() - negatives_unparsed, accepted, negatives_unparsed])
	quit(1 if unparsed > 0 or refused > 0 or accepted > 0 else 0)


## What the canvas reads of a Factory value.
func _projection(factory: Dictionary) -> Array:
	var out := []
	for box in factory["boxes"]:
		var tokens := []
		for token in box["tokens"]:
			tokens.append({ "key": token["key"], "node": token["node"], "state": token["state"], "terminal": token["terminal"] })
		out.append({ "project": box["project"], "tokens": tokens })
	return out


func _lines(path: String) -> PackedStringArray:
	var out := PackedStringArray()
	for line in FileAccess.get_file_as_string(path).split("\n"):
		if line != "":
			out.append(line)
	return out
