// Node render tests bundle with esbuild, without Vite's avatar kit or import.meta.glob.
// Keep ThinkingSlider real, but give it the same no-face fallback as a missing head.
export const renderKitStub = {
  name: "render-kit-stub",
  setup(b) {
    b.onResolve({ filter: /^\.\/botkins$/ }, () => ({ path: "botkins", namespace: "botkins-stub" }));
    b.onLoad({ filter: /.*/, namespace: "botkins-stub" }, () => ({
      contents: `
        export const hasHead = () => false;
        export const characters = [], palettes = [];
        export const botkinArt = () => () => {};
        export const lookOf = () => ({}), characterOf = () => ({}), paletteOf = () => ({}), colorOf = () => "#ffc4d7";
        export const activityLabel = () => "", colorsOf = () => [];
      `,
      loader: "js",
    }));
  },
};
