## The UI-contract values the canvas reads, decoded against the JSON Schemas
## `tools/contract.ts` writes from foreman's own Schemas. Pure.
##
## A value that decodes is the JSON the server sent, unchanged: the canvas
## reads fields of it by the names the contract gives them, and every field it
## reads is known to be there with the right type.
extends RefCounted

const JsonSchema := preload("res://src/json_schema.gd")

## The streams the canvas reads, by Rpc tag, each with the schema file it
## decodes against (`contract/<file>.schema.json`). A call the canvas makes has
## a schema file too, named the same way, for `schema_of`.
const STREAMS := { "Factory": "Factory", "FloorLayout": "FloorLayout", "Pipeline": "Pipeline", "Views": "PluginFrame" }

static var _schemas := {}


## { "value": the value } when `value` fits the contract's schema for `tag`,
## else { "error": why it does not }.
static func decode(tag: String, value) -> Dictionary:
	var why := JsonSchema.check(value, schema_of(tag))
	return { "value": value } if why == "" else { "error": "%s: %s" % [tag, why] }


## The schema of a stream's tag, or of a schema file's name.
static func schema_of(tag: String) -> Dictionary:
	tag = STREAMS.get(tag, tag)
	if not _schemas.has(tag):
		var path := "res://contract/%s.schema.json" % tag
		var document = JSON.parse_string(FileAccess.get_file_as_string(path))
		assert(typeof(document) == TYPE_DICTIONARY, "cannot read " + path)
		_schemas[tag] = document["schema"]
	return _schemas[tag]
