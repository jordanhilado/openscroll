// SPDX-License-Identifier: MIT OR Apache-2.0
//! Everything that runs the system's `ffmpeg` and `ffprobe`.
//!
//! OpenScroll never bundles ffmpeg. [`Ffmpeg::locate`] finds it, [`Ffmpeg::probe`]
//! reads metadata, the `make_*` methods produce cached editing copies and
//! [`Ffmpeg::encode`] runs an export built by [`crate::filtergraph`].

use std::{
    env,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

use crate::{filtergraph::Plan, limits::LIMITS, paths::temp_sibling};

/// Only local files may be opened: a crafted "video" can't reach the network.
pub const LOCAL_ONLY: [&str; 2] = ["-protocol_whitelist", "file,pipe,data"];

/// Frames in the trimmer's filmstrip.
pub const STRIP_FRAMES: u32 = 12;

#[derive(Debug, Clone)]
pub struct Ffmpeg {
    ffmpeg: PathBuf,
    ffprobe: PathBuf,
    pub version: String,
    pub encoder: Encoder,
    convert: Convert,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Encoder {
    X264,
    VideoToolbox,
    MediaFoundation,
    OpenH264,
}

/// What this build can convert between colour spaces with.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Convert {
    Zscale,
    Swscale,
    None,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct VideoInfo {
    /// Size as displayed, with rotation applied.
    pub width: u32,
    pub height: u32,
    pub duration: f64,
    pub fps: f64,
    pub rotation: i32,
    /// Index of the first audio stream ffmpeg can decode.
    pub audio_stream: Option<u32>,
    pub hdr: bool,
    /// Wider colours than BT.709, such as the Display P3 that phones record.
    #[serde(default)]
    pub wide_gamut: bool,
    /// Pixels aren't square, so frames are stored narrower or wider than shown.
    #[serde(default)]
    pub anamorphic: bool,
    /// swscale name of the YCbCr matrix.
    pub matrix: String,
}

fn find(program: &str) -> Option<PathBuf> {
    let file = format!("{program}{}", env::consts::EXE_SUFFIX);
    let path = env::var_os("PATH").unwrap_or_default();
    // Apps started from a desktop launcher often miss the package manager's folder.
    let extra = ["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from);
    env::split_paths(&path)
        .chain(extra)
        .map(|dir| dir.join(&file))
        .find(|p| p.is_file())
}

fn output(command: &mut Command) -> Result<String> {
    let out = command.stdin(Stdio::null()).output()?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        bail!("{}", first_lines(&err, 4));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The first error is the cause; the ones after it are usually its echoes.
fn first_lines(text: &str, n: usize) -> String {
    text.trim().lines().take(n).collect::<Vec<_>>().join("\n")
}

impl Ffmpeg {
    pub fn locate() -> Option<Self> {
        Self::at(find("ffmpeg")?, find("ffprobe")?)
            .map_err(|e| eprintln!("found ffmpeg, but it doesn't work: {e:#}"))
            .ok()
    }

    fn at(ffmpeg: PathBuf, ffprobe: PathBuf) -> Result<Self> {
        let ask = |args: &[&str]| output(Command::new(&ffmpeg).arg("-hide_banner").args(args));
        let version = ask(&["-version"])?
            .split_whitespace()
            .nth(2)
            .unwrap_or("unknown")
            .to_owned();
        let encoders = ask(&["-encoders"])?;
        let encoder = [
            ("libx264 ", Encoder::X264),
            ("h264_videotoolbox ", Encoder::VideoToolbox),
            ("h264_mf ", Encoder::MediaFoundation),
            ("libopenh264 ", Encoder::OpenH264),
        ]
        .into_iter()
        .find(|(name, _)| encoders.contains(name))
        .map(|(_, e)| e)
        .context("no H.264 encoder")?;
        let convert = if ask(&["-filters"])?.contains(" zscale ") {
            Convert::Zscale
        } else if ask(&["-h", "filter=scale"])?.contains("out_transfer") {
            Convert::Swscale
        } else {
            Convert::None
        };
        Ok(Self {
            ffmpeg,
            ffprobe,
            version,
            encoder,
            convert,
        })
    }

    pub fn program(&self) -> &Path {
        &self.ffmpeg
    }

    pub fn probe(&self, path: &Path) -> Result<VideoInfo> {
        let json = output(
            Command::new(&self.ffprobe)
                .args(["-v", "error", "-of", "json", "-show_streams", "-show_format"])
                .args(LOCAL_ONLY)
                .arg(path),
        )?;
        parse_probe(&serde_json::from_str(&json)?)
    }

    /// Filters that turn a source into 8-bit BT.709 SDR. Empty if it already is.
    pub fn to_sdr(&self, info: &VideoInfo) -> &'static str {
        if !info.hdr && info.wide_gamut {
            return match self.convert {
                Convert::Zscale => "zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p,",
                Convert::Swscale => {
                    "scale=out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv:\
                     intent=relative_colorimetric,format=yuv420p,"
                }
                Convert::None => "",
            };
        }
        match (info.hdr, self.convert) {
            (true, Convert::Zscale) => {
                "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,\
                 zscale=t=bt709:m=bt709:r=tv,format=yuv420p,"
            }
            (true, Convert::Swscale) => {
                "scale=out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv:\
                 intent=perceptual,format=yuv420p,"
            }
            _ => "",
        }
    }

    /// The YCbCr matrix of frames that went through [`Self::to_sdr`].
    pub fn matrix<'a>(&self, info: &'a VideoInfo) -> &'a str {
        if info.needs_conversion() && self.convert != Convert::None {
            "bt709"
        } else {
            &info.matrix
        }
    }

    fn run(&self, src: &Path, before: &[&str], after: &[&str], dst: &Path) -> Result<()> {
        let tmp = temp_sibling(dst);
        let result = output(
            Command::new(&self.ffmpeg)
                .args(["-v", "error", "-nostdin", "-y"])
                .args(before)
                .args(LOCAL_ONLY)
                .arg("-i")
                .arg(src)
                .args(after)
                .arg(&tmp),
        )
        .and_then(|_| Ok(std::fs::rename(&tmp, dst)?));
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result
    }

    /// A full-frame JPEG from near the start.
    pub fn make_poster(&self, src: &Path, info: &VideoInfo, dst: &Path) -> Result<()> {
        let at = format!("{:.3}", (info.duration * 0.1).min(1.0));
        let vf = format!(
            "{}scale={}:in_color_matrix={}:out_color_matrix=bt601:out_range=pc,setsar=1,format=yuvj420p",
            self.to_sdr(info),
            fit(info, 1080),
            self.matrix(info),
        );
        self.run(
            src,
            &["-ss", &at],
            &["-frames:v", "1", "-vf", &vf, "-q:v", "3"],
            dst,
        )
    }

    /// A light H.264 copy for editing: ~720p, 30 fps, frequent keyframes for scrubbing.
    pub fn make_proxy(&self, src: &Path, info: &VideoInfo, dst: &Path) -> Result<()> {
        let vf = format!(
            "{}fps={},scale={}:in_color_matrix={}:out_color_matrix=bt709:out_range=tv,setsar=1,format=yuv420p,{TAG_BT709}",
            self.to_sdr(info),
            LIMITS.video_fps,
            fit(info, 720),
            self.matrix(info),
        );
        let audio = info.audio_stream.map(|i| format!("0:{i}"));
        let mut args = vec!["-map", "0:v:0"];
        if let Some(audio) = &audio {
            args.extend(["-map", audio, "-c:a", "aac", "-b:a", "128k", "-ac", "2"]);
        }
        args.extend(["-vf", &vf, "-g", "10", "-movflags", "+faststart"]);
        args.extend(self.encoder.fast());
        self.run(src, &[], &args, dst)
    }

    /// `STRIP_FRAMES` evenly spaced frames side by side, made from the proxy.
    pub fn make_strip(&self, proxy: &Path, info: &VideoInfo, dst: &Path) -> Result<()> {
        let vf = format!(
            "fps={STRIP_FRAMES}/{:.4}:start_time=0,scale=-2:96,tile={STRIP_FRAMES}x1",
            info.duration.max(0.1)
        );
        self.run(
            proxy,
            &[],
            &["-an", "-frames:v", "1", "-vf", &vf, "-q:v", "4"],
            dst,
        )
    }

    /// Runs an export in `dir`, reporting seconds encoded. Dropping the future
    /// kills ffmpeg, which is how cancelling works.
    pub async fn encode(&self, dir: &Path, plan: &Plan, dst: &Path, progress: impl Fn(f64)) -> Result<()> {
        let mut child = tokio::process::Command::new(&self.ffmpeg)
            .current_dir(dir)
            .args(["-v", "error", "-nostdin", "-y", "-nostats", "-progress", "pipe:1"])
            .args(&plan.inputs)
            .args(["-filter_complex", &plan.graph])
            .args(&plan.maps)
            .args(["-t", &format!("{:.4}", plan.duration)])
            .args([
                "-r",
                &LIMITS.video_fps.to_string(),
                "-g",
                "60",
                "-movflags",
                "+faststart",
            ])
            .args(self.encoder.best())
            .arg(dst)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;

        let mut stderr = child.stderr.take().expect("stderr is piped");
        let errors = tokio::spawn(async move {
            let mut text = Vec::new();
            let _ = stderr.read_to_end(&mut text).await;
            String::from_utf8_lossy(&text).into_owned()
        });
        let mut lines = BufReader::new(child.stdout.take().expect("stdout is piped")).lines();
        while let Some(line) = lines.next_line().await? {
            if let Some(us) = line
                .strip_prefix("out_time_us=")
                .and_then(|s| s.parse::<f64>().ok())
            {
                progress((us / 1e6).clamp(0.0, plan.duration));
            }
        }
        if !child.wait().await?.success() {
            bail!("ffmpeg failed: {}", first_lines(&errors.await?, 6));
        }
        Ok(())
    }
}

/// Labels the frames, so that every player shows the colours we meant. (The
/// output options of the same name no longer reach the file in recent ffmpeg.)
pub const TAG_BT709: &str = "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709";

impl Encoder {
    fn fast(self) -> &'static [&'static str] {
        match self {
            Self::X264 => &["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"],
            Self::VideoToolbox => &["-c:v", "h264_videotoolbox", "-b:v", "5M"],
            Self::MediaFoundation => &["-c:v", "h264_mf", "-b:v", "5M"],
            Self::OpenH264 => &["-c:v", "libopenh264", "-b:v", "5M"],
        }
    }

    fn best(self) -> Vec<String> {
        let max = format!("{}k", LIMITS.video_max_kbps);
        let args: &[&str] = match self {
            Self::X264 => &[
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-crf",
                "16",
                "-profile:v",
                "high",
                "-maxrate",
                &max,
                "-bufsize",
                &max,
            ],
            Self::VideoToolbox => &["-c:v", "h264_videotoolbox", "-b:v", "16M", "-maxrate", &max],
            Self::MediaFoundation => &["-c:v", "h264_mf", "-b:v", "16M"],
            Self::OpenH264 => &["-c:v", "libopenh264", "-b:v", "16M"],
        };
        args.iter().map(|s| s.to_string()).collect()
    }
}

/// `width:height` with the short side at most `short`, both even.
fn fit(info: &VideoInfo, short: u32) -> String {
    let scale = (f64::from(short) / f64::from(info.width.min(info.height).max(1))).min(1.0);
    let even = |v: u32| ((f64::from(v) * scale / 2.0).round() as u32 * 2).max(2);
    format!("{}:{}", even(info.width), even(info.height))
}

impl VideoInfo {
    /// Whether the colours themselves need converting, not just the matrix.
    fn needs_conversion(&self) -> bool {
        self.hdr || self.wide_gamut
    }
}

fn parse_probe(json: &Value) -> Result<VideoInfo> {
    let streams = json["streams"].as_array().context("no streams")?;
    let of_type = |t: &'static str| streams.iter().filter(move |s| s["codec_type"] == t);
    let video = of_type("video")
        .find(|s| s["disposition"]["attached_pic"] != 1)
        .context("no video stream")?;
    let size = |key: &str| video[key].as_u64().filter(|v| *v > 0).map(|v| v as u32);
    let (mut width, mut height) = size("width").zip(size("height")).context("no video size")?;

    let pixel = video["sample_aspect_ratio"]
        .as_str()
        .and_then(|s| ratio(s, ':'))
        .unwrap_or(1.0);
    width = (f64::from(width) * pixel).round() as u32;
    let rotation = video["side_data_list"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|d| d["rotation"].as_f64())
        .map_or(0, |r| (r.round() as i32).rem_euclid(360));
    if rotation % 180 == 90 {
        std::mem::swap(&mut width, &mut height);
    }
    let seconds = |v: &Value| v["duration"].as_str()?.parse::<f64>().ok();
    let rate = |key: &str| video[key].as_str().and_then(|s| ratio(s, '/'));
    let text = |key: &str| video[key].as_str().unwrap_or("");
    let matrix = match text("color_space") {
        "bt709" => "bt709",
        "smpte170m" | "bt470bg" => "smpte170m",
        s if s.starts_with("bt2020") => "bt2020",
        // Untagged: follow the same rule of thumb as browsers.
        _ if width.min(height) >= 720 => "bt709",
        _ => "smpte170m",
    };
    Ok(VideoInfo {
        width,
        height,
        duration: seconds(video).or_else(|| seconds(&json["format"])).unwrap_or(0.0),
        fps: rate("avg_frame_rate")
            .or_else(|| rate("r_frame_rate"))
            .unwrap_or(0.0),
        rotation,
        // Newer iPhones add a spatial audio track (APAC) that ffmpeg can't decode.
        audio_stream: of_type("audio")
            .find(|s| {
                s["codec_name"]
                    .as_str()
                    .is_some_and(|c| c != "apple_apac" && c != "unknown")
            })
            .and_then(|s| s["index"].as_u64())
            .map(|i| i as u32),
        hdr: matches!(text("color_transfer"), "arib-std-b67" | "smpte2084"),
        anamorphic: pixel != 1.0,
        wide_gamut: matches!(text("color_primaries"), "smpte432" | "smpte431" | "bt2020"),
        matrix: matrix.into(),
    })
}

fn ratio(s: &str, sep: char) -> Option<f64> {
    let (a, b) = s.split_once(sep)?;
    let (a, b): (f64, f64) = (a.parse().ok()?, b.parse().ok()?);
    (a > 0.0 && b > 0.0).then(|| a / b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_an_iphone_clip() {
        let info = parse_probe(&json!({
            "streams": [
                {"index": 0, "codec_type": "video", "codec_name": "hevc", "width": 1920, "height": 1080,
                 "avg_frame_rate": "60000/1001", "duration": "10.5", "color_space": "bt2020nc",
                 "color_transfer": "arib-std-b67", "side_data_list": [{"rotation": -90}]},
                {"index": 1, "codec_type": "audio", "codec_name": "apple_apac"},
                {"index": 2, "codec_type": "audio", "codec_name": "aac"}
            ],
            "format": {"duration": "10.6"}
        }))
        .unwrap();
        assert_eq!((info.width, info.height, info.rotation), (1080, 1920, 270));
        assert_eq!(info.audio_stream, Some(2));
        assert_eq!(info.duration, 10.5);
        assert!((info.fps - 59.94).abs() < 0.01);
        assert!(info.hdr);
    }

    #[test]
    fn falls_back_when_fields_are_missing() {
        let info = parse_probe(&json!({
            "streams": [{"codec_type": "video", "width": 640, "height": 360, "avg_frame_rate": "0/0"}],
            "format": {"duration": "2"}
        }))
        .unwrap();
        assert_eq!((info.duration, info.fps, info.audio_stream), (2.0, 0.0, None));
        assert_eq!(info.matrix, "smpte170m");
        assert!(parse_probe(&json!({"streams": [{"codec_type": "audio"}]})).is_err());
    }

    #[test]
    fn proxy_size_is_even_and_never_upscaled() {
        let size = |width, height| {
            fit(
                &VideoInfo {
                    width,
                    height,
                    ..Default::default()
                },
                720,
            )
        };
        assert_eq!(size(1080, 1920), "720:1280");
        assert_eq!(size(3840, 2160), "1280:720");
        assert_eq!(size(641, 361), "642:362");
    }
}
