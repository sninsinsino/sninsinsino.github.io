# Obamify Everything (Chrome extension)

Turns every image on every page into Obama, using the algorithm and morph animation from
[Spu7nix/obamify](https://github.com/Spu7nix/obamify) (MIT, see `LICENSE-obamify`), ported from Rust to JS.

## Install
1. `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → pick this `obamify-extension/` folder

## How it works
- **Assignment** (`core.js` `geneticAssign`): port of `process_genetic`. The centre square of the image is
  downscaled to an N×N grid; random pixel pairs within a shrinking radius are swapped whenever that lowers
  `colour_diff · weight + (distance · proximity)²` against Obama's target image. The weight map makes the face
  matter more than the background. Runs in a Web Worker, or time-sliced on the main thread if the page's CSP
  blocks blob workers.
- **Animation** (`core.js` `Morph`): port of `morph_sim.rs`. Each pixel is a particle pulled toward its
  destination with a force that ramps up cubically over time, plus neighbour repulsion, velocity alignment and
  wall forces. Rendered as a nearest-seed Voronoi fill on the CPU (the original uses jump flooding on the GPU).
- Frames are written back into the `<img>` as data URLs, so the page layout stays the same. If a page's CSP
  blocks that, a canvas replaces the image instead.
- Cross-origin images without CORS are fetched by the service worker (`background.js`).

Popup: on/off toggle (turning it off restores the originals), 64² or 96² detail, animation speed (1× is the
original's pace), and a replay button.

Limitations: only `<img>` elements (not CSS backgrounds, `<video>` or SVG); the image is centre-cropped to a
square, as in the original.
