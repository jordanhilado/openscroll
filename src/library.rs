// SPDX-License-Identifier: MIT OR Apache-2.0
//! The media library: scanning the folder and keeping the preview cache warm.
//!
//! Scanning only reads headers and runs on background threads, so the window
//! opens immediately and items appear as they are found. Everything learned is
//! remembered in `.openscroll-cache/index.json`, keyed by path, size and
//! modification time, so later starts don't touch the media at all.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};

use anyhow::{bail, ensure, Context, Result};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::{
    ffmpeg::{Ffmpeg, VideoInfo},
    paths::{self, relative, temp_sibling, write_atomic, CACHE_DIR, EXPORT_DIR, FONTS_DIR, TEMPLATES_DIR},
    photo, platform, App,
};

/// Bump when cached files change shape.
const CACHE_VERSION: u32 = 2;
const THUMB: u32 = 360;
const PREVIEW: u32 = 1600;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Photo,
    Video,
}

pub fn kind_of(path: &Path) -> Option<Kind> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" | "png" | "webp" | "heic" | "heif" => Some(Kind::Photo),
        "mov" | "mp4" | "m4v" => Some(Kind::Video),
        _ => None,
    }
}

fn is_heic(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    ext.eq_ignore_ascii_case("heic") || ext.eq_ignore_ascii_case("heif")
}

/// What the index remembers about a file.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Meta {
    width: u32,
    height: u32,
    alpha: bool,
    trim: Option<[f64; 4]>,
    video: Option<VideoInfo>,
}

/// One library entry as the browser sees it.
#[derive(Debug, Clone, Serialize)]
pub struct Item {
    pub path: String,
    pub name: String,
    pub folder: String,
    pub kind: Kind,
    pub key: String,
    pub size: u64,
    pub modified: u64,
    pub width: u32,
    pub height: u32,
    /// Has see-through areas, so it comes in as a sticker.
    pub alpha: bool,
    pub trim: Option<[f64; 4]>,
    pub duration: f64,
    pub fps: f64,
    pub rotation: i32,
    pub audio: bool,
    pub hdr: bool,
    /// Thumbnail and preview (or poster) are cached.
    pub ready: bool,
    /// The editing proxy and filmstrip are cached.
    pub proxy: bool,
    pub error: Option<String>,
}

/// Cached variants of a media file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Variant {
    Thumb,
    Preview,
    Strip,
    Proxy,
    /// A browser-readable full-size copy; only made for HEIC.
    Full,
}

impl Variant {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "thumb" => Self::Thumb,
            "preview" => Self::Preview,
            "strip" => Self::Strip,
            "proxy" => Self::Proxy,
            _ => return None,
        })
    }

    fn file(self, key: &str) -> String {
        match self {
            Self::Thumb => format!("{key}-thumb"),
            Self::Preview => format!("{key}-preview"),
            Self::Strip => format!("{key}-strip.jpg"),
            Self::Proxy => format!("{key}-proxy.mp4"),
            Self::Full => format!("{key}-full.jpg"),
        }
    }
}

#[derive(Default)]
struct State {
    items: BTreeMap<String, Item>,
    index: HashMap<String, Meta>,
    revision: u64,
    scanning: bool,
    rescan_wanted: bool,
    pending: usize,
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub revision: u64,
    pub busy: bool,
    pub pending: usize,
    /// Absent when nothing changed since the revision the client has.
    pub items: Option<Vec<Item>>,
}

pub struct Library {
    root: PathBuf,
    cache: PathBuf,
    state: Mutex<State>,
    making: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub path: String,
    pub kind: Kind,
    pub size: u64,
    pub modified_ns: u128,
}

/// Lists media below `root`, skipping hidden folders, Photos libraries and our
/// own folders. Symlinks are not followed.
pub fn walk(root: &Path) -> Vec<Found> {
    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let Ok(kind) = entry.file_type() else { continue };
            if name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            if kind.is_dir() {
                let skip = [EXPORT_DIR, TEMPLATES_DIR, FONTS_DIR].contains(&&*name)
                    || name.to_lowercase().ends_with(".photoslibrary");
                if !skip {
                    stack.push(path);
                }
            } else if kind.is_file() {
                let (Some(kind), Some(rel), Ok(meta)) =
                    (kind_of(&path), relative(root, &path), entry.metadata())
                else {
                    continue;
                };
                let modified_ns = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_nanos());
                found.push(Found {
                    path: rel,
                    kind,
                    size: meta.len(),
                    modified_ns,
                });
            }
        }
    }
    found.sort_by(|a, b| a.path.cmp(&b.path));
    found
}

impl Found {
    /// FNV-1a over everything that identifies this version of the file.
    pub fn key(&self) -> String {
        let id = format!("{CACHE_VERSION}|{}|{}|{}", self.path, self.size, self.modified_ns);
        let hash = id.bytes().fold(0x6c62272e07bb014262b821756295c58d_u128, |h, b| {
            (h ^ u128::from(b)).wrapping_mul(0x0000000001000000000000000000013B)
        });
        format!("{hash:032x}")
    }
}

impl Library {
    pub fn new(root: &Path) -> Self {
        let cache = root.join(CACHE_DIR);
        let index = fs::read(cache.join("index.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self {
            root: root.to_path_buf(),
            cache,
            state: Mutex::new(State {
                index,
                revision: 1,
                ..State::default()
            }),
            making: Mutex::default(),
        }
    }

    pub fn snapshot(&self, since: u64) -> Snapshot {
        let s = self.state.lock().unwrap();
        Snapshot {
            revision: s.revision,
            busy: s.scanning,
            pending: s.pending,
            items: (s.revision != since).then(|| s.items.values().cloned().collect()),
        }
    }

    pub fn get(&self, path: &str) -> Option<Item> {
        self.state.lock().unwrap().items.get(path).cloned()
    }

    fn change<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        let mut s = self.state.lock().unwrap();
        s.revision += 1;
        f(&mut s)
    }

    /// Starts a background scan, or queues one if a scan is running.
    pub fn rescan(self: Arc<Self>, app: Arc<App>) {
        let start = self.change(|s| {
            s.rescan_wanted = s.scanning;
            !std::mem::replace(&mut s.scanning, true)
        });
        if start {
            std::thread::spawn(move || loop {
                self.scan(app.ffmpeg().as_deref());
                let again = self.change(|s| {
                    s.scanning = s.rescan_wanted;
                    std::mem::take(&mut s.rescan_wanted)
                });
                if !again {
                    break;
                }
            });
        }
    }

    /// Scans the folder and fills the cache. Blocking.
    pub fn scan(&self, ffmpeg: Option<&Ffmpeg>) {
        if let Err(e) = fs::create_dir_all(&self.cache) {
            eprintln!("can't create {}: {e}", self.cache.display());
        }
        let found = walk(&self.root);
        let keys: HashMap<&str, String> = found.iter().map(|f| (&*f.path, f.key())).collect();
        self.change(|s| {
            s.items.retain(|path, item| keys.get(&**path) == Some(&item.key));
            s.pending = found.len();
        });

        // Known files first: they need no I/O beyond a look in the cache folder.
        let cached: HashSet<String> = fs::read_dir(&self.cache)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        let mut new = Vec::new();
        self.change(|s| {
            for f in &found {
                let key = &keys[&*f.path];
                if s.items.get(&f.path).is_some_and(|i| i.error.is_none()) {
                    continue;
                }
                match s.index.get(key) {
                    Some(meta) => {
                        let mut item = make_item(f, key, Ok(meta.clone()));
                        item.ready = cached.contains(&Variant::Thumb.file(key))
                            && cached.contains(&Variant::Preview.file(key));
                        item.proxy = cached.contains(&Variant::Proxy.file(key))
                            && cached.contains(&Variant::Strip.file(key));
                        s.items.insert(f.path.clone(), item);
                    }
                    None => new.push(f),
                }
            }
        });

        let workers = std::thread::available_parallelism()
            .map_or(4, |n| n.get())
            .clamp(2, 6);
        let Ok(pool) = rayon::ThreadPoolBuilder::new().num_threads(workers).build() else {
            return;
        };
        pool.install(|| {
            new.par_iter().for_each(|f| {
                let key = &keys[&*f.path];
                let meta = self.read_meta(f, key, ffmpeg);
                self.change(|s| {
                    if let Ok(meta) = &meta {
                        s.index.insert(key.clone(), meta.clone());
                    }
                    s.items.insert(f.path.clone(), make_item(f, key, meta));
                });
            });
        });

        let todo: Vec<Item> = {
            let s = self.state.lock().unwrap();
            let needs = |i: &&Item| i.error.is_none() && (!i.ready || (i.kind == Kind::Video && !i.proxy));
            s.items.values().filter(needs).cloned().collect()
        };
        self.change(|s| s.pending = todo.len());
        let (photos, videos): (Vec<_>, Vec<_>) = todo.iter().partition(|i| i.kind == Kind::Photo);
        pool.install(|| {
            photos
                .par_iter()
                .for_each(|i| self.warm(i, &[Variant::Thumb], ffmpeg))
        });
        if ffmpeg.is_some() {
            // Posters first so that nothing stays blank. Encoding the proxies is
            // already parallel inside ffmpeg, so do them one at a time.
            pool.install(|| {
                videos
                    .par_iter()
                    .for_each(|i| self.warm(i, &[Variant::Thumb], ffmpeg))
            });
            for item in &videos {
                self.warm(item, &[Variant::Proxy, Variant::Strip], ffmpeg);
            }
        }
        self.change(|s| s.pending = 0);
        self.save_index(&keys.into_values().collect());
    }

    fn read_meta(&self, f: &Found, key: &str, ffmpeg: Option<&Ffmpeg>) -> Result<Meta> {
        let path = self.root.join(&f.path);
        match f.kind {
            Kind::Photo => {
                let path = self.readable(&path, key, ffmpeg)?;
                let h = photo::header(&path)?;
                Ok(Meta {
                    width: h.width,
                    height: h.height,
                    alpha: h.alpha,
                    trim: None,
                    video: None,
                })
            }
            Kind::Video => {
                let info = ffmpeg.context("ffmpeg is needed for videos")?.probe(&path)?;
                ensure!(info.duration > 0.0, "this video has no duration");
                Ok(Meta {
                    width: info.width,
                    height: info.height,
                    alpha: false,
                    trim: None,
                    video: Some(info),
                })
            }
        }
    }

    /// The photo itself, or a JPEG copy if browsers and the decoder can't read it.
    fn readable(&self, path: &Path, key: &str, ffmpeg: Option<&Ffmpeg>) -> Result<PathBuf> {
        if !is_heic(path) {
            return Ok(path.to_path_buf());
        }
        let dst = self.cache.join(Variant::Full.file(key));
        let lock = self.lock_for(key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if !dst.exists() {
            fs::create_dir_all(&self.cache)?;
            let tmp = temp_sibling(&dst);
            platform::heic_to_jpeg(path, &tmp, ffmpeg.map(Ffmpeg::program))?;
            fs::rename(&tmp, &dst)?;
        }
        Ok(dst)
    }

    fn warm(&self, item: &Item, variants: &[Variant], ffmpeg: Option<&Ffmpeg>) {
        let result = variants
            .iter()
            .try_for_each(|v| self.make(item, *v, ffmpeg).map(drop));
        self.change(|s| {
            s.pending = s.pending.saturating_sub(1);
            if let (Err(e), Some(i)) = (result, s.items.get_mut(&item.path)) {
                i.error = Some(format!("{e:#}"));
            }
        });
    }

    fn lock_for(&self, key: &str) -> Arc<Mutex<()>> {
        self.making
            .lock()
            .unwrap()
            .entry(key.to_owned())
            .or_default()
            .clone()
    }

    /// Returns a cached variant, creating it if needed. Blocking.
    pub fn make(&self, item: &Item, variant: Variant, ffmpeg: Option<&Ffmpeg>) -> Result<PathBuf> {
        let file = |v: Variant| self.cache.join(v.file(&item.key));
        let dst = file(variant);
        if dst.exists() {
            return Ok(dst);
        }
        let src = self.root.join(&item.path);
        let src = if item.kind == Kind::Photo {
            self.readable(&src, &item.key, ffmpeg)?
        } else {
            src
        };

        let lock = self.lock_for(&item.key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if dst.exists() {
            return Ok(dst);
        }
        fs::create_dir_all(&self.cache)?;
        let copies = [(THUMB, file(Variant::Thumb)), (PREVIEW, file(Variant::Preview))];
        let copies = [(copies[0].0, &*copies[0].1), (copies[1].0, &*copies[1].1)];

        match (item.kind, variant) {
            (Kind::Photo, Variant::Thumb | Variant::Preview) => {
                let pixels = photo::make_copies(&src, &copies)?;
                self.change(|s| {
                    if let Some(i) = s.items.get_mut(&item.path) {
                        i.ready = true;
                        i.alpha = pixels.transparent;
                        i.trim = pixels.transparent.then_some(pixels.trim);
                    }
                    if let Some(m) = s.index.get_mut(&item.key) {
                        m.alpha = pixels.transparent;
                        m.trim = pixels.transparent.then_some(pixels.trim);
                    }
                });
            }
            (Kind::Video, _) => {
                let ffmpeg = ffmpeg.context("ffmpeg is needed for videos")?;
                let info = self.video_info(item).context("unknown video")?;
                match variant {
                    Variant::Thumb | Variant::Preview => {
                        let poster = temp_sibling(&self.cache.join("poster.jpg"));
                        ffmpeg.make_poster(&src, &info, &poster)?;
                        let made = photo::make_copies(&poster, &copies);
                        let _ = fs::remove_file(&poster);
                        made?;
                        self.change(|s| s.items.get_mut(&item.path).map(|i| i.ready = true));
                    }
                    Variant::Proxy => ffmpeg.make_proxy(&src, &info, &dst)?,
                    Variant::Strip => {
                        ffmpeg.make_strip(&file(Variant::Proxy), &info, &dst)?;
                        self.change(|s| s.items.get_mut(&item.path).map(|i| i.proxy = true));
                    }
                    Variant::Full => bail!("videos have no full-size copy"),
                }
            }
            (Kind::Photo, _) => bail!("photos have no such variant"),
        }
        Ok(dst)
    }

    /// The file to serve when the browser asks for the original.
    pub fn original(&self, item: &Item, ffmpeg: Option<&Ffmpeg>) -> Result<PathBuf> {
        let path = paths::resolve(&self.root, &item.path).context("file is gone")?;
        self.readable(&path, &item.key, ffmpeg)
    }

    pub fn video_info(&self, item: &Item) -> Option<VideoInfo> {
        self.state.lock().unwrap().index.get(&item.key)?.video.clone()
    }

    /// Saves the index and drops cache entries for files that are gone.
    fn save_index(&self, live: &HashSet<String>) {
        let json = {
            let mut s = self.state.lock().unwrap();
            s.index.retain(|key, _| live.contains(key));
            serde_json::to_vec(&s.index)
        };
        if let Ok(json) = json {
            if let Err(e) = write_atomic(&self.cache.join("index.json"), &json) {
                eprintln!("can't save the cache index: {e}");
            }
        }
        self.making.lock().unwrap().retain(|key, _| live.contains(key));
        for entry in fs::read_dir(&self.cache).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let stale = name
                .split_once('-')
                .is_some_and(|(key, _)| key.len() == 32 && !live.contains(key));
            if stale {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn make_item(f: &Found, key: &str, meta: Result<Meta>) -> Item {
    let (folder, name) = f.path.rsplit_once('/').unwrap_or(("", &f.path));
    let mut item = Item {
        path: f.path.clone(),
        name: name.to_owned(),
        folder: folder.to_owned(),
        kind: f.kind,
        key: key.to_owned(),
        size: f.size,
        modified: (f.modified_ns / 1_000_000) as u64,
        width: 0,
        height: 0,
        alpha: false,
        trim: None,
        duration: 0.0,
        fps: 0.0,
        rotation: 0,
        audio: false,
        hdr: false,
        ready: false,
        proxy: false,
        error: None,
    };
    match meta {
        Ok(meta) => {
            (item.width, item.height) = (meta.width, meta.height);
            (item.alpha, item.trim) = (meta.alpha, meta.trim);
            if let Some(v) = meta.video {
                (item.duration, item.fps, item.rotation) = (v.duration, v.fps, v.rotation);
                (item.audio, item.hdr) = (v.audio_stream.is_some(), v.hdr);
            }
        }
        Err(e) => item.error = Some(format!("{e:#}")),
    }
    item
}
