## The waits between projects, as belts on the floor. Pure.
##
## `Factory.links` lists `{ from, to, count }`: `from` has `count` tasks that
## wait for tasks in `to`. The work travels from the project that produces it
## (`to`) to the one that waits (`from`), so each belt runs from `to`'s region
## to `from`'s, as wide as the number of waits.
extends RefCounted

const WIDTH_BASE := 30.0
const WIDTH_PER_WAIT := 20.0


## One belt per link whose two regions are on the floor: { from, to, count,
## start, end, width }, `from` and `to` as the link has them, `start` on the
## producing region's edge and `end` on the waiting region's edge, in the
## regions' units. `regions` is project name -> Rect2.
static func belts(links: Array, regions: Dictionary) -> Array:
	var out := []
	for link in links:
		if not regions.has(link["from"]) or not regions.has(link["to"]) or link["from"] == link["to"]:
			continue
		var producer: Rect2 = regions[link["to"]]
		var waiting: Rect2 = regions[link["from"]]
		var toward: Vector2 = waiting.get_center() - producer.get_center()
		out.append({
			"from": link["from"],
			"to": link["to"],
			"count": link["count"],
			"start": _edge(producer, toward),
			"end": _edge(waiting, -toward),
			"width": WIDTH_BASE + WIDTH_PER_WAIT * link["count"],
		})
	return out


## Where the ray from `rect`'s centre along `dir` leaves it.
static func _edge(rect: Rect2, dir: Vector2) -> Vector2:
	var centre := rect.get_center()
	if dir == Vector2.ZERO:
		return centre
	var half := rect.size * 0.5
	var scale := INF
	if dir.x != 0.0:
		scale = minf(scale, half.x / absf(dir.x))
	if dir.y != 0.0:
		scale = minf(scale, half.y / absf(dir.y))
	return centre + dir * scale
