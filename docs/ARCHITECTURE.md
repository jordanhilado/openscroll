# How OpenScroll works

One Rust binary serves a web editor on `127.0.0.1`. The browser draws, the server does what a browser can't:
scan folders, make previews, save files and run ffmpeg.

## The server, `src/`

| File | What it does |
| --- | --- |
| `main.rs` | Arguments, start-up, shutdown |
| `server.rs` | Routes, the guard against other websites, range requests |
| `library.rs` | Scans the folder and fills `.openscroll-cache/` in parallel |
| `photo.rs` | Reads photo headers, makes thumbnails and previews, trims transparent PNGs |
| `ffmpeg.rs` | Finds and runs ffmpeg and ffprobe. Nothing else starts them, apart from HEIC conversion. |
| `filtergraph.rs` | Turns a description of a video slide into ffmpeg arguments. Pure, with snapshot tests. |
| `export.rs` | Export jobs: writes to a hidden folder, then moves it into place |
| `documents.rs` | Projects and templates as JSON files |
| `paths.rs` | Path safety and atomic writes |
| `platform.rs` | Everything that differs between systems |
| `fonts.rs`, `limits.rs`, `assets.rs` | Fonts, `config/limits.json`, embedded web files |

## The editor, `web/js/`

Plain ES modules, no build step. A new file must be listed in `src/assets.rs`; a test checks.

| File | What it does |
| --- | --- |
| `model.js` | The project: elements, slides, formats |
| `geometry.js` | Boxes, cropping, resizing, snapping. Pure. |
| `richtext.js` | Styled text: editing, line breaking, carets |
| `color.js` | Looks and adjustments as 3D lookup tables |
| `media.js` | The library, decoded images, colour, blur and grain |
| `render.js` | Draws any part of the strip on any canvas |
| `glass.js` | Liquid glass behind text: a shader, and the same bending as a map for ffmpeg |
| `playback.js` | Plays clips and hands their frames to the renderer |
| `store.js` | The open project, selection, undo, autosave |
| `canvas.js`, `textedit.js` | Pointer and typing on the canvas |
| `commands.js` | What buttons and shortcuts do |
| `sidebar.js`, `inspector.js`, `slidebar.js`, `ui.js` | Panels and controls |
| `preview.js`, `export.js` | Phone preview, export |
| `app.js` | Start-up, top bar, shortcuts |

## The hosted build, `site/`

The editor reaches the server only through `web/js/api.js`. The hosted build replaces that one file with
`site/backend/api.js`, which answers the same calls from IndexedDB, and so runs the unchanged editor as a static
website. A few calls exist only there, and the editor checks for them before using them: `api.hosted`,
`api.media.remove`, `api.samples` and `api.export.film`, which encodes a video slide in the browser instead of
sending layers to ffmpeg. [HOSTED.md](HOSTED.md) has the details.

## The strip

All slides lie side by side on one canvas, in output pixels: slide *n* starts at `x = n × 1080`. Elements have
positions on the strip, not on a slide, which is why they can cross edges. An element belongs to the slide under
its centre when slides are moved or deleted.

## One renderer

`drawStrip(ctx, project, env, view)` draws the editor, thumbnails, preview and export. `env` supplies the
pictures: cached previews and playing proxies in the editor, originals in the export.

Colour adjustments are baked into one 33-step lookup table per element. WebGL applies it to photos and clips in
the browser. For video exports the same table goes to ffmpeg as a `.cube` file with the same interpolation.
Photos keep their ICC profile in the cache, so wide-gamut pictures match their originals.

## Video slides

A slide with clips is exported as layers, from the bottom up:

1. Everything below the first clip, as a PNG.
2. The clip. ffmpeg trims, crops, scales, flips, rotates and applies the lookup table, puts the effects PNG
   (vignette, grain, border) on top, and cuts it out with the mask PNG (shape × opacity).
3. Everything between this clip and the next, as a transparent PNG, and so on.

Glass above a clip is a layer of its own. ffmpeg crops the picture below it, blurs it, bends it with `displace` and a
map from the browser, and puts it back in the pane's shape. Glass near a slide's edge looks at the next slide too, so
such slides are drawn with a margin that is cut off at the end.

Clips that span slides are placed with the same rounding on each, so they line up. All clips on a slide start
together. The slide lasts as long as its longest clip; shorter ones loop or hold their last frame.

The browser test renders scenes both ways, from the same source pixels, and fails if they differ visibly.

## Project files

```json
{
  "version": 1,
  "format": "4:5",
  "background": { "type": "solid", "color": "#ffffff" },
  "slides": [{ "id": "…", "bg": null }],
  "elements": [{ "type": "media", "src": "Day 1/lake.jpg", "x": 0, "y": 0, "w": 1620, "h": 1350 }]
}
```

Elements are listed from back to front. Sources are paths relative to the folder. `normalize()` in `model.js`
fills in whatever is missing, so older files keep opening.
