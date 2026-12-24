# Vendored for the hosted build

`mediabunny.js` is the minified ES module bundle of [Mediabunny](https://github.com/Vanilagy/mediabunny) 1.66.8
(`dist/bundles/mediabunny.min.mjs` from the npm package), unchanged. It reads and writes MP4 files in the browser
and drives the browser's own video encoder. Its licence, MPL-2.0, is in `MEDIABUNNY-LICENSE.txt`.

Only the hosted build loads it, and only once a clip is imported or exported. The desktop app doesn't include it.

To update: `npm pack mediabunny@<version>`, then copy that bundle and `LICENSE` over these two files.
