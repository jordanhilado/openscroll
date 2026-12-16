// SPDX-License-Identifier: MIT OR Apache-2.0
//! Generates a small folder of placeholder media for trying OpenScroll and for
//! the browser test: `cargo run --release --example samples -- demo`.
//!
//! Everything is computed, so there is nothing to license. With ffmpeg on the
//! PATH it also makes two short clips.

use std::{f32::consts::PI, path::Path, process::Command};

use image::{Rgb, RgbImage, Rgba, RgbaImage};

type Color = [f32; 3];
/// Name, width, height, sky and hills.
type Scene = (&'static str, u32, u32, [Color; 2], [Color; 2]);

fn mix(a: Color, b: Color, t: f32) -> Color {
    let t = t.clamp(0.0, 1.0);
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
}

/// Smooth one-dimensional noise for ridgelines.
fn ridge(x: f32, seed: f32) -> f32 {
    (1..6)
        .map(|o| {
            let f = 1.7f32.powi(o);
            (x * f * 2.1 + seed * f + (x * f + seed).sin()).sin() / f
        })
        .sum()
}

/// Hills in front of a low sun.
fn landscape(w: u32, h: u32, sky: [Color; 2], hills: [Color; 2], seed: f32) -> RgbImage {
    let sun = (0.3 + 0.4 * (seed * 3.3).sin().abs(), 0.42);
    let aspect = w as f32 / h as f32;
    RgbImage::from_fn(w, h, |px, py| {
        let (x, y) = (px as f32 / w as f32, py as f32 / h as f32);
        let mut c = mix(sky[0], sky[1], y / 0.62);
        let d = ((x - sun.0) * aspect).hypot(y - sun.1);
        c = mix(c, [1.0, 0.93, 0.78], (1.0 - d * 3.2).max(0.0).powi(2) * 0.8);
        if d < 0.055 {
            c = [1.0, 0.97, 0.88];
        }
        for layer in 0..6 {
            let t = layer as f32 / 5.0;
            let top = 0.5 + t * 0.4 + ridge(x * aspect * (1.0 + t), seed + t * 9.0) * (0.03 + 0.035 * t);
            if y > top {
                c = mix(
                    mix(hills[0], hills[1], t),
                    sky[1],
                    (1.0 - t) * (0.5 - (y - top)).max(0.0) * 0.6,
                );
            }
        }
        Rgb(c.map(|v| (v.clamp(0.0, 1.0) * 255.0) as u8))
    })
}

/// A rosette on a transparent background with generous margins.
fn badge(color: Color) -> RgbaImage {
    RgbaImage::from_fn(900, 1200, |px, py| {
        let (x, y) = (px as f32 - 450.0, py as f32 - 560.0);
        let (r, a) = (x.hypot(y), y.atan2(x));
        let edge = 265.0 + 18.0 * (a * 12.0).cos();
        let ribbon = y > 150.0 && y < 440.0 && (x.abs() - 60.0 - y * 0.2).abs() < 52.0;
        let star = r < 150.0 * (0.62 + 0.38 * ((a + PI / 2.0) * 5.0).cos().abs());
        let c = if r < edge {
            if star || (r > 205.0 && r < 217.0) {
                [1.0, 0.97, 0.9]
            } else {
                color
            }
        } else if ribbon {
            mix(color, [0.1, 0.1, 0.15], 0.35)
        } else {
            return Rgba([0, 0, 0, 0]);
        };
        let alpha = if ribbon { 1.0 } else { (edge - r).clamp(0.0, 1.0) };
        let [r, g, b] = c.map(|v| (v * 255.0) as u8);
        Rgba([r, g, b, (alpha * 255.0) as u8])
    })
}

fn clip(dir: &Path, name: &str, size: &str, seconds: u32, tone: u32) {
    let video = format!(
        "gradients=s={size}:r=30:d={seconds}:c0=0x12355b:c1=0xf2a65a:c2=0x772f1a:speed=0.03:seed={tone}"
    );
    let audio = format!("sine=frequency={tone}:duration={seconds}");
    let status = Command::new("ffmpeg")
        .args([
            "-v", "error", "-y", "-f", "lavfi", "-i", &video, "-f", "lavfi", "-i", &audio,
        ])
        .args([
            "-vf",
            "drawbox=x='mod(t*200,iw)':y=ih/2-60:w=120:h=120:color=white@0.9:t=fill",
        ])
        .args([
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "20",
            "-colorspace",
            "bt709",
        ])
        .args([
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-c:a",
            "aac",
            "-shortest",
        ])
        .arg(dir.join(name))
        .status();
    if !status.is_ok_and(|s| s.success()) {
        eprintln!("skipped {name}: it needs ffmpeg with libx264");
    }
}

fn main() -> anyhow::Result<()> {
    let dir = std::env::args().nth(1).unwrap_or_else(|| "demo".into());
    let dir = Path::new(&dir);
    let (photos, stickers, clips) = (dir.join("Photos"), dir.join("Stickers"), dir.join("Clips"));
    for d in [&photos, &stickers, &clips] {
        std::fs::create_dir_all(d)?;
    }
    let scenes: [Scene; 6] = [
        (
            "dawn",
            1200,
            1600,
            [[0.28, 0.36, 0.6], [0.98, 0.72, 0.52]],
            [[0.55, 0.42, 0.5], [0.12, 0.13, 0.22]],
        ),
        (
            "panorama",
            2400,
            1200,
            [[0.16, 0.42, 0.62], [0.95, 0.85, 0.68]],
            [[0.36, 0.55, 0.6], [0.05, 0.16, 0.2]],
        ),
        (
            "forest",
            1200,
            1600,
            [[0.56, 0.72, 0.74], [0.9, 0.92, 0.82]],
            [[0.42, 0.58, 0.5], [0.05, 0.16, 0.12]],
        ),
        (
            "dusk",
            1200,
            1600,
            [[0.12, 0.1, 0.28], [0.92, 0.4, 0.36]],
            [[0.42, 0.2, 0.36], [0.05, 0.03, 0.1]],
        ),
        (
            "desert",
            1600,
            1200,
            [[0.35, 0.62, 0.8], [0.99, 0.88, 0.7]],
            [[0.88, 0.6, 0.4], [0.38, 0.16, 0.1]],
        ),
        (
            "fog",
            1200,
            1200,
            [[0.62, 0.66, 0.7], [0.88, 0.88, 0.86]],
            [[0.66, 0.68, 0.7], [0.2, 0.23, 0.27]],
        ),
    ];
    for (i, (name, w, h, sky, hills)) in scenes.into_iter().enumerate() {
        landscape(w, h, sky, hills, i as f32 * 1.37 + 0.4).save(photos.join(format!("{name}.jpg")))?;
    }
    badge([0.95, 0.42, 0.24]).save(stickers.join("rosette.png"))?;
    badge([0.16, 0.45, 0.62]).save(stickers.join("rosette-blue.png"))?;
    clip(&clips, "portrait.mp4", "720x1280", 4, 330);
    clip(&clips, "wide.mp4", "1280x720", 3, 440);
    println!("Sample media is in {}", dir.display());
    Ok(())
}
