// SPDX-License-Identifier: MIT OR Apache-2.0
//! Reading photo headers and making orientation-corrected, downscaled copies.

use std::{fs::File, io::BufWriter, path::Path};

use anyhow::{Context, Result};
use image::{
    codecs::{jpeg::JpegEncoder, png::CompressionType, png::FilterType as PngFilter, png::PngEncoder},
    imageops::FilterType,
    metadata::Orientation,
    DynamicImage, GenericImageView, ImageDecoder, ImageEncoder, ImageReader,
};

use crate::paths::temp_sibling;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Header {
    /// Size as displayed, with EXIF orientation applied.
    pub width: u32,
    pub height: u32,
    /// Whether the format carries an alpha channel (it may still be opaque).
    pub alpha: bool,
}

/// What can only be learned from the pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pixels {
    /// True if a meaningful part of the image is see-through.
    pub transparent: bool,
    /// Bounds of the visible pixels as fractions: x, y, width, height.
    pub trim: [f64; 4],
}

fn decoder(path: &Path) -> Result<impl ImageDecoder> {
    ImageReader::open(path)?
        .with_guessed_format()?
        .into_decoder()
        .context("unsupported or damaged image")
}

/// Reads size, orientation and alpha without decoding the pixels.
pub fn header(path: &Path) -> Result<Header> {
    let mut decoder = decoder(path)?;
    let (mut width, mut height) = decoder.dimensions();
    let sideways = matches!(
        decoder.orientation().unwrap_or(Orientation::NoTransforms),
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    );
    if sideways {
        std::mem::swap(&mut width, &mut height);
    }
    let alpha = decoder.color_type().has_alpha();
    Ok(Header { width, height, alpha })
}

/// One decode, several outputs. The colour profile is carried over so that the
/// browser shows cached copies and originals (often Display P3) identically.
pub fn make_copies(src: &Path, copies: &[(u32, &Path)]) -> Result<Pixels> {
    let mut decoder = decoder(src)?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let icc = decoder.icc_profile().ok().flatten();
    let mut img = DynamicImage::from_decoder(decoder).context("can't decode image")?;
    img.apply_orientation(orientation);

    let img = if img.color().has_alpha() {
        DynamicImage::ImageRgba8(img.into_rgba8())
    } else {
        DynamicImage::ImageRgb8(img.into_rgb8())
    };
    let pixels = measure(&img);

    // Largest first, so that each smaller copy can start from the previous one.
    let mut copies = copies.to_vec();
    copies.sort_by_key(|(size, _)| std::cmp::Reverse(*size));
    let mut current = img;
    for (size, dst) in copies {
        current = shrink(current, size);
        save(&current, icc.as_deref(), pixels.transparent, dst)?;
    }
    Ok(pixels)
}

fn shrink(img: DynamicImage, max: u32) -> DynamicImage {
    let (w, h) = img.dimensions();
    if w.max(h) <= max {
        return img;
    }
    // A fast box filter does the bulk, then a sharper filter the last step.
    let img = if w.max(h) > max * 3 {
        img.thumbnail(max * 2, max * 2)
    } else {
        img
    };
    img.resize(max, max, FilterType::CatmullRom)
}

fn save(img: &DynamicImage, icc: Option<&[u8]>, transparent: bool, dst: &Path) -> Result<()> {
    let tmp = temp_sibling(dst);
    let write = || -> Result<()> {
        let out = BufWriter::new(File::create(&tmp)?);
        if transparent {
            let mut enc = PngEncoder::new_with_quality(out, CompressionType::Fast, PngFilter::Adaptive);
            if let Some(icc) = icc {
                let _ = enc.set_icc_profile(icc.to_vec());
            }
            img.write_with_encoder(enc)?;
        } else {
            let mut enc = JpegEncoder::new_with_quality(out, 88);
            if let Some(icc) = icc {
                let _ = enc.set_icc_profile(icc.to_vec());
            }
            DynamicImage::ImageRgb8(img.to_rgb8()).write_with_encoder(enc)?;
        }
        std::fs::rename(&tmp, dst)?;
        Ok(())
    };
    write().inspect_err(|_| drop(std::fs::remove_file(&tmp)))
}

/// Finds the visible bounds, ignoring almost invisible pixels.
fn measure(img: &DynamicImage) -> Pixels {
    const FULL: Pixels = Pixels {
        transparent: false,
        trim: [0.0, 0.0, 1.0, 1.0],
    };
    let DynamicImage::ImageRgba8(img) = img else {
        return FULL;
    };
    let (w, h) = img.dimensions();
    let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0, 0);
    let mut see_through = 0u64;
    for (x, y, p) in img.enumerate_pixels() {
        if p[3] < 250 {
            see_through += 1;
        }
        if p[3] > 8 {
            (x0, y0) = (x0.min(x), y0.min(y));
            (x1, y1) = (x1.max(x + 1), y1.max(y + 1));
        }
    }
    if see_through * 200 < u64::from(w) * u64::from(h) || x1 <= x0 {
        return FULL; // under 0.5% see-through, or nothing visible at all
    }
    let (w, h) = (f64::from(w), f64::from(h));
    Pixels {
        transparent: true,
        trim: [
            f64::from(x0) / w,
            f64::from(y0) / h,
            f64::from(x1 - x0) / w,
            f64::from(y1 - y0) / h,
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage, Rgba, RgbaImage};

    /// A JPEG whose EXIF says "rotate 90° clockwise to display".
    fn sideways_jpeg(path: &Path) {
        let img = RgbImage::from_fn(60, 40, |x, _| {
            if x < 30 {
                Rgb([250, 0, 0])
            } else {
                Rgb([0, 0, 250])
            }
        });
        let mut enc = JpegEncoder::new_with_quality(File::create(path).unwrap(), 95);
        // Little-endian TIFF with a single IFD entry: Orientation (0x0112) = 6.
        enc.set_exif_metadata(vec![
            b'I', b'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
        ])
        .unwrap();
        enc.encode_image(&img).unwrap();
    }

    #[test]
    fn orientation_is_applied_to_header_and_copies() {
        let dir = tempfile::tempdir().unwrap();
        let (src, dst) = (dir.path().join("a.jpg"), dir.path().join("b.jpg"));
        sideways_jpeg(&src);
        assert_eq!(
            header(&src).unwrap(),
            Header {
                width: 40,
                height: 60,
                alpha: false
            }
        );

        make_copies(&src, &[(30, &dst)]).unwrap();
        let out = image::open(&dst).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (20, 30));
        let top = out.get_pixel(10, 4);
        assert!(top[0] > 200 && top[2] < 60, "left half ends up on top: {top:?}");
    }

    #[test]
    fn transparent_pngs_are_trimmed_and_stay_png() {
        let dir = tempfile::tempdir().unwrap();
        let (src, dst) = (dir.path().join("a.png"), dir.path().join("b"));
        let img = RgbaImage::from_fn(100, 200, |x, y| {
            let inside = (20..60).contains(&x) && (50..150).contains(&y);
            Rgba([255, 0, 0, if inside { 255 } else { 0 }])
        });
        img.save(&src).unwrap();
        let px = make_copies(&src, &[(50, &dst)]).unwrap();
        assert_eq!(
            px,
            Pixels {
                transparent: true,
                trim: [0.2, 0.25, 0.4, 0.5]
            }
        );
        let out = ImageReader::open(&dst).unwrap().with_guessed_format().unwrap();
        assert_eq!(out.format(), Some(image::ImageFormat::Png));
    }

    #[test]
    fn opaque_png_with_alpha_channel_is_a_photo() {
        let dir = tempfile::tempdir().unwrap();
        let (src, dst) = (dir.path().join("a.png"), dir.path().join("b"));
        RgbaImage::from_pixel(20, 20, Rgba([1, 2, 3, 255]))
            .save(&src)
            .unwrap();
        assert!(header(&src).unwrap().alpha);
        assert!(!make_copies(&src, &[(10, &dst)]).unwrap().transparent);
    }

    #[test]
    fn damaged_files_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("a.jpg");
        std::fs::write(&src, b"not a jpeg").unwrap();
        assert!(header(&src).is_err());
    }
}
