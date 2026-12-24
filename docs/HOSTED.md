# The hosted build

OpenScroll also runs as a plain website, at [openscroll-app.pages.dev](https://openscroll-app.pages.dev): a landing
page at `/` and the editor at `/app/`. There is no server
behind it. The browser does what the Rust program does on the desktop, and nothing a visitor adds leaves their
computer. No account, no analytics, no cookies.

## Try it on your computer

It needs Node 22+ and nothing else.

```sh
node site/serve.mjs            # builds dist/ and serves it at http://127.0.0.1:7880/
node tests/browser/web.mjs     # drives the landing page and the editor in a headless Chrome
```

`serve.mjs` sends the headers from `site/public/_headers`, so the content security policy is the one the real
site has. Run `node site/build.mjs` again after changing a file; the server reads `dist/` afresh on every request.

## What is in it

`site/build.mjs` copies `web/` into `dist/`, moves the editor's page to `dist/app/index.html`, and lays these over it:

| From | To | What |
| --- | --- | --- |
| `site/backend/*.js` | `dist/js/` | The browser's answer to every server call. `api.js` replaces the desktop one. |
| `site/vendor/mediabunny.js` | `dist/js/vendor/` | Reads and writes MP4 with the browser's own codecs. Loaded only for clips. |
| `site/public/` | `dist/` | The landing page, `_headers`, `404.html` and a few styles for the editor. |
| `docs/images/editor-web.png`, `config/limits.json` | `dist/images/editor.png`, `dist/limits.json` | The landing page's picture of the editor (retake it with `node site/screenshot.mjs`), and Instagram's limits. |

The editor's own files are not changed and keep their paths (`/js/app.js`, `/style.css`, `/fonts/…`).

| On the desktop | In the browser |
| --- | --- |
| A folder is scanned | Files are added by hand and copied into IndexedDB (`ingest.js`, `db.js`) |
| Thumbnails, previews and filmstrips by Rust and ffmpeg | The same sizes, made on a canvas when a file is added |
| Projects, templates and fonts are files | Records in IndexedDB |
| Video slides by ffmpeg | Drawn frame by frame with `render.js` and encoded with WebCodecs (`film.js`, `sound.js`) |
| An export folder | A ZIP download (`zip.js`) |

## What differs for the people using it

- **Storage belongs to the browser.** Clearing the site's data removes projects and files. A private window keeps
  nothing. Safari clears a site's storage after seven days of use without a visit. The editor asks the browser to
  keep the data (`navigator.storage.persist()`), which Chrome and Firefox may grant.
- **Slides with clips need WebCodecs with H.264**, which means Chrome or Edge on a computer. Elsewhere the editor
  says so and still exports photo slides.
- **Clips are decoded by the browser**, so a clip it can't decode is refused when added. HEIC photos open only in
  Safari. HDR clips are not tone-mapped the way ffmpeg does it.
- **No lighter copies of clips.** Large clips play as they are, which is heavier than the desktop's proxies.

## Put it on Cloudflare Pages

The free plan is enough: the site is about 60 files and 4 MB, far below Pages' limits of 20,000 files and 25 MiB a
file, and static requests are not metered.

1. In the Cloudflare dashboard: **Workers & Pages → Create → Pages → Connect to Git**, and pick this repository.
2. Project name: the name becomes the address, `<name>.pages.dev`.
3. Framework preset: **None**. Build command: `node site/build.mjs`. Build output directory: `dist`.
4. Add the environment variable `NODE_VERSION` = `22`.

Every push to `main` then publishes the site, and every pull request gets a preview address. This repository's own
site is set up exactly so, as the project `openscroll-app`.

To upload a build by hand to a project that already exists:

```sh
node site/build.mjs
npx wrangler pages deploy dist --project-name <name>
```
