## Checks a parsed JSON value against a JSON Schema document that foreman's
## contract generates (`tools/contract.ts`). Pure.
##
## It knows the keywords those documents use: type, properties, required,
## additionalProperties, anyOf, enum, items, prefixItems, minItems, maxItems,
## minimum, maximum, exclusiveMinimum and pattern. A keyword it does not know
## is refused when the schema is loaded (`unknown_keywords`), so a contract
## that starts using a new one fails the tests instead of passing unchecked.
extends RefCounted

const KNOWN := [
	"type", "properties", "required", "additionalProperties", "anyOf", "enum",
	"items", "prefixItems", "minItems", "maxItems", "minimum", "maximum",
	"exclusiveMinimum", "pattern", "default", "description", "title",
]

static var _patterns := {}


## The first way `value` breaks `schema`, as "<path>: <why>", or "" when it fits.
static func check(value, schema, path := "$") -> String:
	if typeof(schema) == TYPE_BOOL:
		return "" if schema else "%s: nothing is allowed here" % path
	if schema.has("anyOf"):
		var whys := []
		for option in schema["anyOf"]:
			var why := check(value, option, path)
			if why == "":
				return ""
			whys.append(why)
		return "%s: fits no option (%s)" % [path, " | ".join(whys)]
	if schema.has("enum") and not _in_enum(value, schema["enum"]):
		return "%s: %s is not one of %s" % [path, JSON.stringify(value), JSON.stringify(schema["enum"])]
	if schema.has("type"):
		var why := _check_type(value, schema["type"], path)
		if why != "":
			return why
	match typeof(value):
		TYPE_STRING:
			if schema.has("pattern") and _regex(schema["pattern"]).search(value) == null:
				return "%s: does not match %s" % [path, schema["pattern"]]
		TYPE_FLOAT, TYPE_INT:
			if schema.has("minimum") and value < schema["minimum"]:
				return "%s: %s is below %s" % [path, value, schema["minimum"]]
			if schema.has("maximum") and value > schema["maximum"]:
				return "%s: %s is above %s" % [path, value, schema["maximum"]]
			if schema.has("exclusiveMinimum") and value <= schema["exclusiveMinimum"]:
				return "%s: %s is not above %s" % [path, value, schema["exclusiveMinimum"]]
		TYPE_ARRAY:
			return _check_array(value, schema, path)
		TYPE_DICTIONARY:
			return _check_object(value, schema, path)
	return ""


## The keywords in `schema`, at any depth, that `check` does not know.
static func unknown_keywords(schema) -> Array:
	var out := []
	_collect_unknown(schema, out)
	return out


static func _check_type(value, type: String, path: String) -> String:
	var ok := false
	match type:
		"null":
			ok = value == null
		"boolean":
			ok = typeof(value) == TYPE_BOOL
		"string":
			ok = typeof(value) == TYPE_STRING
		"number":
			ok = typeof(value) in [TYPE_FLOAT, TYPE_INT] and is_finite(float(value))
		"integer":
			# Godot's JSON reads every number as a float.
			ok = typeof(value) in [TYPE_FLOAT, TYPE_INT] and is_finite(float(value)) and float(value) == floorf(float(value))
		"array":
			ok = typeof(value) == TYPE_ARRAY
		"object":
			ok = typeof(value) == TYPE_DICTIONARY
	return "" if ok else "%s: %s is not %s" % [path, JSON.stringify(value).left(60), type]


static func _check_array(value: Array, schema: Dictionary, path: String) -> String:
	if schema.has("minItems") and value.size() < schema["minItems"]:
		return "%s: fewer than %d items" % [path, schema["minItems"]]
	if schema.has("maxItems") and value.size() > schema["maxItems"]:
		return "%s: more than %d items" % [path, schema["maxItems"]]
	var prefix: Array = schema.get("prefixItems", [])
	for i in value.size():
		var item_schema = prefix[i] if i < prefix.size() else schema.get("items", true)
		var why := check(value[i], item_schema, "%s[%d]" % [path, i])
		if why != "":
			return why
	return ""


static func _check_object(value: Dictionary, schema: Dictionary, path: String) -> String:
	var properties: Dictionary = schema.get("properties", {})
	for key in schema.get("required", []):
		if not value.has(key):
			return "%s: lacks %s" % [path, key]
	var extra = schema.get("additionalProperties", true)
	for key in value:
		var why := check(value[key], properties[key] if properties.has(key) else extra, "%s.%s" % [path, key])
		if why != "":
			return why
	return ""


## JSON compares numbers by value, and Godot reads 1 and 1.0 alike.
static func _in_enum(value, options: Array) -> bool:
	for option in options:
		if typeof(option) == typeof(value) and option == value:
			return true
		if typeof(option) in [TYPE_FLOAT, TYPE_INT] and typeof(value) in [TYPE_FLOAT, TYPE_INT] and float(option) == float(value):
			return true
	return false


static func _regex(pattern: String) -> RegEx:
	if not _patterns.has(pattern):
		_patterns[pattern] = RegEx.create_from_string(pattern)
	return _patterns[pattern]


static func _collect_unknown(schema, out: Array) -> void:
	if typeof(schema) != TYPE_DICTIONARY:
		return
	for key in schema:
		if key not in KNOWN and key not in out:
			out.append(key)
	for key in ["properties"]:
		for name in schema.get(key, {}):
			_collect_unknown(schema[key][name], out)
	for key in ["anyOf", "prefixItems"]:
		for sub in schema.get(key, []):
			_collect_unknown(sub, out)
	for key in ["items", "additionalProperties"]:
		if schema.has(key):
			_collect_unknown(schema[key], out)
