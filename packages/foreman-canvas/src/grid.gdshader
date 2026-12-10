// The canvas floor: a dot grid that stays put under the camera, on the floor
// itself, so it tilts and flattens with it. Its spacing
// halves each time the zoom doubles, and the finer grid fades in across each
// doubling, so the dots stay 64 to 128 screen pixels apart at any zoom.
shader_type canvas_item;

uniform vec2 origin = vec2(0.0);   // flat point at the screen's top-left
uniform mat4 to_floor = mat4(1.0); // flat plane -> floor, the inverse of the floor's tilt
uniform float zoom = 1.0;          // screen pixels per world unit
uniform vec4 floor_colour = vec4(0.07, 0.075, 0.09, 1.0);  // set from the theme
uniform vec4 dot_colour = vec4(0.2, 0.215, 0.25, 1.0);

float dots(vec2 world, float spacing, float radius_px) {
	vec2 cell = mod(world, spacing) - spacing * 0.5;
	float d = length(cell) * zoom;
	return 1.0 - smoothstep(radius_px - 0.75, radius_px + 0.75, d);
}

void fragment() {
	vec2 world = (to_floor * vec4(origin + FRAGCOORD.xy / zoom, 0.0, 1.0)).xy;
	float level = log2(zoom);
	float base = 64.0 * exp2(-floor(level));
	float a = max(dots(world, base, 1.5), dots(world, base * 0.5, 1.5) * fract(level));
	COLOR = vec4(mix(floor_colour.rgb, dot_colour.rgb, a), 1.0);
}
