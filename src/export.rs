// SPDX-License-Identifier: MIT OR Apache-2.0
//! Export jobs.
//!
//! The browser renders, this module writes. Slides go to a hidden folder first
//! and the finished export is moved into place in one step, so a cancelled or
//! failed export never leaves half a carousel behind.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::{
    filtergraph::{self, Clip, Glass, Layer, Placement, Slide, Timing},
    limits::LIMITS,
    paths::{safe_name, EXPORT_DIR},
    App,
};

#[derive(Default)]
pub struct Exports {
    jobs: Mutex<HashMap<u64, Arc<Job>>>,
    next: AtomicU64,
}

pub struct Job {
    work: PathBuf,
    dest: PathBuf,
    slides: usize,
    progress: Mutex<Progress>,
    cancel: watch::Sender<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    /// 0 to 1 for each slide.
    pub slides: Vec<f64>,
    pub error: Option<String>,
    /// Set once the export is complete.
    pub folder: Option<String>,
    pub files: Vec<String>,
}

/// A video slide as described by the browser. Layers are listed bottom to top.
#[derive(Debug, Deserialize)]
pub struct VideoSlide {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub margin: u32,
    pub layers: Vec<LayerSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum LayerSpec {
    Static { file: String },
    Video(ClipSpec),
    Glass(Glass),
}

#[derive(Debug, Deserialize)]
pub struct ClipSpec {
    /// Path of the source video, relative to the opened folder.
    pub path: String,
    pub timing: Timing,
    pub place: Placement,
    pub mask: String,
    pub fx: Option<String>,
    pub lut: Option<String>,
}

/// `<project> 001`, `<project> 002`, ... after the highest existing number.
fn next_folder(dir: &Path, project: &str) -> PathBuf {
    let highest = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            name.strip_prefix(project)?.strip_prefix(' ')?.parse::<u32>().ok()
        })
        .max()
        .unwrap_or(0);
    dir.join(format!("{project} {:03}", highest + 1))
}

impl Exports {
    pub fn start(&self, root: &Path, project: &str, slides: usize) -> Result<u64> {
        let project = safe_name(project).context("that name can't be used for a folder")?;
        ensure!(
            (1..=LIMITS.max_slides).contains(&slides),
            "a carousel has 1 to {} slides",
            LIMITS.max_slides
        );
        let dir = root.join(EXPORT_DIR);
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let work = dir.join(format!(".export-{}-{id}", std::process::id()));
        fs::create_dir_all(&work).context("can't create the export folder")?;
        let job = Job {
            work,
            dest: next_folder(&dir, project),
            slides,
            progress: Mutex::new(Progress {
                slides: vec![0.0; slides],
                error: None,
                folder: None,
                files: Vec::new(),
            }),
            cancel: watch::channel(false).0,
        };
        self.jobs.lock().unwrap().insert(id, Arc::new(job));
        Ok(id)
    }

    pub fn get(&self, id: u64) -> Result<Arc<Job>> {
        self.jobs
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .context("no such export")
    }

    /// Stops ffmpeg and deletes everything the job wrote.
    pub fn cancel(&self, id: u64) -> Result<()> {
        let job = self.jobs.lock().unwrap().remove(&id).context("no such export")?;
        job.abort();
        Ok(())
    }

    pub fn cancel_all(&self) {
        for (_, job) in self.jobs.lock().unwrap().drain() {
            job.abort();
        }
    }
}

impl Job {
    pub fn progress(&self) -> Progress {
        self.progress.lock().unwrap().clone()
    }

    fn set_progress(&self, slide: usize, value: f64) {
        self.progress.lock().unwrap().slides[slide - 1] = value;
    }

    fn abort(&self) {
        let _ = self.cancel.send(true);
        // ffmpeg may take a moment to let go of its files on Windows.
        let work = self.work.clone();
        for _ in 0..20 {
            if fs::remove_dir_all(&work).is_ok() || !work.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    fn check_slide(&self, slide: usize) -> Result<()> {
        ensure!((1..=self.slides).contains(&slide), "no slide {slide}");
        ensure!(!*self.cancel.borrow(), "cancelled");
        Ok(())
    }

    fn layer_dir(&self, slide: usize) -> PathBuf {
        self.work.join(format!("layers-{slide:02}"))
    }

    /// Stores a finished photo slide as `NN.jpg`.
    pub fn write_photo(&self, slide: usize, jpeg: &[u8]) -> Result<()> {
        self.check_slide(slide)?;
        ensure!(
            image::guess_format(jpeg).ok() == Some(image::ImageFormat::Jpeg),
            "slide {slide} is not a JPEG"
        );
        fs::write(self.work.join(format!("{slide:02}.jpg")), jpeg)?;
        self.set_progress(slide, 1.0);
        Ok(())
    }

    /// Stores one input (PNG or .cube) for a video slide.
    pub fn write_layer(&self, slide: usize, file: &str, bytes: &[u8]) -> Result<()> {
        self.check_slide(slide)?;
        let dir = self.layer_dir(slide);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join(layer_name(file)?), bytes)?;
        Ok(())
    }

    /// Encodes a video slide as `NN.mp4`.
    pub async fn encode(&self, app: &App, slide: usize, spec: VideoSlide) -> Result<()> {
        self.check_slide(slide)?;
        let result = self.try_encode(app, slide, spec).await;
        let _ = fs::remove_dir_all(self.layer_dir(slide));
        if let Err(e) = &result {
            self.progress.lock().unwrap().error = Some(format!("Slide {slide}: {e:#}"));
        }
        result
    }

    async fn try_encode(&self, app: &App, slide: usize, spec: VideoSlide) -> Result<()> {
        let ffmpeg = app.ffmpeg().context("ffmpeg is needed to export video slides")?;
        let dir = self.layer_dir(slide);
        let file = |name: String| -> Result<String> {
            let name = layer_name(&name)?.to_owned();
            ensure!(dir.join(&name).is_file(), "layer {name} was not uploaded");
            Ok(name)
        };
        ensure!(
            (2..=4096).contains(&spec.width) && (2..=4096).contains(&spec.height),
            "bad slide size"
        );
        ensure!(spec.margin < spec.width / 2, "bad margin");
        let mut layers = Vec::new();
        for layer in spec.layers {
            layers.push(match layer {
                LayerSpec::Static { file: f } => Layer::Static(file(f)?),
                LayerSpec::Glass(mut g) => {
                    let fits = |at: u32, size: u32, max: u32| {
                        size > 0 && at.checked_add(size).is_some_and(|end| end <= max)
                    };
                    ensure!(
                        fits(g.x, g.w, spec.width) && fits(g.y, g.h, spec.height),
                        "bad glass"
                    );
                    ensure!((0.0..=1000.0).contains(&g.blur), "bad blur");
                    g.map = file(g.map)?;
                    Layer::Glass(g)
                }
                LayerSpec::Video(c) => {
                    let item = app.library.get(&c.path).context("a video is missing")?;
                    let info = app.library.video_info(&item).context("a video is unreadable")?;
                    let t = &c.timing;
                    ensure!(
                        t.start >= 0.0 && t.end > t.start && (0.05..=20.0).contains(&t.speed),
                        "bad trim or speed"
                    );
                    ensure!(c.place.scale > 0.0 && c.place.scale.is_finite(), "bad scale");
                    Layer::Clip(Box::new(Clip {
                        source: app.library.original(&item, None)?,
                        source_size: (info.width, info.height),
                        anamorphic: info.anamorphic,
                        audio_stream: info.audio_stream,
                        to_sdr: ffmpeg.to_sdr(&info),
                        matrix: ffmpeg.matrix(&info).to_owned(),
                        timing: c.timing,
                        place: c.place,
                        mask: file(c.mask)?,
                        fx: c.fx.map(&file).transpose()?,
                        lut: c.lut.map(&file).transpose()?,
                    }))
                }
            });
        }
        let plan = filtergraph::plan(&Slide {
            width: spec.width,
            height: spec.height,
            margin: spec.margin,
            layers,
        });
        let out = self.work.join(format!("{slide:02}.mp4"));
        let total = plan.duration;
        let mut cancel = self.cancel.subscribe();
        tokio::select! {
            result = ffmpeg.encode(&dir, &plan, &out, |t| self.set_progress(slide, (t / total).min(0.99))) => result?,
            _ = cancel.wait_for(|c| *c) => bail!("cancelled"),
        }
        self.set_progress(slide, 1.0);
        Ok(())
    }

    /// Checks that every slide is there and moves the export into place.
    pub fn finish(&self) -> Result<PathBuf> {
        ensure!(!*self.cancel.borrow(), "cancelled");
        let mut files = Vec::new();
        for n in 1..=self.slides {
            let file = ["jpg", "mp4"]
                .map(|ext| format!("{n:02}.{ext}"))
                .into_iter()
                .find(|f| self.work.join(f).is_file())
                .with_context(|| format!("slide {n} is missing"))?;
            files.push(file);
        }
        let mut dest = self.dest.clone();
        // Another export may have taken the number in the meantime.
        while dest.exists() {
            let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            let project = name.rsplit_once(' ').map_or(name, |(p, _)| p).to_owned();
            dest = next_folder(dest.parent().context("no export folder")?, &project);
        }
        fs::rename(&self.work, &dest).context("can't move the export into place")?;
        let mut p = self.progress.lock().unwrap();
        p.folder = Some(dest.display().to_string());
        p.files = files;
        Ok(dest)
    }
}

/// Layer files have plain generated names such as `mask3.png`.
fn layer_name(name: &str) -> Result<&str> {
    let (stem, ext) = name.split_once('.').context("bad layer name")?;
    let ok = !stem.is_empty()
        && stem.len() < 32
        && stem.chars().all(|c| c.is_ascii_alphanumeric())
        && matches!(ext, "png" | "cube");
    ensure!(ok, "bad layer name");
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg() -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(4, 5)
            .write_to(&mut out, image::ImageFormat::Jpeg)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn writes_numbered_files_into_numbered_folders() {
        let dir = tempfile::tempdir().unwrap();
        let exports = Exports::default();
        for run in ["Trip 001", "Trip 002"] {
            let job = exports
                .get(exports.start(dir.path(), "Trip", 2).unwrap())
                .unwrap();
            job.write_photo(2, &jpeg()).unwrap();
            assert!(job.finish().is_err(), "slide 1 is missing");
            job.write_photo(1, &jpeg()).unwrap();
            let out = job.finish().unwrap();
            assert_eq!(out, dir.path().join(EXPORT_DIR).join(run));
            assert!(out.join("01.jpg").exists() && out.join("02.jpg").exists());
            assert_eq!(job.progress().files, ["01.jpg", "02.jpg"]);
        }
    }

    #[test]
    fn cancelling_removes_everything() {
        let dir = tempfile::tempdir().unwrap();
        let exports = Exports::default();
        let id = exports.start(dir.path(), "Trip", 1).unwrap();
        let job = exports.get(id).unwrap();
        job.write_photo(1, &jpeg()).unwrap();
        exports.cancel(id).unwrap();
        assert!(job.write_photo(1, &jpeg()).is_err());
        assert!(exports.get(id).is_err());
        assert_eq!(fs::read_dir(dir.path().join(EXPORT_DIR)).unwrap().count(), 0);
    }

    #[test]
    fn rejects_bad_input() {
        let dir = tempfile::tempdir().unwrap();
        let exports = Exports::default();
        assert!(exports.start(dir.path(), "../x", 1).is_err());
        assert!(exports.start(dir.path(), "x", 0).is_err());
        assert!(exports.start(dir.path(), "x", 21).is_err());
        let job = exports.get(exports.start(dir.path(), "x", 1).unwrap()).unwrap();
        assert!(job.write_photo(1, b"<html>").is_err());
        assert!(job.write_photo(2, &jpeg()).is_err());
        assert!(job.write_layer(1, "../a.png", b"").is_err());
        assert!(job.write_layer(1, "a.sh", b"").is_err());
        assert!(job.write_layer(1, "mask1.png", b"").is_ok());
    }
}
