// SPDX-License-Identifier: MIT OR Apache-2.0
//! The HTTP API against real folders, and exports against the real ffmpeg.
//!
//! Tests that need ffmpeg pass without doing anything when it isn't installed,
//! unless `OPENSCROLL_REQUIRE_FFMPEG` is set, as it is in CI.

use std::{fs, path::Path, process::Command, sync::Arc};

use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use image::{Rgb, RgbImage, Rgba, RgbaImage};
use openscroll::{server, App};
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

struct Folder {
    dir: TempDir,
    app: Arc<App>,
    router: Router,
}

struct Reply {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|_| panic!("{}", String::from_utf8_lossy(&self.body)))
    }
}

impl Folder {
    fn new(fill: impl FnOnce(&Path)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        fill(dir.path());
        let app = App::new(dir.path()).unwrap();
        app.library.scan(app.ffmpeg().as_deref());
        Self {
            router: server::router(app.clone()),
            app,
            dir,
        }
    }

    async fn send(&self, request: Request<Body>) -> Reply {
        let response = self.router.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let body = body.collect().await.unwrap().to_bytes().to_vec();
        Reply {
            status: parts.status,
            headers: parts.headers,
            body,
        }
    }

    async fn call(&self, method: Method, uri: &str, body: impl Into<Body>) -> Reply {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "127.0.0.1:7878")
            .header("content-type", "application/json")
            .body(body.into())
            .unwrap();
        self.send(request).await
    }

    async fn get(&self, uri: &str) -> Reply {
        self.call(Method::GET, uri, Body::empty()).await
    }

    async fn paths(&self) -> Vec<String> {
        let reply = self.get("/api/library").await.json();
        let mut paths: Vec<String> = reply["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["path"].as_str().unwrap().to_owned())
            .collect();
        paths.sort();
        paths
    }
}

fn photo(path: &Path, w: u32, h: u32) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    RgbImage::from_fn(w, h, |x, y| Rgb([(x % 256) as u8, (y % 256) as u8, 90]))
        .save(path)
        .unwrap();
}

fn png(w: u32, h: u32, color: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    RgbaImage::from_fn(w, h, |x, y| Rgba(color(x, y)))
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

fn files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

// ----------------------------------------------------------------- scanning

#[tokio::test]
async fn scans_recursively_and_skips_what_it_should() {
    let f = Folder::new(|d| {
        photo(&d.join("a.jpg"), 40, 30);
        photo(&d.join("deep/er/b.PNG"), 40, 30);
        photo(&d.join(".hidden/c.jpg"), 40, 30);
        photo(&d.join("My.photoslibrary/d.jpg"), 40, 30);
        photo(&d.join("OpenScroll Exports/Trip 001/01.jpg"), 40, 30);
        fs::write(d.join("notes.txt"), "no").unwrap();
        fs::write(d.join("broken.jpg"), "not a photo").unwrap();
    });
    assert_eq!(f.paths().await, ["a.jpg", "broken.jpg", "deep/er/b.PNG"]);
    let library = f.get("/api/library").await.json();
    let item = |p: &str| {
        library["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["path"] == p)
            .unwrap()
            .clone()
    };
    assert_eq!(
        (&item("a.jpg")["width"], &item("a.jpg")["height"]),
        (&json!(40), &json!(30))
    );
    assert!(item("a.jpg")["error"].is_null());
    assert!(item("broken.jpg")["error"].is_string());
}

#[tokio::test]
async fn cache_is_reused_and_follows_changes() {
    let f = Folder::new(|d| photo(&d.join("a.jpg"), 2400, 1800));
    let thumb = f.get("/api/media/thumb?path=a.jpg").await;
    assert_eq!(thumb.status, StatusCode::OK);
    assert_eq!(thumb.headers["content-type"], "image/jpeg");
    let small = image::load_from_memory(&thumb.body).unwrap();
    assert!(small.width().min(small.height()) < 500);

    let cache = f.dir.path().join(".openscroll-cache");
    let before = files(&cache);
    let again = App::new(f.dir.path()).unwrap();
    again.library.scan(None);
    assert_eq!(files(&cache), before);
    let item = again.library.get("a.jpg").unwrap();
    assert!(item.ready);

    photo(&f.dir.path().join("a.jpg"), 300, 200);
    again.library.scan(None);
    let changed = again.library.get("a.jpg").unwrap();
    assert_ne!(changed.key, item.key);
    assert_eq!(changed.width, 300);

    fs::remove_file(f.dir.path().join("a.jpg")).unwrap();
    again.library.scan(None);
    assert!(again.library.get("a.jpg").is_none());
}

#[tokio::test]
async fn source_files_are_never_changed() {
    let f = Folder::new(|d| photo(&d.join("a.jpg"), 900, 700));
    let path = f.dir.path().join("a.jpg");
    let (bytes, modified) = (
        fs::read(&path).unwrap(),
        fs::metadata(&path).unwrap().modified().unwrap(),
    );
    f.get("/api/media/preview?path=a.jpg").await;
    let reply = f
        .call(Method::POST, "/api/import?name=a.jpg", fs::read(&path).unwrap())
        .await;
    assert_eq!(reply.json()["path"], "Imported/a.jpg");
    let reply = f
        .call(Method::POST, "/api/import?name=a.jpg", fs::read(&path).unwrap())
        .await;
    assert_ne!(
        reply.json()["path"],
        "Imported/a.jpg",
        "an import never replaces a file"
    );
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
}

// ------------------------------------------------------------------ safety

#[tokio::test]
async fn paths_outside_the_folder_are_unreachable() {
    let outside = tempfile::tempdir().unwrap();
    photo(&outside.path().join("secret.jpg"), 40, 30);
    let f = Folder::new(|d| {
        photo(&d.join("a.jpg"), 40, 30);
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), d.join("link")).unwrap();
    });
    assert_eq!(f.paths().await, ["a.jpg"]);
    let name = outside.path().file_name().unwrap().to_str().unwrap();
    for path in [
        format!("../{name}/secret.jpg"),
        format!("%2E%2E/{name}/secret.jpg"),
        outside.path().join("secret.jpg").display().to_string(),
        "link/secret.jpg".into(),
        ".openscroll-cache/index.json".into(),
    ] {
        for variant in ["original", "preview", "thumb"] {
            let reply = f.get(&format!("/api/media/{variant}?path={path}")).await;
            assert_eq!(reply.status, StatusCode::NOT_FOUND, "{path}");
        }
    }
    for name in ["..%2Fevil", "%2Fetc%2Fevil", "a%2F..%2F..%2Fevil"] {
        assert!(!f
            .call(Method::PUT, &format!("/api/projects/{name}"), "{}")
            .await
            .status
            .is_success());
        assert!(!f
            .call(Method::POST, &format!("/api/import?name={name}.jpg"), "x")
            .await
            .status
            .is_success());
        assert!(!f
            .get(&format!("/api/fonts/file/{name}.ttf"))
            .await
            .status
            .is_success());
    }
    assert_eq!(
        files(f.dir.path()).iter().filter(|n| n.contains("evil")).count(),
        0
    );
}

#[tokio::test]
async fn other_websites_are_turned_away() {
    let f = Folder::new(|_| {});
    let request = |headers: &[(&str, &str)], uri: &str| {
        let mut r = Request::builder().uri(uri);
        for (k, v) in headers {
            r = r.header(*k, *v);
        }
        r.body(Body::empty()).unwrap()
    };
    let here = ("host", "127.0.0.1:7878");
    for (headers, expected) in [
        (vec![here], 200),
        (
            vec![
                here,
                ("origin", "http://127.0.0.1:7878"),
                ("sec-fetch-site", "same-origin"),
            ],
            200,
        ),
        (vec![("host", "evil.example")], 403),
        (vec![here, ("origin", "https://evil.example")], 403),
        (vec![here, ("origin", "http://127.0.0.1:9999")], 403),
        (vec![here, ("sec-fetch-site", "cross-site")], 403),
        (vec![here, ("sec-fetch-site", "same-site")], 403),
    ] {
        assert_eq!(
            f.send(request(&headers, "/api/status")).await.status.as_u16(),
            expected,
            "{headers:?}"
        );
    }
    // Following a link to the app is fine; it just can't be framed or scripted.
    let page = f
        .send(request(&[here, ("sec-fetch-site", "cross-site")], "/"))
        .await;
    assert_eq!(page.status, StatusCode::OK);
    assert!(page.headers["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("default-src 'self'"));
    assert_eq!(page.headers["x-frame-options"], "DENY");
}

// --------------------------------------------------------------- documents

#[tokio::test]
async fn projects_round_trip() {
    let f = Folder::new(|_| {});
    let doc = json!({"version": 1, "slides": [], "note": "größe ✓"});
    let name = "/api/projects/Mein%20Projekt";
    assert_eq!(f.get(name).await.status, StatusCode::NOT_FOUND);
    assert!(f
        .call(Method::PUT, name, doc.to_string())
        .await
        .status
        .is_success());
    assert_eq!(f.get(name).await.json(), doc);
    assert_eq!(f.get("/api/projects").await.json()[0]["name"], "Mein Projekt");
    assert!(f.dir.path().join("Mein Projekt.openscroll.json").exists());
    assert!(f
        .call(Method::POST, name, json!({"to": "Trip"}).to_string())
        .await
        .status
        .is_success());
    assert!(f
        .call(Method::DELETE, "/api/projects/Trip", "")
        .await
        .status
        .is_success());
    assert_eq!(f.get("/api/projects").await.json(), json!([]));
    assert!(!f.call(Method::PUT, name, "not json").await.status.is_success());
}

// ------------------------------------------------------------------ export

fn ffmpeg(args: &[&str]) -> Vec<u8> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-y"])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    out.stdout
}

fn have_ffmpeg() -> bool {
    let found = Command::new("ffmpeg").arg("-version").output().is_ok();
    assert!(
        found || std::env::var_os("OPENSCROLL_REQUIRE_FFMPEG").is_none(),
        "ffmpeg is required here"
    );
    found
}

/// One RGB pixel per second of video, averaged over the region.
fn colors(file: &Path, region: &str, seconds: &[f64]) -> Vec<[u8; 3]> {
    seconds
        .iter()
        .map(|t| {
            let vf = format!("crop={region},scale=1:1:flags=area:in_color_matrix=bt709,format=rgb24");
            let file = file.to_str().unwrap();
            let raw = ffmpeg(&[
                "-ss",
                &t.to_string(),
                "-i",
                file,
                "-frames:v",
                "1",
                "-vf",
                &vf,
                "-f",
                "rawvideo",
                "-",
            ]);
            raw[..3].try_into().unwrap()
        })
        .collect()
}

#[track_caller]
fn assert_color(got: [u8; 3], want: [u8; 3]) {
    let close = got.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= 12);
    assert!(close, "got {got:?}, expected about {want:?}");
}

fn video_layer(path: &str, timing: Value, scale: f64) -> Value {
    json!({
        "type": "video", "path": path, "mask": "mask.png", "fx": null, "lut": null, "timing": timing,
        "place": {"cx": 100, "cy": 125, "scale": scale, "angle": 0, "flip_x": false, "flip_y": false,
                  "visible": [0, 0, 200, 250]},
    })
}

async fn export(f: &Folder, layers: Value) -> std::path::PathBuf {
    let id = f
        .call(Method::POST, "/api/export", r#"{"project":"Trip","slides":1}"#)
        .await
        .json()["id"]
        .clone();
    // The left half of the slide shows the clip, the right half the blue base.
    let base = png(200, 250, |_, _| [0, 0, 255, 255]);
    let mask = png(200, 250, |x, _| [255, 255, 255, if x < 100 { 255 } else { 0 }]);
    f.call(Method::POST, &format!("/api/export/{id}/layer/1/base.png"), base)
        .await;
    f.call(Method::POST, &format!("/api/export/{id}/layer/1/mask.png"), mask)
        .await;
    let slide = json!({"width": 200, "height": 250, "layers": layers});
    let reply = f
        .call(
            Method::POST,
            &format!("/api/export/{id}/video/1"),
            slide.to_string(),
        )
        .await;
    assert!(
        reply.status.is_success(),
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    let done = f
        .call(Method::POST, &format!("/api/export/{id}/finish?reveal=false"), "")
        .await
        .json();
    assert_eq!(done["files"], json!(["01.mp4"]));
    Path::new(done["folder"].as_str().unwrap()).join("01.mp4")
}

/// Two seconds of red, then two of green, with a tone.
fn red_green(path: &Path) {
    ffmpeg(&[
        "-f",
        "lavfi",
        "-i",
        "color=red:s=200x250:r=30:d=2,format=yuv420p",
        "-f",
        "lavfi",
        "-i",
        "color=lime:s=200x250:r=30:d=2,format=yuv420p",
        "-f",
        "lavfi",
        "-i",
        "sine=440:d=4",
        "-filter_complex",
        "[0][1]concat,scale=out_color_matrix=bt709:out_range=tv[v]",
        "-map",
        "[v]",
        "-map",
        "2",
        "-c:a",
        "aac",
        "-g",
        "10",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        path.to_str().unwrap(),
    ]);
}

#[tokio::test(flavor = "multi_thread")]
async fn exports_trims_loops_masks_and_mixes() {
    if !have_ffmpeg() {
        return;
    }
    let f = Folder::new(|d| red_green(&d.join("clip.mp4")));
    let item = f.app.library.get("clip.mp4").unwrap();
    assert_eq!((item.width, item.height, item.proxy), (200, 250, true));
    // Seconds 1 to 3: a second of red, a second of green.
    let timing = |speed: f64, repeat: bool, muted: bool| json!({"start": 1.0, "end": 3.0, "speed": speed, "repeat": repeat, "muted": muted, "volume": 1.0});
    let (left, right) = ("80:200:10:10", "80:200:110:10");
    let base = json!({"type": "static", "file": "base.png"});

    let out = export(
        &f,
        json!([base, video_layer("clip.mp4", timing(1.0, true, false), 1.0)]),
    )
    .await;
    // Instagram wants at least three seconds, so it starts over.
    let seen = colors(&out, left, &[0.5, 1.5, 2.5]);
    for (got, want) in seen.into_iter().zip([[255, 0, 0], [0, 255, 0], [255, 0, 0]]) {
        assert_color(got, want);
    }
    assert_color(colors(&out, right, &[0.5])[0], [0, 0, 255]);
    let info = f.app.ffmpeg().unwrap().probe(&out).unwrap();
    assert_eq!((info.width, info.height, info.fps), (200, 250, 30.0));
    assert!((info.duration - 3.0).abs() < 0.1, "{}", info.duration);
    assert!(info.audio_stream.is_some());

    // At double speed the clip lasts one second and repeats to fill a slide
    // that another clip keeps going for two.
    let out = export(
        &f,
        json!([
            base,
            video_layer("clip.mp4", timing(1.0, true, true), 1.0),
            video_layer("clip.mp4", timing(2.0, true, true), 1.0)
        ]),
    )
    .await;
    let seen = colors(&out, left, &[0.25, 0.75, 1.25, 1.75]);
    for (got, want) in seen
        .into_iter()
        .zip([[255, 0, 0], [0, 255, 0], [255, 0, 0], [0, 255, 0]])
    {
        assert_color(got, want);
    }
    assert!(
        f.app
            .ffmpeg()
            .unwrap()
            .probe(&out)
            .unwrap()
            .audio_stream
            .is_none(),
        "muted"
    );

    // Without looping it holds the last frame.
    let out = export(
        &f,
        json!([
            base,
            video_layer("clip.mp4", timing(1.0, true, true), 1.0),
            video_layer("clip.mp4", timing(2.0, false, true), 1.0)
        ]),
    )
    .await;
    assert_color(colors(&out, left, &[1.3])[0], [0, 255, 0]);
    assert_eq!(
        files(&f.dir.path().join("OpenScroll Exports")),
        ["Trip 001", "Trip 002", "Trip 003"]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn non_square_pixels_are_stretched() {
    if !have_ffmpeg() {
        return;
    }
    // Stored 100 wide, shown 200 wide: red on the left half, green on the right.
    let f = Folder::new(|d| {
        ffmpeg(&[
            "-f",
            "lavfi",
            "-i",
            "color=red:s=50x250:r=30:d=1",
            "-f",
            "lavfi",
            "-i",
            "color=lime:s=50x250:r=30:d=1",
            "-filter_complex",
            "[0][1]hstack,setsar=2,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
            "-colorspace",
            "bt709",
            d.join("wide.mp4").to_str().unwrap(),
        ]);
    });
    assert_eq!(f.app.library.get("wide.mp4").unwrap().width, 200);
    let timing = json!({"start": 0, "end": 1, "speed": 1, "repeat": true, "muted": true, "volume": 1});
    // At half size the picture spans x 50 to 150, so the mask leaves the red half.
    let out = export(
        &f,
        json!([{"type": "static", "file": "base.png"}, video_layer("wide.mp4", timing, 0.5)]),
    )
    .await;
    assert_color(colors(&out, "40:100:55:75", &[0.5])[0], [255, 0, 0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_an_encode_leaves_nothing_behind() {
    if !have_ffmpeg() {
        return;
    }
    let f = Folder::new(|d| red_green(&d.join("clip.mp4")));
    let id = f.app.exports.start(f.dir.path(), "Trip", 1).unwrap();
    let job = f.app.exports.get(id).unwrap();
    job.write_layer(1, "mask.png", &png(200, 250, |_, _| [255; 4]))
        .unwrap();
    // Half an hour of slow motion can't finish before it's cancelled.
    let timing = json!({"start": 0, "end": 4, "speed": 0.07, "repeat": true, "muted": true, "volume": 1});
    let spec = json!({"width": 2000, "height": 2500, "layers": [video_layer("clip.mp4", timing, 10.0)]});
    let encoding = {
        let (app, job) = (f.app.clone(), job.clone());
        tokio::spawn(async move { job.encode(&app, 1, serde_json::from_value(spec).unwrap()).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(f
        .call(Method::DELETE, &format!("/api/export/{id}"), "")
        .await
        .status
        .is_success());
    assert!(encoding.await.unwrap().is_err());
    assert!(files(&f.dir.path().join("OpenScroll Exports")).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn wide_gamut_and_hdr_are_converted_and_tagged() {
    if !have_ffmpeg() {
        return;
    }
    let make = |path: &Path, primaries: &str, transfer: &str| {
        let params =
            format!("setparams=color_primaries={primaries}:color_trc={transfer}:colorspace=bt709:range=tv");
        // A muted orange: inside both gamuts, so a right conversion is exact.
        let vf = format!("scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,{params}");
        ffmpeg(&[
            "-f",
            "lavfi",
            "-i",
            "color=0xC08060:s=200x250:r=30:d=1",
            "-vf",
            &vf,
            "-c:v",
            "libx264",
            path.to_str().unwrap(),
        ]);
    };
    let f = Folder::new(|d| {
        make(&d.join("p3.mp4"), "smpte432", "bt709");
        make(&d.join("hlg.mp4"), "bt2020", "arib-std-b67");
    });
    let probe = |path: &Path| f.app.ffmpeg().unwrap().probe(path).unwrap();
    assert!(probe(&f.dir.path().join("p3.mp4")).wide_gamut);
    assert!(probe(&f.dir.path().join("hlg.mp4")).hdr);

    let timing = json!({"start": 0, "end": 1, "speed": 1, "repeat": true, "muted": true, "volume": 1});
    let out = export(
        &f,
        json!([{"type": "static", "file": "base.png"}, video_layer("p3.mp4", timing, 1.0)]),
    )
    .await;
    let done = probe(&out);
    assert!(!done.wide_gamut && !done.hdr && done.matrix == "bt709");
    let shown = colors(&out, "80:200:10:10", &[0.5])[0];
    if shown == colors(&f.dir.path().join("p3.mp4"), "80:200:10:10", &[0.5])[0] {
        eprintln!("this ffmpeg can't convert colours");
        return;
    }
    // Display P3 (192, 128, 96) in BT.709 is redder, with less green and blue.
    assert_color(shown, [203, 126, 91]);
}
