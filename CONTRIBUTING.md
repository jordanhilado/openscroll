# Contributing

Thanks for helping. Small fixes can go straight to a pull request. For a larger change, please open an issue
first so we can agree on the approach.

## Set up

You need Rust 1.88+, and ffmpeg for anything with video. There is no build step for the web part.

```sh
cargo run --release --example samples -- demo   # makes placeholder photos and clips
cargo run --release -- demo
```

The web files are compiled into the binary, so rebuild after changing them.

## Check

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

The browser test drives the real app. It needs Node 22+ and Chrome, and installs nothing:

```sh
cargo build --release && cargo build --release --example samples
node tests/browser/smoke.mjs              # or: smoke.mjs "part of a test name"
```

The hosted build in `site/` has its own test, which needs no Rust. Run it after changing anything in `web/js`
that talks to `api.js`, because the browser backend in `site/backend` answers the same calls:

```sh
node tests/browser/web.mjs
```

If you change the ffmpeg filter graph on purpose, run `UPDATE_SNAPSHOTS=1 cargo test` and review the difference
in `tests/snapshots`. The browser test compares exported video with the canvas pixel by pixel.

## Ground rules

- **Local only.** No network requests, no telemetry. The hosted build loads its own files and nothing else, and
  its `_headers` forbid every other connection.
- **Source media is read-only.** Nothing may change or delete a user's photos and videos.
- **No frontend dependencies**, and few in Rust. New ones need a licence that `deny.toml` allows. The one
  exception is Mediabunny in `site/vendor`, which only the hosted build loads, to export video without ffmpeg.
- **One renderer.** The editor, the preview and the export all draw with `web/js/render.js`.
- **No personal files.** Don't commit photos, clips or projects. Test media is generated.
- **Original work.** Don't copy designs, templates or assets from other apps.
- Start new source files with `SPDX-License-Identifier: MIT OR Apache-2.0`.

Unless you say otherwise, what you contribute is licensed under MIT and Apache-2.0, like the rest.
