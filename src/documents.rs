// SPDX-License-Identifier: MIT OR Apache-2.0
//! Small JSON documents (projects and templates) stored as files in the folder.

use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use anyhow::{bail, ensure, Context, Result};
use serde::Serialize;
use serde_json::Value;

use crate::paths::{safe_name, unused, write_atomic};

pub struct Store {
    dir: PathBuf,
    suffix: &'static str,
    trash: PathBuf,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Entry {
    pub name: String,
    /// Milliseconds since the Unix epoch.
    pub modified: u64,
}

impl Store {
    pub fn new(dir: PathBuf, suffix: &'static str, trash: PathBuf) -> Self {
        Self { dir, suffix, trash }
    }

    fn path(&self, name: &str) -> Result<PathBuf> {
        let name = safe_name(name).context("that name can't be used as a file name")?;
        Ok(self.dir.join(format!("{name}{}", self.suffix)))
    }

    /// Newest first.
    pub fn list(&self) -> Result<Vec<Entry>> {
        let Ok(dir) = fs::read_dir(&self.dir) else {
            return Ok(Vec::new());
        };
        let mut entries: Vec<Entry> = dir
            .flatten()
            .filter_map(|e| {
                let file = e.file_name().into_string().ok()?;
                let name = safe_name(file.strip_suffix(self.suffix)?)?.to_owned();
                let modified = e.metadata().ok()?.modified().ok()?;
                let modified = modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
                Some(Entry { name, modified })
            })
            .collect();
        entries.sort_by(|a, b| b.modified.cmp(&a.modified).then(a.name.cmp(&b.name)));
        Ok(entries)
    }

    pub fn load(&self, name: &str) -> Result<Value> {
        let path = self.path(name)?;
        let bytes = fs::read(&path).with_context(|| format!("can't read {name:?}"))?;
        serde_json::from_slice(&bytes).with_context(|| format!("{name:?} is not valid JSON"))
    }

    pub fn save(&self, name: &str, value: &Value) -> Result<()> {
        ensure!(value.is_object(), "expected a JSON object");
        let path = self.path(name)?;
        fs::create_dir_all(&self.dir)?;
        write_atomic(&path, &serde_json::to_vec_pretty(value)?)
            .with_context(|| format!("can't save {name:?}"))
    }

    /// Renames without ever replacing another document.
    pub fn rename(&self, from: &str, to: &str) -> Result<()> {
        let (src, dst) = (self.path(from)?, self.path(to)?);
        // A case-only rename finds "itself" on case-insensitive disks.
        if dst.exists() && from.to_lowercase() != to.trim().to_lowercase() {
            bail!("{to:?} already exists");
        }
        fs::rename(src, dst).with_context(|| format!("can't rename {from:?}"))
    }

    /// Moves the document to the cache's trash folder, so a slip can be undone.
    pub fn delete(&self, name: &str) -> Result<()> {
        let path = self.path(name)?;
        fs::create_dir_all(&self.trash)?;
        let file = Path::new(path.file_name().expect("path has a name"));
        fs::rename(&path, unused(&self.trash, &file.to_string_lossy()))
            .with_context(|| format!("can't delete {name:?}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store(dir: &Path) -> Store {
        Store::new(dir.join("docs"), ".openscroll.json", dir.join("trash"))
    }

    #[test]
    fn saves_loads_renames_and_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        assert!(s.list().unwrap().is_empty());
        s.save("One", &json!({"version": 1})).unwrap();
        s.save("Two", &json!({"version": 2})).unwrap();
        assert_eq!(s.list().unwrap().len(), 2);
        assert_eq!(s.load("Two").unwrap()["version"], 2);

        assert!(s.rename("One", "Two").is_err(), "must not overwrite");
        s.rename("One", "Three").unwrap();
        s.rename("Three", "three").unwrap();
        assert!(s.load("One").is_err());

        s.delete("three").unwrap();
        assert!(s.load("three").is_err());
        assert!(dir.path().join("trash/three.openscroll.json").exists());
    }

    #[test]
    fn rejects_unsafe_names_and_non_objects() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        assert!(s.save("../evil", &json!({})).is_err());
        assert!(s.load("../../etc/passwd").is_err());
        assert!(s.save("list", &json!([1])).is_err());
    }
}
