// SPDX-License-Identifier: MIT OR Apache-2.0
//! OpenScroll's local server. See `docs/ARCHITECTURE.md` for the big picture.
//!
//! The binary serves an embedded web editor on 127.0.0.1 and does the work a
//! browser can't: scanning folders, caching previews, saving files and driving
//! ffmpeg.

pub mod assets;
pub mod documents;
pub mod export;
pub mod ffmpeg;
pub mod filtergraph;
pub mod fonts;
pub mod library;
pub mod limits;
pub mod paths;
pub mod photo;
pub mod platform;
pub mod server;

use std::{
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

use anyhow::Context;

/// Shared application state for one opened folder.
pub struct App {
    root: PathBuf,
    pub library: Arc<library::Library>,
    pub projects: documents::Store,
    pub templates: documents::Store,
    pub exports: export::Exports,
    ffmpeg: RwLock<Option<Arc<ffmpeg::Ffmpeg>>>,
}

impl App {
    pub fn new(folder: &Path) -> anyhow::Result<Arc<Self>> {
        let root =
            paths::canonical(folder).with_context(|| format!("can't open folder {}", folder.display()))?;
        anyhow::ensure!(root.is_dir(), "{} is not a folder", root.display());
        let trash = root.join(paths::CACHE_DIR).join("trash");
        Ok(Arc::new(Self {
            library: Arc::new(library::Library::new(&root)),
            projects: documents::Store::new(root.clone(), ".openscroll.json", trash.clone()),
            templates: documents::Store::new(root.join(paths::TEMPLATES_DIR), ".json", trash),
            exports: export::Exports::default(),
            ffmpeg: RwLock::new(ffmpeg::Ffmpeg::locate().map(Arc::new)),
            root,
        }))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn ffmpeg(&self) -> Option<Arc<ffmpeg::Ffmpeg>> {
        self.ffmpeg.read().unwrap().clone()
    }

    /// Looks for ffmpeg again, so installing it doesn't require a restart.
    pub fn recheck_ffmpeg(&self) -> bool {
        if self.ffmpeg().is_none() {
            *self.ffmpeg.write().unwrap() = ffmpeg::Ffmpeg::locate().map(Arc::new);
        }
        self.ffmpeg().is_some()
    }
}
