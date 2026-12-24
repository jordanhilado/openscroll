# OpenScroll

Design a seamless Instagram carousel as one wide picture. Lay photos, clips and text across the slide edges, then
export every slide as a numbered file, ready to post.

**Use it now at [openscroll-app.pages.dev](https://openscroll-app.pages.dev).** Free, no account, nothing to install.

![The OpenScroll editor with a five-slide carousel](docs/images/editor-web.png)

## Three ways to run it

The editor is the same in all three, and nothing you add is ever uploaded: no account, no analytics, no telemetry.

| | Your files and projects live | Choose it for |
| --- | --- | --- |
| [Online](https://openscroll-app.pages.dev) | In your browser's storage | Making a carousel right now |
| [Your own copy of the site](#host-it-yourself) | In your browser's storage | Running it under your own address |
| [The desktop app](#desktop-app) | In a folder on your disk | Big clips, HEIC and HDR, and working straight from a photo folder |

## Online

Open [openscroll-app.pages.dev](https://openscroll-app.pages.dev), add photos and clips, and export a ZIP. Good to know:

- Projects stay in that browser. Clearing the site's data removes them, and a private window keeps nothing.
- Slides with a clip need Chrome or Edge on a computer. Slides with only photos export anywhere.

## Host it yourself

The site is plain static files with no server behind it. It needs Node 22 or newer to build, and nothing else.

```sh
node site/build.mjs    # writes dist/
node site/serve.mjs    # or build and serve it at http://127.0.0.1:7880/
```

Put `dist/` on any static host. [docs/HOSTED.md](docs/HOSTED.md) has the steps for Cloudflare Pages, where it is free,
and explains how the browser stands in for the server.

## Desktop app

One small Rust program that works on a folder of your originals and opens the editor in your browser. It listens on
`127.0.0.1` only, and it never changes or deletes your photos and videos.

```sh
cargo install --path .        # in a copy of this repository, with Rust 1.88 or newer
openscroll ~/Pictures/Trip    # options: [--port 7878] [--no-open]
```

Tagged versions also get ready-made builds on the Releases page. On macOS those are blocked the first time: allow
OpenScroll under System Settings → Privacy & Security.

Videos need `ffmpeg` and `ffprobe` on your `PATH`; photos work without. Install it with `brew install ffmpeg`,
`sudo apt install ffmpeg`, `sudo dnf install ffmpeg` or `winget install Gyan.FFmpeg`. It is a separate program with
its own licence.

| Next to your photos | What it is |
| --- | --- |
| `<name>.openscroll.json` | A project |
| `OpenScroll Exports/<name> 001/` | An export: `01.jpg`, `02.mp4`, … |
| `OpenScroll Templates/`, `OpenScroll Fonts/` | Templates, text styles and fonts you added |
| `Imported/` | Copies of files you dropped from elsewhere |
| `.openscroll-cache/` | Thumbnails and previews, safe to delete. Deleted projects are in its `trash/`. |

## What it does

- **Canvas.** 4:5, 1:1, 3:4 and 9:16, 1 to 20 slides, solid, gradient and blurred-photo backgrounds, and overlays for
  Instagram's buttons and the profile-grid crop.
- **Photos and videos.** Crop, flip, rotate and mask. Film looks and colour adjustments that match in the editor and
  the export. Trim, speed, loop and volume for clips, which can span several slides and stay in sync.
- **Text.** Typed on the canvas with a style for every letter, outlines, shadows, highlight pills and liquid glass.
  Four open fonts are included, and your own `.ttf` and `.otf` files work too.
- **The rest.** Stickers, shapes, layouts, panoramas, templates, layers, groups, snapping, undo and autosave.
- **Preview and export.** Swipe through the carousel on a phone-sized screen. Slides with only stills become JPEGs,
  slides with a clip become H.264 MP4s.

Press `?` in the editor for the shortcuts. It reads JPEG, PNG, WebP, MP4, MOV and M4V, and HEIC where the system can
convert it. Instagram's limits are in [`config/limits.json`](config/limits.json), with their sources. It is tested
mostly in Chrome.

## Contribute

Bug reports, ideas and code are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) gets you started, and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how it works.

## Licence

[MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), whichever you prefer. The fonts in `web/fonts` are under the
SIL Open Font License, included next to each one. The hosted build alone includes
[Mediabunny](https://github.com/Vanilagy/mediabunny) under the MPL-2.0, in `site/vendor`. Contributions are accepted
under the same two licences.

OpenScroll is not affiliated with Instagram or Meta.
