// Pure colour choices for the floor's levels (floor, card, button).

// A button sits on a card whose edge is `border`; a theme that gives `raised` the
// same colour as `border` (catppuccin) would make the button read as the card's outline.
export const buttonFill = (t) => (t.raised === t.border ? t.input : t.raised);

// A button's hover fill. `selected` equals `input` in some themes, which would
// leave the hover invisible on an `input`-filled button; tint with the accent then.
export const buttonHover = (t) =>
  t.selected === buttonFill(t) ? fade(t.accent, 0.35) : t.selected;

// A hex colour at `alpha` (0..1) as 8-digit hex; gpui colours carry no opacity helper.
export const fade = (colour, alpha) =>
  /^#[0-9a-f]{6}$/i.test(colour)
    ? colour +
      Math.round(alpha * 255)
        .toString(16)
        .padStart(2, "0")
    : colour;
