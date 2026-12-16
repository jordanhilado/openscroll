// SPDX-License-Identifier: MIT OR Apache-2.0
//! The few things that differ between operating systems.

use std::{ffi::OsStr, path::Path, process::Command, process::Stdio};

/// Opens a URL or folder with the system's default app. Failure is not fatal:
/// the URL and paths are always shown to the user as well.
pub fn open(target: impl AsRef<OsStr>) {
    let program = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "windows") {
        "explorer"
    } else {
        "xdg-open"
    };
    let child = Command::new(program)
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    match child {
        // Reap it in the background so no zombie is left behind.
        Ok(mut child) => drop(std::thread::spawn(move || child.wait())),
        Err(e) => eprintln!("couldn't run {program}: {e}"),
    }
}

/// The command that installs ffmpeg, shown when it's missing.
pub fn ffmpeg_install_hint() -> &'static str {
    if cfg!(target_os = "macos") {
        "brew install ffmpeg"
    } else if cfg!(target_os = "windows") {
        "winget install ffmpeg"
    } else {
        "sudo apt install ffmpeg"
    }
}

/// Converts a HEIC photo to JPEG with whatever the system offers: `sips` on
/// macOS, `heif-convert` (libheif) elsewhere, then ffmpeg 7+.
pub fn heic_to_jpeg(src: &Path, dst: &Path, ffmpeg: Option<&Path>) -> anyhow::Result<()> {
    let mut attempts: Vec<Command> = Vec::new();
    if cfg!(target_os = "macos") {
        let mut c = Command::new("sips");
        c.args(["-s", "format", "jpeg", "-s", "formatOptions", "95"]);
        c.arg(src).arg("--out").arg(dst);
        attempts.push(c);
    }
    let mut c = Command::new("heif-convert");
    c.args(["-q", "95"]).arg(src).arg(dst);
    attempts.push(c);
    if let Some(ffmpeg) = ffmpeg {
        let mut c = Command::new(ffmpeg);
        c.args(["-v", "error", "-y", "-i"]).arg(src);
        c.args(["-frames:v", "1", "-q:v", "2"]).arg(dst);
        attempts.push(c);
    }
    for mut command in attempts {
        let status = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if status.is_ok_and(|s| s.success()) && dst.metadata().is_ok_and(|m| m.len() > 0) {
            return Ok(());
        }
    }
    anyhow::bail!("no HEIC converter found (install libheif, or convert the photo to JPEG)")
}
