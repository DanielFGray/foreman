## A UI client that reads but never writes: it drops every call whose tag is
## not in `allowed`, and counts them, so a measurement can run the whole
## canvas against the operator's live foreman and plugin host. Streams are
## reads and pass.
extends "res://src/ui_client.gd"

## Tags that only tell the server about this client's own view of the floor
## (the plugin host keeps them per connection), and so change nothing another
## client sees.
var allowed: Array = []
var dropped := 0


func send_call(tag: String, payload) -> bool:
	if tag in allowed:
		return super.send_call(tag, payload)
	dropped += 1
	return true
