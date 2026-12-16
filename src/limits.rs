// SPDX-License-Identifier: MIT OR Apache-2.0
//! Instagram's limits, all read from `config/limits.json`.

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

pub const JSON: &str = include_str!("../config/limits.json");

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Limits {
    pub max_slides: usize,
    pub max_video_seconds: f64,
    pub min_video_seconds: f64,
    pub max_image_bytes: u64,
    pub max_video_bytes: u64,
    pub video_fps: u32,
    pub video_max_kbps: u32,
    pub audio_kbps: u32,
    pub audio_hz: u32,
    pub jpeg_quality: f64,
}

pub static LIMITS: LazyLock<Limits> =
    LazyLock::new(|| serde_json::from_str(JSON).expect("config/limits.json is valid"));
