// A CRT look for one terminal screen: barrel curvature, scanlines tied to the
// terminal's rows, slight colour fringing, and a vignette. Scanlines fade out
// when the card is too small on screen to show them, instead of aliasing.
shader_type canvas_item;

uniform float rows = 24.0;
uniform float curvature = 7.0;
uniform float scanline = 0.22;
uniform float vignette = 0.45;
uniform float fringe = 0.0012;

void fragment() {
	vec2 centred = UV * 2.0 - 1.0;
	centred *= 1.0 + pow(abs(centred.yx) / curvature, vec2(2.0));
	vec2 uv = centred * 0.5 + 0.5;
	if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
		COLOR = vec4(0.02, 0.02, 0.025, 1.0);
	} else {
		vec3 c = vec3(
			texture(TEXTURE, uv + vec2(fringe, 0.0)).r,
			texture(TEXTURE, uv).g,
			texture(TEXTURE, uv - vec2(fringe, 0.0)).b);
		float phase = uv.y * rows * 3.0;
		float visible = clamp(1.0 - fwidth(phase) * 1.5, 0.0, 1.0);
		c *= 1.0 - scanline * visible * (0.5 + 0.5 * sin(phase * 6.2832));
		c *= 1.0 - vignette * dot(centred * 0.6, centred * 0.6);
		c += 0.06 * c * c;
		COLOR = vec4(c * 1.12, 1.0);
	}
}
