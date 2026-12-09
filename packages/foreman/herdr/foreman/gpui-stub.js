// Test-only stand-ins for herdr-app's element modules. bun keeps a module mock
// for the whole test process, so every test file that mocks `gpui-kit` or
// `gpui-base` mocks it with these: a smaller stub registered by one file would
// break the imports of another (`parts.js` needs `PathBuilder`).
export const chainable = new Proxy(function () {}, {
  get: () => chainable,
  apply: () => chainable,
});

export const gpuiKit = () => ({ View: class {}, div: chainable, PathBuilder: class {} });

export const gpuiBase = () => ({
  v_flex: chainable,
  h_flex: chainable,
  InputState: class {},
  Input: chainable,
  EditorState: class {},
  SliderState: class {},
  Slider: chainable,
  SliderTrack: chainable,
  SliderIndicator: chainable,
  SliderThumb: chainable,
  Editor: class {},
});
