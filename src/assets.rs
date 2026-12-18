// SPDX-License-Identifier: MIT OR Apache-2.0
//! The web UI, embedded in the binary.

pub struct Asset {
    pub mime: &'static str,
    pub bytes: &'static [u8],
}

macro_rules! assets {
    ($($path:literal: $mime:expr),* $(,)?) => {
        /// Looks up an embedded file by URL path, without the leading slash.
        pub fn get(path: &str) -> Option<Asset> {
            match path {
                $($path => Some(Asset { mime: $mime, bytes: include_bytes!(concat!("../web/", $path)) }),)*
                _ => None,
            }
        }

        #[cfg(test)]
        const ALL: &[&str] = &[$($path),*];
    };
}

const HTML: &str = "text/html; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const JS: &str = "text/javascript; charset=utf-8";
const SVG: &str = "image/svg+xml";
const TTF: &str = "font/ttf";

assets! {
    "index.html": HTML,
    "style.css": CSS,
    "icon.svg": SVG,
    "js/api.js": JS,
    "js/app.js": JS,
    "js/canvas.js": JS,
    "js/color.js": JS,
    "js/commands.js": JS,
    "js/export.js": JS,
    "js/fonts.js": JS,
    "js/geometry.js": JS,
    "js/glass.js": JS,
    "js/icons.js": JS,
    "js/inspector.js": JS,
    "js/layouts.js": JS,
    "js/media.js": JS,
    "js/model.js": JS,
    "js/playback.js": JS,
    "js/preview.js": JS,
    "js/render.js": JS,
    "js/richtext.js": JS,
    "js/sidebar.js": JS,
    "js/slidebar.js": JS,
    "js/store.js": JS,
    "js/textedit.js": JS,
    "js/ui.js": JS,
    "fonts/inter/Inter.ttf": TTF,
    "fonts/inter/Inter-Italic.ttf": TTF,
    "fonts/anton/Anton-Regular.ttf": TTF,
    "fonts/instrument-serif/InstrumentSerif-Regular.ttf": TTF,
    "fonts/instrument-serif/InstrumentSerif-Italic.ttf": TTF,
    "fonts/dseg7-modern/DSEG7Modern-Light.ttf": TTF,
    "fonts/dseg7-modern/DSEG7Modern-LightItalic.ttf": TTF,
    "fonts/dseg7-modern/DSEG7Modern-Regular.ttf": TTF,
    "fonts/dseg7-modern/DSEG7Modern-Italic.ttf": TTF,
    "fonts/dseg7-modern/DSEG7Modern-Bold.ttf": TTF,
    "fonts/dseg7-modern/DSEG7Modern-BoldItalic.ttf": TTF,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A module someone forgot to list above would 404 only in the browser.
    #[test]
    fn every_web_file_is_embedded() {
        let js = concat!(env!("CARGO_MANIFEST_DIR"), "/web/js");
        for entry in std::fs::read_dir(js).unwrap().flatten() {
            let name = entry.file_name().into_string().unwrap();
            if name.ends_with(".js") {
                assert!(
                    ALL.contains(&&*format!("js/{name}")),
                    "{name} is missing from assets.rs"
                );
            }
        }
    }
}
