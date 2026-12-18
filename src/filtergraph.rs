// SPDX-License-Identifier: MIT OR Apache-2.0
//! Builds the ffmpeg filter graph for one exported video slide.
//!
//! The browser draws everything that doesn't move with the same code as the
//! editor, and sends it as full-slide PNGs. ffmpeg only places the moving
//! pixels between them. For every clip, bottom to top:
//!
//! ```text
//! source -> trim/speed -> 30 fps -> crop -> scale -> flip -> rotate -> LUT
//!        -> placed on a slide-sized canvas
//!        -> + fx PNG    (vignette, grain, border, polaroid card)
//!        -> x mask PNG  (alpha = shape x opacity)
//!        -> over everything below it
//! ```
//!
//! Glass takes everything below it, blurs it, bends it by a map the browser drew
//! and puts it back in the pane's shape.
//!
//! Colour adjustments are a 3D LUT computed by the browser and applied with the
//! same trilinear interpolation the editor's shader uses.
//!
//! This module is pure: it turns a [`Slide`] into arguments and never touches
//! the disk, which is what makes the snapshot tests possible.

use std::{f64::consts::PI, fmt::Write, path::PathBuf};

use serde::Deserialize;

use crate::limits::LIMITS;

#[derive(Debug, Clone, PartialEq)]
pub struct Slide {
    pub width: u32,
    pub height: u32,
    /// Columns on both sides that only glass needs. They are cut off at the end.
    pub margin: u32,
    pub layers: Vec<Layer>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Layer {
    /// A full-slide PNG.
    Static(String),
    Clip(Box<Clip>),
    Glass(Glass),
}

/// A pane that blurs and bends what lies below it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Glass {
    /// PNG the size of the region. Red and green are the distance to look
    /// sideways and down, from 128, and blue is the pane's alpha.
    pub map: String,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    /// Standard deviation in pixels.
    pub blur: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Clip {
    pub source: PathBuf,
    /// Size as displayed, which `place` is measured in.
    pub source_size: (u32, u32),
    /// Stored at another shape than displayed; stretch it first.
    pub anamorphic: bool,
    pub audio_stream: Option<u32>,
    /// Filters that normalise HDR, from [`crate::ffmpeg::Ffmpeg::to_sdr`].
    pub to_sdr: &'static str,
    pub matrix: String,
    pub timing: Timing,
    pub place: Placement,
    /// File names relative to ffmpeg's working directory.
    pub mask: String,
    pub fx: Option<String>,
    pub lut: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Timing {
    pub start: f64,
    pub end: f64,
    pub speed: f64,
    pub repeat: bool,
    pub muted: bool,
    pub volume: f64,
}

/// Where the whole source frame goes, in slide pixels.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Placement {
    /// Centre of the source frame.
    pub cx: f64,
    pub cy: f64,
    /// Slide pixels per source pixel.
    pub scale: f64,
    /// Clockwise, in degrees. Applied after flipping.
    pub angle: f64,
    pub flip_x: bool,
    pub flip_y: bool,
    /// The part of the source the frame shows: x, y, width, height in source
    /// pixels. It covers the frame on every slide, so that a clip spanning
    /// slides is scaled and rounded the same way on each of them.
    pub visible: [f64; 4],
}

/// ffmpeg arguments for one slide.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub inputs: Vec<String>,
    pub graph: String,
    pub maps: Vec<String>,
    pub duration: f64,
}

/// Frames held in memory for looping; above this the clip is decoded again.
const LOOP_MEMORY: f64 = 800e6;

impl Timing {
    /// Seconds one pass takes on the slide.
    pub fn length(&self) -> f64 {
        ((self.end - self.start) / self.speed).max(1.0 / f64::from(LIMITS.video_fps))
    }
}

/// The longest clip decides, within Instagram's limits, in whole frames.
pub fn slide_duration(layers: &[Layer]) -> f64 {
    let fps = f64::from(LIMITS.video_fps);
    let longest = layers
        .iter()
        .filter_map(|l| match l {
            Layer::Clip(c) => Some(c.timing.length()),
            Layer::Static(_) | Layer::Glass(_) => None,
        })
        .fold(0.0, f64::max);
    let seconds = longest.clamp(LIMITS.min_video_seconds, LIMITS.max_video_seconds);
    (seconds * fps).round() / fps
}

pub fn plan(slide: &Slide) -> Plan {
    let fps = LIMITS.video_fps;
    let duration = slide_duration(&slide.layers);
    let (w, h) = (slide.width, slide.height);
    let mut b = Builder::default();

    // A still that lasts for the whole slide, for everything else to land on.
    let _ = write!(
        b.graph,
        "color=c=black:s={w}x{h}:r={fps}:d={duration:.4},format=gbrp[base0]"
    );
    let mut base = String::from("base0");
    for (n, layer) in slide.layers.iter().enumerate() {
        let next = format!("base{}", n + 1);
        let mut at = (0, 0);
        let top = match layer {
            Layer::Static(file) => {
                let i = b.image(file);
                format!("[{i}:v]format=gbrap[top{n}]")
            }
            Layer::Clip(clip) => b.clip(n, clip, slide, duration),
            Layer::Glass(glass) => {
                at = (glass.x, glass.y);
                let top = b.glass(n, glass, &base);
                base = format!("under{n}");
                top
            }
        };
        let _ = write!(
            b.graph,
            ";\n{top};\n[{base}][top{n}]overlay={}:{}:format=gbrp[{next}]",
            at.0, at.1
        );
        base = next;
    }
    let _ = write!(
        b.graph,
        ";\n[{base}]{cut}scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_inp,format=yuv420p,{tag}[vout]",
        cut = match slide.margin {
            0 => String::new(),
            m => format!("crop={}:{h}:{m}:0,", w - 2 * m),
        },
        tag = crate::ffmpeg::TAG_BT709
    );

    let mut maps: Vec<String> = ["-map", "[vout]"].map(String::from).into();
    if !b.audio.is_empty() {
        let inputs: String = b.audio.iter().map(|l| format!("[{l}]")).collect();
        let _ = write!(
            b.graph,
            ";\n{inputs}amix=inputs={}:normalize=0:duration=longest,alimiter=limit=0.97:level=0,\
             atrim=duration={duration:.4}[aout]",
            b.audio.len()
        );
        maps.extend(["-map", "[aout]", "-c:a", "aac", "-ac", "2"].map(String::from));
        maps.extend(["-b:a".into(), format!("{}k", LIMITS.audio_kbps)]);
        maps.extend(["-ar".into(), LIMITS.audio_hz.to_string()]);
    }
    Plan {
        inputs: b.inputs,
        graph: b.graph,
        maps,
        duration,
    }
}

#[derive(Default)]
struct Builder {
    inputs: Vec<String>,
    count: usize,
    graph: String,
    audio: Vec<String>,
}

impl Builder {
    fn input(&mut self, args: impl IntoIterator<Item = String>) -> usize {
        self.inputs.extend(args);
        self.count += 1;
        self.count - 1
    }

    fn image(&mut self, file: &str) -> usize {
        self.input(["-i".into(), file.into()])
    }

    /// Writes the chains for one pane and returns the last one, labelled `[top{n}]`.
    /// The picture below continues as `[under{n}]`.
    fn glass(&mut self, n: usize, glass: &Glass, base: &str) -> String {
        let i = self.image(&glass.map);
        let Glass { x, y, w, h, blur, .. } = glass;
        // Planes are in the order green, blue, red.
        let _ = write!(
            self.graph,
            ";\n[{base}]split[under{n}][below{n}]\
             ;\n[below{n}]crop={w}:{h}:{x}:{y},gblur=sigma={blur:.3}:steps=3[blurred{n}]\
             ;\n[{i}:v]format=gbrp,split=3[across{n}][down{n}][shape{n}]\
             ;\n[across{n}]shuffleplanes=2:2:2[dx{n}]\
             ;\n[down{n}]shuffleplanes=0:0:0[dy{n}]\
             ;\n[shape{n}]extractplanes=b[pane{n}]\
             ;\n[blurred{n}][dx{n}][dy{n}]displace=edge=smear[bent{n}]"
        );
        format!("[bent{n}][pane{n}]alphamerge,format=gbrap[top{n}]")
    }

    /// Writes the chains for one clip and returns the last one, labelled `[top{n}]`.
    fn clip(&mut self, n: usize, clip: &Clip, slide: &Slide, duration: f64) -> String {
        let fps = LIMITS.video_fps;
        let t = &clip.timing;
        let length = t.length();
        let fit = Fit::new(clip);

        let repeats = if t.repeat {
            (duration / length - 1e-3).ceil().max(1.0)
        } else {
            1.0
        };
        let frames = (length * f64::from(fps)).round().max(1.0);
        let in_memory = frames * f64::from(fit.width) * f64::from(fit.height) * 4.0 <= LOOP_MEMORY;
        let copies = if in_memory { 1 } else { repeats as usize };

        let first = self.count;
        for _ in 0..copies {
            let mut args = vec!["-ss".into(), format!("{:.4}", t.start)];
            args.extend(["-t".into(), format!("{:.4}", t.end - t.start)]);
            args.extend(crate::ffmpeg::LOCAL_ONLY.map(String::from));
            args.extend(["-i".into(), clip.source.to_string_lossy().into_owned()]);
            self.input(args);
        }

        // Moving pixels, one chain per decoded copy.
        for c in 0..copies {
            let _ = write!(
                self.graph,
                ";\n[{i}:v:0]setpts=(PTS-STARTPTS)/{speed:.4},fps={fps},{sdr}{square}{fit},\
                 trim=end_frame={frames},setpts=PTS-STARTPTS[v{n}_{c}]",
                i = first + c,
                speed = t.speed,
                sdr = clip.to_sdr,
                square = if clip.anamorphic {
                    format!("scale={}:{},setsar=1,", clip.source_size.0, clip.source_size.1)
                } else {
                    String::new()
                },
                fit = fit.filters(&clip.matrix),
            );
        }
        let parts: String = (0..copies).map(|c| format!("[v{n}_{c}]")).collect();
        let repeat = match (copies, repeats as usize) {
            (1, 1) => "null".to_owned(),
            (1, r) => format!("loop=loop={}:size={frames}:start=0,setpts=N/({fps}*TB)", r - 1),
            (c, _) => format!("concat=n={c}:v=1:a=0"),
        };
        let lut = clip
            .lut
            .as_ref()
            .map(|file| format!(",lut3d=file={file}:interp=trilinear"))
            .unwrap_or_default();
        // A clip that doesn't loop holds its last frame.
        let _ = write!(
            self.graph,
            ";\n{parts}{repeat}{lut},tpad=stop_mode=clone:stop_duration={duration:.4},\
             trim=duration={duration:.4}[clip{n}]"
        );

        let (w, h) = (slide.width, slide.height);
        let _ = write!(
            self.graph,
            ";\ncolor=c=black:s={w}x{h}:r={fps}:d={duration:.4},format=gbrp[bg{n}]\
             ;\n[bg{n}][clip{n}]overlay={}:{}:format=gbrp[placed{n}]",
            fit.x, fit.y
        );
        let mut placed = format!("placed{n}");
        if let Some(fx) = &clip.fx {
            let i = self.image(fx);
            let _ = write!(
                self.graph,
                ";\n[{i}:v]format=gbrap[fx{n}];\n[{placed}][fx{n}]overlay=0:0:format=gbrp[fxed{n}]"
            );
            placed = format!("fxed{n}");
        }
        let mask = self.image(&clip.mask);
        let _ = write!(self.graph, ";\n[{mask}:v]format=rgba,alphaextract[mask{n}]");

        if let (false, Some(stream)) = (t.muted || t.volume <= 0.0, clip.audio_stream) {
            let repeat = match repeats as usize {
                1 => String::new(),
                r => format!(
                    "aloop=loop={}:size={}:start=0,",
                    r - 1,
                    (length * f64::from(LIMITS.audio_hz)).round()
                ),
            };
            let _ = write!(
                self.graph,
                ";\n[{first}:{stream}]asetpts=PTS-STARTPTS,{tempo}aresample={hz},\
                 aformat=sample_fmts=fltp:channel_layouts=stereo,volume={vol:.3},\
                 apad=whole_dur={length:.4},atrim=duration={length:.4},{repeat}\
                 apad=whole_dur={duration:.4}[a{n}]",
                tempo = tempo(t.speed),
                hz = LIMITS.audio_hz,
                vol = t.volume,
            );
            self.audio.push(format!("a{n}"));
        }
        format!("[{placed}][mask{n}]alphamerge,format=gbrap[top{n}]")
    }
}

/// `atempo` accepts 0.5 to 2 without dropping samples, so chain it.
fn tempo(mut speed: f64) -> String {
    let mut out = String::new();
    while speed > 2.0 {
        out.push_str("atempo=2,");
        speed /= 2.0;
    }
    while speed < 0.5 {
        out.push_str("atempo=0.5,");
        speed /= 0.5;
    }
    if (speed - 1.0).abs() > 1e-4 {
        let _ = write!(out, "atempo={speed:.4},");
    }
    out
}

/// Whole-pixel crop, scale and position for one clip.
#[derive(Debug, PartialEq)]
struct Fit {
    /// Crop in source pixels: x, y, width, height.
    crop: Option<[u32; 4]>,
    width: u32,
    height: u32,
    angle: f64,
    flip_x: bool,
    flip_y: bool,
    /// Top left corner on the slide, after rotation.
    x: i64,
    y: i64,
    rotated: (u32, u32),
}

impl Fit {
    fn new(clip: &Clip) -> Self {
        let p = &clip.place;
        let (sw, sh) = clip.source_size;
        let angle = p.angle.rem_euclid(360.0);
        // Decode-side crop: skip what the frame hides, on even pixels because
        // of 4:2:0 chroma, with a margin so edge filtering never shows.
        let axis = |start: f64, len: f64, size: u32| {
            let lo = ((start - 4.0).max(0.0) / 2.0).floor() as u32 * 2;
            let hi = ((start + len + 4.0) / 2.0).ceil().max(1.0) as u32 * 2;
            let hi = hi.min(size);
            let lo = lo.min(hi.saturating_sub(2));
            (lo, hi - lo)
        };
        let (x, w) = axis(p.visible[0], p.visible[2], sw);
        let (y, h) = axis(p.visible[1], p.visible[3], sh);
        let crop = ((w, h) != (sw, sh)).then_some([x, y, w, h]);

        let width = ((f64::from(w) * p.scale).round() as u32).max(2);
        let height = ((f64::from(h) * p.scale).round() as u32).max(2);

        // The crop's centre travels through the same flip, scale and rotation.
        let sign = |flip| if flip { -1.0 } else { 1.0 };
        let dx = (f64::from(x) + f64::from(w) / 2.0 - f64::from(sw) / 2.0) * p.scale * sign(p.flip_x);
        let dy = (f64::from(y) + f64::from(h) / 2.0 - f64::from(sh) / 2.0) * p.scale * sign(p.flip_y);
        let (sin, cos) = (angle * PI / 180.0).sin_cos();
        let cx = p.cx + dx * cos - dy * sin;
        let cy = p.cy + dx * sin + dy * cos;

        let rotated = if angle % 180.0 == 0.0 {
            (width, height)
        } else if angle % 90.0 == 0.0 {
            (height, width)
        } else {
            let (fw, fh) = (f64::from(width), f64::from(height));
            let grow = |v: f64| (v / 2.0).ceil() as u32 * 2;
            (
                grow(fw * cos.abs() + fh * sin.abs()),
                grow(fw * sin.abs() + fh * cos.abs()),
            )
        };
        // floor(x + 0.5) rounds the same on every slide of a spanning clip.
        let corner = |c: f64, size: u32| (c - f64::from(size) / 2.0 + 0.5).floor() as i64;
        Self {
            crop,
            width,
            height,
            angle,
            flip_x: p.flip_x,
            flip_y: p.flip_y,
            x: corner(cx, rotated.0),
            y: corner(cy, rotated.1),
            rotated,
        }
    }

    fn filters(&self, matrix: &str) -> String {
        let mut f = Vec::new();
        if let Some([x, y, w, h]) = self.crop {
            f.push(format!("crop={w}:{h}:{x}:{y}"));
        }
        f.push(format!(
            "scale={}:{}:flags=bicubic+accurate_rnd+full_chroma_int:in_color_matrix={matrix},setsar=1,format=gbrp",
            self.width, self.height
        ));
        if self.flip_x {
            f.push("hflip".into());
        }
        if self.flip_y {
            f.push("vflip".into());
        }
        match self.angle {
            0.0 => {}
            90.0 => f.push("transpose=clock".into()),
            180.0 => f.extend(["hflip".into(), "vflip".into()]),
            270.0 => f.push("transpose=cclock".into()),
            a => f.push(format!(
                "rotate=a={:.6}:ow={}:oh={}:c=black",
                a * PI / 180.0,
                self.rotated.0,
                self.rotated.1
            )),
        }
        f.join(",")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip() -> Clip {
        Clip {
            source: "/media/run.mov".into(),
            source_size: (1080, 1920),
            anamorphic: false,
            audio_stream: Some(1),
            to_sdr: "",
            matrix: "bt709".into(),
            timing: Timing {
                start: 1.0,
                end: 5.0,
                speed: 1.0,
                repeat: true,
                muted: false,
                volume: 1.0,
            },
            place: Placement {
                cx: 540.0,
                cy: 675.0,
                scale: 1.0,
                angle: 0.0,
                flip_x: false,
                flip_y: false,
                visible: [0.0, 285.0, 1080.0, 1350.0],
            },
            mask: "mask1.png".into(),
            fx: None,
            lut: None,
        }
    }

    fn slide(layers: Vec<Layer>) -> Slide {
        Slide {
            width: 1080,
            height: 1350,
            margin: 0,
            layers,
        }
    }

    /// Compares with `tests/snapshots/<name>.txt`; `UPDATE_SNAPSHOTS=1` rewrites it.
    fn snapshot(name: &str, plan: &Plan) {
        let text = format!(
            "duration: {:.4}\n\n{}\n\n{}\n\n{}\n",
            plan.duration,
            plan.inputs.join(" "),
            plan.graph,
            plan.maps.join(" ")
        );
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("tests/snapshots/{name}.txt"));
        if std::env::var_os("UPDATE_SNAPSHOTS").is_some() {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, &text).unwrap();
        }
        let want = std::fs::read_to_string(&path)
            .unwrap_or_default()
            .replace("\r\n", "\n");
        assert!(
            text == want,
            "{name} changed; run with UPDATE_SNAPSHOTS=1 if intended.\n{text}"
        );
    }

    #[test]
    fn snapshot_single_clip() {
        snapshot(
            "single_clip",
            &plan(&slide(vec![
                Layer::Static("s0.png".into()),
                Layer::Clip(Box::new(clip())),
                Layer::Static("s2.png".into()),
            ])),
        );
    }

    #[test]
    fn snapshot_everything() {
        let mut long = clip();
        long.timing = Timing {
            start: 0.0,
            end: 12.0,
            speed: 2.0,
            repeat: false,
            muted: true,
            volume: 1.0,
        };
        let mut fancy = clip();
        fancy.timing = Timing {
            start: 0.5,
            end: 2.5,
            speed: 0.4,
            repeat: true,
            muted: false,
            volume: 0.5,
        };
        fancy.place = Placement {
            cx: 1100.0,
            cy: 300.5,
            scale: 0.5,
            angle: 12.0,
            flip_x: true,
            flip_y: false,
            visible: [0.0, 0.0, 1080.0, 1920.0],
        };
        fancy.fx = Some("fx2.png".into());
        fancy.lut = Some("lut2.cube".into());
        snapshot(
            "everything",
            &plan(&slide(vec![
                Layer::Static("s0.png".into()),
                Layer::Clip(Box::new(long)),
                Layer::Clip(Box::new(fancy)),
            ])),
        );
    }

    #[test]
    fn snapshot_glass() {
        let mut s = slide(vec![
            Layer::Static("s0.png".into()),
            Layer::Clip(Box::new(clip())),
            Layer::Glass(Glass {
                map: "glass2.png".into(),
                x: 40,
                y: 300,
                w: 600,
                h: 200,
                blur: 6.0,
            }),
            Layer::Static("s3.png".into()),
        ]);
        s.width += 160;
        s.margin = 80;
        snapshot("glass", &plan(&s));
    }

    #[test]
    fn duration_follows_the_longest_clip_within_limits() {
        let with = |end: f64| {
            let mut c = clip();
            c.timing.end = 1.0 + end;
            Layer::Clip(Box::new(c))
        };
        assert_eq!(slide_duration(&[with(4.0), with(7.0)]), 7.0);
        assert_eq!(slide_duration(&[with(500.0)]), LIMITS.max_video_seconds);
        assert_eq!(slide_duration(&[with(0.5)]), LIMITS.min_video_seconds);
    }

    #[test]
    fn spanning_clips_line_up_across_slides() {
        for cx in [1080.0, 1080.3, 1079.5, 1333.77] {
            for scale in [0.77, 1.0, 1.913] {
                let mut left = clip();
                left.place.scale = scale;
                left.place.cx = cx;
                let mut right = left.clone();
                right.place.cx -= 1080.0;
                let (a, b) = (Fit::new(&left), Fit::new(&right));
                assert_eq!(a.x - 1080, b.x);
                assert_eq!((a.width, a.crop), (b.width, b.crop));
            }
        }
    }

    #[test]
    fn cropping_does_not_move_the_picture() {
        let mut full = clip();
        full.place.visible = [0.0, 0.0, 1080.0, 1920.0];
        let mut cropped = clip();
        cropped.place.visible = [200.0, 300.0, 400.0, 500.0];
        for (flip_x, flip_y) in [(false, false), (true, false), (true, true)] {
            for c in [&mut full, &mut cropped] {
                (c.place.flip_x, c.place.flip_y) = (flip_x, flip_y);
            }
            let (a, b) = (Fit::new(&full), Fit::new(&cropped));
            let [x, y, w, h] = b.crop.unwrap().map(i64::from);
            let dx = if flip_x { 1080 - x - w } else { x };
            let dy = if flip_y { 1920 - y - h } else { y };
            assert_eq!((a.x + dx, a.y + dy), (b.x, b.y));
        }
    }

    #[test]
    fn extreme_speeds_chain_tempo() {
        assert_eq!(tempo(1.0), "");
        assert_eq!(tempo(4.0), "atempo=2,atempo=2.0000,");
        assert_eq!(tempo(0.25), "atempo=0.5,atempo=0.5000,");
    }
}
