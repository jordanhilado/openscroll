# OpenScroll

Design seamless Instagram carousels from your own photos and clips, on your own computer.

![The OpenScroll editor with a five-slide carousel](docs/images/editor.png)

Put photos, videos, stickers and text on one continuous strip. Let them overlap and run across slide
edges. Export numbered files at full resolution, ready to post.

- **One small program.** A Rust binary with the editor built in, which opens in your browser.
- **Private.** It listens on `127.0.0.1` only and never sends anything off your machine. No account, no telemetry.
- **Careful.** It never changes or deletes your photos and videos.

## Features

**Canvas.** 4:5, 1:1, 3:4 and 9:16, 1 to 20 slides, solid, gradient and blurred-photo backgrounds, overlays
for Instagram's buttons and the profile-grid crop.

**Photos and videos.** Crop, flip, rotate and mask (rectangle, rounded, circle, arch, instant film). Film looks and
colour adjustments that look the same in the editor and the export. Trim, speed, loop, volume and poster frame
for clips. A clip can span several slides and stays in sync.

**Text.** Typed straight on the canvas, with a style for every letter: font, size, weight, thickness, colour. Outlines,
shadows, highlight pills and liquid glass. Four open fonts are included, one of them for race-clock times, and your installed fonts or any `.ttf`/`.otf` work too.

**The rest.** Stickers from transparent PNGs and emoji, shapes and fades, layouts and panoramas, your own
templates and text styles, layers, groups, snapping, undo, autosave.

**Preview and export.** Swipe through the carousel on a phone-sized screen. Slides with only stills become JPEGs,
slides with a clip become H.264 MP4s.

![The phone-sized preview](docs/images/preview.png)

## Install

Download the file for your system from the repository's Releases page and unpack it. Or build it, which needs
only [Rust](https://rustup.rs) 1.88 or newer. In a copy of this repository:

```sh
cargo install --path .
```

### ffmpeg, for videos

Photos work without it. For videos, OpenScroll uses the `ffmpeg` and `ffprobe` on your `PATH`:

| System | Command |
| --- | --- |
| macOS | `brew install ffmpeg` |
| Debian, Ubuntu | `sudo apt install ffmpeg` |
| Fedora | `sudo dnf install ffmpeg` |
| Windows | `winget install Gyan.FFmpeg` |

ffmpeg is a separate program with its own licence. It isn't part of this repository or its releases.

On macOS, downloaded programs that aren't notarised are blocked the first time. Allow OpenScroll under
System Settings → Privacy & Security, or build it yourself.

## Use

```sh
openscroll ~/Pictures/Trip
```

The folder is scanned with its subfolders, and the editor opens. Without a folder, the current one is used.

```text
openscroll [FOLDER] [--port 7878] [--no-open]
```

| Next to your photos | What it is |
| --- | --- |
| `<name>.openscroll.json` | A project |
| `OpenScroll Exports/<name> 001/` | An export: `01.jpg`, `02.mp4`, … |
| `OpenScroll Templates/` | Templates and text styles you saved |
| `OpenScroll Fonts/` | Fonts you added |
| `Imported/` | Copies of files you dropped from elsewhere |
| `.openscroll-cache/` | Thumbnails and previews. Safe to delete. It also holds deleted projects, in `trash/`. |

It reads JPEG, PNG, WebP, MP4, MOV and M4V. HEIC photos are converted with macOS's own tools, or elsewhere with
`heif-convert` or ffmpeg if they can.

## Shortcuts

On Windows and Linux, use Ctrl for ⌘. Press `?` in the editor for this list.

| | |
| --- | --- |
| Pan, zoom | Scroll, pinch or ⌘ scroll |
| Show everything, this slide | ⇧1, ⇧2 |
| Move by 1 px, 10 px | Arrows, ⇧ arrows |
| Duplicate | ⌘D, or ⌥ drag |
| Copy, cut, paste | ⌘C, ⌘X, ⌘V |
| Group, ungroup | ⌘G, ⇧⌘G |
| Back, forward | `[`, `]` (with ⇧: all the way) |
| Crop a photo, edit text | Enter or double-click |
| Select what's underneath | ⌘ click |
| Lock proportions, no snapping | ⇧, ⌘ while dragging |
| Add text | T |
| Play or pause clips, preview | P, ⇧P |
| Undo, redo | ⌘Z, ⇧⌘Z |
| Save, export | ⌘S, ⌘E |

## Instagram's limits

They are all in [`config/limits.json`](config/limits.json), with their source. Meta doesn't publish a video length
for carousels, so the 60 seconds per slide there is the limit commonly reported for the app.

## Known limits

- HDR clips are converted to SDR. The result is close to, but not the same as, what Apple's apps make.
- Tested mostly in Chrome. Use it, or another Chromium browser, if something looks off.

## Contribute

Bug reports, ideas and code are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) gets you started, and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how it works.

## Licence

[MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), whichever you prefer. The fonts in `web/fonts` are under the
SIL Open Font License, included next to each one. Contributions are accepted under the same two licences.

OpenScroll is not affiliated with Instagram or Meta.
