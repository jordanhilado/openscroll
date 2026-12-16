// SPDX-License-Identifier: MIT OR Apache-2.0
//! Path safety: everything the browser names must stay inside the opened folder.

use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

pub const CACHE_DIR: &str = ".openscroll-cache";
pub const EXPORT_DIR: &str = "OpenScroll Exports";
pub const TEMPLATES_DIR: &str = "OpenScroll Templates";
pub const FONTS_DIR: &str = "OpenScroll Fonts";
pub const IMPORT_DIR: &str = "Imported";

/// `fs::canonicalize` without Windows' `\\?\` prefix, which ffmpeg dislikes.
pub fn canonical(path: &Path) -> io::Result<PathBuf> {
    let full = fs::canonicalize(path)?;
    Ok(match full.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => full,
    })
}

/// Resolves a `/`-separated relative path to an existing file inside `root`.
/// Symlinks that lead outside are rejected.
pub fn resolve(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.is_empty() || rel.contains(['\0', '\\']) {
        return None;
    }
    let rel = Path::new(rel);
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    let full = canonical(&root.join(rel)).ok()?;
    (full.starts_with(root) && full.is_file()).then_some(full)
}

/// The `/`-separated path of `full` below `root`.
pub fn relative(root: &Path, full: &Path) -> Option<String> {
    let parts: Option<Vec<_>> = full
        .strip_prefix(root)
        .ok()?
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect();
    Some(parts?.join("/"))
}

/// Accepts a user-supplied name only if it is a plain, portable file name.
pub fn safe_name(name: &str) -> Option<&str> {
    let name = name.trim();
    let reserved = |stem: &str| {
        let s = stem.to_ascii_uppercase();
        matches!(s.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (s.len() == 4
                && (s.starts_with("COM") || s.starts_with("LPT"))
                && s.ends_with(|c: char| c.is_ascii_digit()))
    };
    let ok = !name.is_empty()
        && name.len() <= 180
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.chars().any(|c| c.is_control() || r#"/\:*?"<>|"#.contains(c))
        && !reserved(name.split('.').next().unwrap_or(""));
    ok.then_some(name)
}

/// Writes via a temporary sibling and a rename, so readers never see half a file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let tmp = temp_sibling(path);
    let result = (|| {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// A unique hidden name next to `path`, keeping its extension for tools that care.
pub fn temp_sibling(path: &Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("tmp");
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    path.with_file_name(format!(".tmp-{}-{n}.{ext}", std::process::id()))
}

/// `name.ext`, or `name 2.ext`, `name 3.ext`... whichever is free in `dir`.
pub fn unused(dir: &Path, name: &str) -> PathBuf {
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    std::iter::once(dir.join(name))
        .chain((2..).map(|n| dir.join(format!("{stem} {n}{ext}"))))
        .find(|p| !p.exists())
        .expect("some name is free")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_stays_inside_the_root() {
        let dir = tempfile::tempdir().unwrap();
        let base = canonical(dir.path()).unwrap();
        let root = base.join("root");
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("sub/a.jpg"), "x").unwrap();
        fs::write(base.join("secret.txt"), "x").unwrap();

        assert_eq!(resolve(&root, "sub/a.jpg"), Some(root.join("sub").join("a.jpg")));
        for bad in [
            "",
            "../secret.txt",
            "sub/../../secret.txt",
            "/etc/passwd",
            "./sub/a.jpg",
            "sub",
            "missing.jpg",
            "sub\\a.jpg",
            "a\0b",
        ] {
            assert_eq!(resolve(&root, bad), None, "{bad:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn resolve_rejects_symlinks_that_escape() {
        let dir = tempfile::tempdir().unwrap();
        let base = canonical(dir.path()).unwrap();
        let root = base.join("root");
        fs::create_dir_all(&root).unwrap();
        fs::write(base.join("secret.txt"), "x").unwrap();
        std::os::unix::fs::symlink(base.join("secret.txt"), root.join("link.jpg")).unwrap();
        assert_eq!(resolve(&root, "link.jpg"), None);
    }

    #[test]
    fn names_must_be_plain_and_portable() {
        for good in ["My carousel", "été 2026", "a.b"] {
            assert_eq!(safe_name(good), Some(good));
        }
        for bad in [
            "", " ", "..", ".hidden", "a/b", "a\\b", "a:b", "con", "LPT1.txt", "x.", "a\nb",
        ] {
            assert_eq!(safe_name(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn atomic_writes_replace_and_leave_no_temp_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.json");
        write_atomic(&path, b"1").unwrap();
        write_atomic(&path, b"2").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"2");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn unused_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(unused(dir.path(), "a.jpg"), dir.path().join("a.jpg"));
        fs::write(dir.path().join("a.jpg"), "").unwrap();
        fs::write(dir.path().join("a 2.jpg"), "").unwrap();
        assert_eq!(unused(dir.path(), "a.jpg"), dir.path().join("a 3.jpg"));
    }
}
