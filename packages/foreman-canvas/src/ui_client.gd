## A client of foreman's UI contract over the UI server's WebSocket
## (`foreman serve`), speaking Effect RPC's JSON messages as the herdr floor's
## `packages/foreman-herdr/factory/rpc.js` does, so the server sees the same requests from both.
##
## The client sends `Request {id, tag, payload, headers}` and, after it has
## handed over the values of each `Chunk` of a stream, an `Ack` with that
## request's id, which lets the server send the next chunk. The server ends a
## stream with an `Exit`. A `Defect` is a failure of the connection itself.
##
## Streams survive a reconnect: each new socket asks again for every stream
## not stopped, ended ones included, with the same ids.
##
## The same client serves the plugin host's socket: the canvas scene sets `url`
## and `url_arg` on a second instance.
##
## A Factory value is about 400 KB of JSON, so messages are parsed and decoded
## against the contract (`contract.gd`) on a thread of their own, in arrival
## order, and handed to the main thread whole.
extends Node

const Contract := preload("res://src/contract.gd")

## Where `foreman serve` listens unless the command line names another.
const DEFAULT_URL := "ws://127.0.0.1:7341/rpc"
const RETRY := 2.0
const BUFFER := 64 * 1024 * 1024

## Hears "live" on each connect and "lost: <why>" on each loss.
signal state(text: String)

## Where to connect. Empty: no socket, for a test that hands messages to
## `receive` itself.
@export var url := DEFAULT_URL
## The command-line argument that overrides `url`.
@export var url_arg := "--url="

var _socket: WebSocketPeer
var _was_open := false
var _retry_at := 0.0
var _next := 1
## Open streams by request id: { tag, payload, on_value, on_end }.
var _streams := {}

var _thread: Thread
var _mutex := Mutex.new()
var _semaphore := Semaphore.new()
## Each message waits with the connection it came on: [connection, text].
var _inbox: Array = []
var _busy := 0
## Counts connections. A message decoded after its connection dropped belongs
## to a server that no longer holds what it speaks of (the canvas let go of
## every view at the drop), so it is not handed over.
var _connection := 0
var _stopping := false


func _ready() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with(url_arg):
			url = arg.trim_prefix(url_arg)
	_thread = Thread.new()
	_thread.start(_decode_loop)
	if url != "":
		_connect()


func _exit_tree() -> void:
	_stopping = true
	_semaphore.post()
	_thread.wait_to_finish()
	if _socket:
		_socket.close()


## Opens a stream of `tag`. Each decoded value goes to `on_value`; a value the
## contract refuses, and the stream's end, go to `on_end` with the reason.
## Returns the request id, for `stop`.
func stream(tag: String, payload, on_value: Callable, on_end: Callable) -> String:
	var id := str(_next)
	_next += 1
	_mutex.lock()
	_streams[id] = { "tag": tag, "payload": payload, "on_value": on_value, "on_end": on_end }
	_mutex.unlock()
	if _is_open():
		_request(id)
	return id


## Sends a call that has one answer, and does not wait for it: the answer is
## not read. False when the socket is not open, which drops the call.
func send_call(tag: String, payload) -> bool:
	if not _is_open():
		return false
	var id := str(_next)
	_next += 1
	_send({ "_tag": "Request", "id": id, "tag": tag, "payload": payload, "headers": [] })
	return true


## Ends a stream this client opened.
func stop(id: String) -> void:
	_mutex.lock()
	var had := _streams.erase(id)
	_mutex.unlock()
	if not had or not _is_open():
		return
	_send({ "_tag": "Interrupt", "requestId": id })


## Takes one message of the server's, as text. The socket calls it; so does a
## test that replays recorded messages.
func receive(text: String) -> void:
	_mutex.lock()
	_inbox.append([_connection, text])
	_busy += 1
	_mutex.unlock()
	_semaphore.post()


## Whether every message taken has been handed over.
func settled() -> bool:
	_mutex.lock()
	var idle := _busy == 0
	_mutex.unlock()
	return idle


func _process(_delta: float) -> void:
	if url == "":
		return
	if _socket == null:
		if Time.get_ticks_msec() / 1000.0 >= _retry_at:
			_connect()
		return
	_socket.poll()
	match _socket.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if not _was_open:
				_was_open = true
				state.emit("live")
				for id in _streams:
					_request(id)
			while _socket.get_available_packet_count() > 0:
				receive(_socket.get_packet().get_string_from_utf8())
		WebSocketPeer.STATE_CLOSED:
			var why := _socket.get_close_reason()
			_lost("closed (%d%s)" % [_socket.get_close_code(), ": " + why if why != "" else ""])


func _connect() -> void:
	_socket = WebSocketPeer.new()
	_socket.inbound_buffer_size = BUFFER
	_socket.max_queued_packets = 4096
	_was_open = false
	var err := _socket.connect_to_url(url)
	if err != OK:
		_lost("cannot connect to %s (%s)" % [url, error_string(err)])


func _lost(why: String) -> void:
	_connection += 1
	_socket = null
	_was_open = false
	_retry_at = Time.get_ticks_msec() / 1000.0 + RETRY
	state.emit("lost: " + why)


func _is_open() -> bool:
	return _socket != null and _socket.get_ready_state() == WebSocketPeer.STATE_OPEN


func _request(id: String) -> void:
	var stream: Dictionary = _streams[id]
	_send({ "_tag": "Request", "id": id, "tag": stream["tag"], "payload": stream["payload"], "headers": [] })


func _send(message: Dictionary) -> void:
	if _is_open():
		_socket.send_text(JSON.stringify(message))


# --- decoding, off the main thread ------------------------------------------

## Parses each message and decodes each stream value against the contract.
## A stream's tag is read under the lock; a stream stopped meanwhile is
## dropped when the result reaches the main thread.
func _decode_loop() -> void:
	while true:
		_semaphore.wait()
		if _stopping:
			return
		_mutex.lock()
		var waiting: Array = _inbox.pop_front()
		var connection: int = waiting[0]
		var text: String = waiting[1]
		var tags := {}
		for id in _streams:
			tags[id] = _streams[id]["tag"]
		_mutex.unlock()
		var parsed = JSON.parse_string(text)
		var messages: Array = parsed if typeof(parsed) == TYPE_ARRAY else [parsed]
		var out := []
		for message in messages:
			out.append(_decoded(message, tags))
		_deliver.call_deferred(connection, out)


static func _decoded(message, tags: Dictionary) -> Dictionary:
	if typeof(message) != TYPE_DICTIONARY:
		return { "_tag": "Defect", "defect": "a message that is not a JSON object" }
	if message.get("_tag") != "Chunk":
		return message
	var id := str(message.get("requestId"))
	var tag: String = tags.get(id, "")
	var values := []
	for value in message.get("values", []):
		values.append(Contract.decode(tag, value) if Contract.STREAMS.has(tag) else { "value": value })
	return { "_tag": "Chunk", "requestId": id, "values": values }


func _deliver(connection: int, messages: Array) -> void:
	if connection == _connection:
		for message in messages:
			_handle(message)
	_mutex.lock()
	_busy -= 1
	_mutex.unlock()


func _handle(message: Dictionary) -> void:
	match message.get("_tag"):
		"Chunk":
			var id: String = message["requestId"]
			if not _streams.has(id):
				return
			var stream: Dictionary = _streams[id]
			for decoded in message["values"]:
				if decoded.has("error"):
					stream["on_end"].call(decoded["error"])
				else:
					stream["on_value"].call(decoded["value"])
			_send({ "_tag": "Ack", "requestId": id })
		"Exit":
			# An ended stream stays open on this client until `stop`, and the
			# next connection asks for it again: a server restarted on new code
			# may answer what the old one refused.
			var id := str(message.get("requestId"))
			if _streams.has(id):
				var exit: Dictionary = message.get("exit", {})
				_streams[id]["on_end"].call("ended" if exit.get("_tag") == "Success" else "failed: " + JSON.stringify(exit.get("cause")).left(300))
		"Defect":
			if _socket:
				_socket.close()
			_lost("defect: " + JSON.stringify(message.get("defect")).left(300))
