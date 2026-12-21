// Test-only stand-ins for herdr-app's modules. bun keeps a module mock for the
// whole test process, so every test file that mocks `gpui-kit`, `gpui-base` or
// `herdr` mocks it with these: a smaller stub registered by one file would
// break the imports of another (`parts.js` needs `PathBuilder`).
export const chainable = new Proxy(function () {}, {
  get: () => chainable,
  apply: () => chainable,
});

// Record a rendered element tree only while a test inspects the view. Other
// tests use the inert builders above.
let capture = false;
const element = () => {
  if (!capture) return chainable;
  const node = { items: [], attributes: {} };
  const builder = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      return (...args) => {
        if (key === "child" || key === "children") target.items.push(...args.flat());
        else if (key === "when") {
          if (args[0]) args[1](builder);
        } else if (key === "on_mouse_down" && args.length > 1) {
          target.attributes.on_mouse_down = { ...(target.attributes.on_mouse_down ?? {}), [args[0]]: args[1] };
        } else target.attributes[key] = args[0];
        return builder;
      };
    },
  });
  return builder;
};

export const renderElements = (render) => {
  capture = true;
  try {
    return render();
  } finally {
    capture = false;
  }
};

export const gpuiKit = () => ({ View: class {}, div: element, image: element, svg: element, PathBuilder: class {} });

export const gpuiBase = () => ({
  v_flex: element,
  h_flex: element,
  InputState: class {},
  Input: chainable,
  EditorState: class {},
  SliderState: class {},
  Slider: chainable,
  SliderTrack: chainable,
  SliderIndicator: chainable,
  SliderThumb: chainable,
  Editor: class {},
  Scrollbar: chainable,
});

// `herdr` with every export a tested module imports, each inert; a test passes
// the ones it watches as `overrides`.
export const herdr = (overrides = {}) => () => ({
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  readTextFile: async () => "",
  watchFolder: async () => [],
  theme: () => ({}),
  props: () => ({}),
  home: () => "/home",
  appHome: () => "/home/.config/herdr-app",
  spaces: () => [],
  agents: () => [],
  terminals: () => [],
  focused: () => null,
  layout: () => null,
  checking: () => false,
  setAgentOrder: () => {},
  hc: async () => ({ code: 1, stdout: "", stderr: "" }),
  panes: () => [],
  notify: () => {},
  settings: () => ({}),
  layoutOptions: () => ({}),
  run: () => {},
  openOverlay: () => {},
  closeOverlay: () => {},
  nextCommand: async () => null,
  keys: () => [],
  updates: () => ({ app: {}, mode: "auto" }),
  window: () => ({}),
  shared: () => undefined,
  setShared: () => {},
  ...overrides,
});
