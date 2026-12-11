## How tall things stand on the floor. Pure.
##
## Height carries two facts. A block's token stack grows with the work
## waiting at it, so the longest queue is the tallest thing on the floor. A
## project's tower grows with how much it asks of the operator: a project with
## an agent working or a task that needs you stands higher than an idle one.
## Both are in world units, and show only as far as the floor is tilted.
extends RefCounted

## One doubling of the work at a block adds this much height.
const STACK_UNIT := 120.0
## A project tower's height at each state `Attention.project_states` names.
const TOWER := { "idle": 100.0, "done": 200.0, "working": 300.0, "blocked": 420.0 }


## The height of a stack of `count` tokens. 0 for none; each doubling adds the
## same height, so a queue of hundreds does not dwarf the screen.
static func stack(count: int) -> float:
	if count <= 0:
		return 0.0
	return STACK_UNIT * log(1.0 + count) / log(2.0)


## The state a project shows: `entry` is `Attention.project_states`'s row for
## the project ({} when no terminal belongs to it); `box` is the project's
## Factory box (null when it has none), whose running tasks count as work.
static func state_of(entry: Dictionary, box: Variant) -> String:
	var state: String = entry.get("state", "idle")
	if state == "idle" and box != null:
		for token in box["tokens"]:
			if token["state"] == "running":
				return "working"
	return state


## The height of a project's tower, for the state `state_of` gives.
static func tower(entry: Dictionary, box: Variant) -> float:
	return TOWER.get(state_of(entry, box), TOWER["idle"])


## How much of a height shows at `tilt` (0 flat top-down, 1 isometric): a flat
## view looks straight down, so a height has no length on screen.
static func shown(height: float, tilt: float) -> float:
	return height * tilt
