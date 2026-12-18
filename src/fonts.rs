// SPDX-License-Identifier: MIT OR Apache-2.0
//! Installed font names, and fonts the user adds to the folder.

use std::{collections::BTreeSet, path::Path, sync::OnceLock};

use serde::Serialize;

use crate::paths::FONTS_DIR;

#[derive(Debug, Serialize)]
pub struct UserFont {
    pub family: String,
    pub weight: u16,
    pub italic: bool,
    pub file: String,
}

/// Names of installed font families. Loaded once, on first use.
pub fn system() -> &'static [String] {
    static FAMILIES: OnceLock<Vec<String>> = OnceLock::new();
    FAMILIES.get_or_init(|| {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        let names: BTreeSet<_> = db
            .faces()
            .filter_map(|f| f.families.first())
            .map(|(name, _)| name.clone())
            .filter(|name| !name.starts_with('.')) // macOS' private system fonts
            .collect();
        names.into_iter().collect()
    })
}

/// Fonts in `OpenScroll Fonts/`. Files that don't parse are left out.
pub fn user(root: &Path) -> Vec<UserFont> {
    let mut fonts: Vec<_> = std::fs::read_dir(root.join(FONTS_DIR))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| is_font(&e.path()))
        .filter_map(|e| {
            let file = e.file_name().into_string().ok()?;
            describe(&std::fs::read(e.path()).ok()?, file)
        })
        .collect();
    fonts.sort_by(|a, b| (&a.family, a.weight, a.italic).cmp(&(&b.family, b.weight, b.italic)));
    fonts
}

pub fn is_font(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    ext.eq_ignore_ascii_case("ttf") || ext.eq_ignore_ascii_case("otf")
}

pub fn describe(bytes: &[u8], file: String) -> Option<UserFont> {
    let mut db = fontdb::Database::new();
    db.load_font_data(bytes.to_vec());
    let face = db.faces().next()?;
    Some(UserFont {
        family: face.families.first()?.0.clone(),
        weight: face.weight.0,
        italic: face.style != fontdb::Style::Normal,
        file,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_family_names() {
        let anton = include_bytes!("../web/fonts/anton/Anton-Regular.ttf");
        assert_eq!(describe(anton, "a.ttf".into()).unwrap().family, "Anton");
        let clock = include_bytes!("../web/fonts/dseg7-modern/DSEG7Modern-Bold.ttf");
        assert_eq!(describe(clock, "c.ttf".into()).unwrap().family, "DSEG7 Modern");
        assert!(describe(b"nope", "b.ttf".into()).is_none());
    }
}
