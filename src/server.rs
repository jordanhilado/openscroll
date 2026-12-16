// SPDX-License-Identifier: MIT OR Apache-2.0
//! HTTP routes. Handlers stay thin: the work happens in the other modules.

use std::{path::Path, sync::Arc};

use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path as UrlPath, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::TryStreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use crate::{
    assets,
    documents::Store,
    export::VideoSlide,
    fonts,
    library::{kind_of, Kind, Variant},
    limits,
    paths::{self, safe_name, temp_sibling, unused, FONTS_DIR, IMPORT_DIR},
    platform, App,
};

type Shared = State<Arc<App>>;

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/api/status", get(status))
        .route("/api/library", get(library))
        .route("/api/library/rescan", post(rescan))
        .route("/api/media/{variant}", get(media))
        .route("/api/import", post(import))
        .route("/api/fonts", get(user_fonts).post(add_font))
        .route("/api/fonts/system", get(system_fonts))
        .route("/api/fonts/file/{name}", get(font_file))
        .route(
            "/api/projects",
            get(|State(a): Shared| async move { list(&a.projects) }),
        )
        .route(
            "/api/projects/{name}",
            get(|State(a): Shared, UrlPath(n): UrlPath<String>| async move { load(&a.projects, &n) })
                .put(
                    |State(a): Shared, UrlPath(n): UrlPath<String>, Json(v): Json<Value>| async move {
                        save(&a.projects, &n, v)
                    },
                )
                .post(
                    |State(a): Shared, UrlPath(n): UrlPath<String>, Json(r): Json<Rename>| async move {
                        done(a.projects.rename(&n, &r.to))
                    },
                )
                .delete(|State(a): Shared, UrlPath(n): UrlPath<String>| async move {
                    done(a.projects.delete(&n))
                }),
        )
        .route(
            "/api/templates",
            get(|State(a): Shared| async move { list(&a.templates) }),
        )
        .route(
            "/api/templates/{name}",
            get(|State(a): Shared, UrlPath(n): UrlPath<String>| async move { load(&a.templates, &n) })
                .put(
                    |State(a): Shared, UrlPath(n): UrlPath<String>, Json(v): Json<Value>| async move {
                        save(&a.templates, &n, v)
                    },
                )
                .delete(|State(a): Shared, UrlPath(n): UrlPath<String>| async move {
                    done(a.templates.delete(&n))
                }),
        )
        .route("/api/export", post(export_start))
        .route("/api/export/{id}", get(export_progress).delete(export_cancel))
        .route("/api/export/{id}/photo/{slide}", post(export_photo))
        .route("/api/export/{id}/layer/{slide}/{file}", post(export_layer))
        .route("/api/export/{id}/video/{slide}", post(export_video))
        .route("/api/export/{id}/finish", post(export_finish))
        .fallback(asset)
        // Uploads are the user's own files on their own machine; imports stream.
        .layer(DefaultBodyLimit::max(256 * 1024 * 1024))
        .layer(middleware::from_fn(guard))
        .with_state(app)
}

// ---------------------------------------------------------------- security

/// Only pages served by OpenScroll itself may talk to it. Checking `Host`
/// defeats DNS rebinding; checking `Origin` and `Sec-Fetch-Site` stops other
/// websites from using the API behind the user's back.
async fn guard(request: Request, next: Next) -> Response {
    let headers = request.headers();
    let text = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok());
    let local = |host: &str| {
        let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
        matches!(name, "127.0.0.1" | "localhost")
    };
    let host = text(header::HOST).unwrap_or("");
    let same_origin = text(header::ORIGIN).is_none_or(|o| o.strip_prefix("http://") == Some(host));
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    let navigation = request.method() == Method::GET && request.uri().path() == "/";
    let trusted_site = navigation || matches!(site, None | Some("same-origin" | "none"));
    if !local(host) || !same_origin || !trusted_site {
        return (StatusCode::FORBIDDEN, "forbidden").into_response();
    }

    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    let mut set = |name: &'static str, value: &'static str| {
        headers.insert(name, HeaderValue::from_static(value));
    };
    set("x-content-type-options", "nosniff");
    set("x-frame-options", "DENY");
    set("referrer-policy", "no-referrer");
    set("cross-origin-resource-policy", "same-origin");
    set(
        "content-security-policy",
        "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; \
         style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    response
}

// ---------------------------------------------------------------- errors

struct ApiError(StatusCode, anyhow::Error);
type ApiResult<T = Response> = Result<T, ApiError>;

impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(e: E) -> Self {
        Self(StatusCode::BAD_REQUEST, e.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": format!("{:#}", self.1) }))).into_response()
    }
}

fn not_found() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, anyhow::anyhow!("not found"))
}

fn done(result: anyhow::Result<()>) -> ApiResult {
    result?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Runs blocking work off the async threads.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> ApiResult<T> {
    Ok(tokio::task::spawn_blocking(f).await??)
}

// ---------------------------------------------------------------- app

async fn asset(request: Request) -> Response {
    let path = request.uri().path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    match assets::get(path) {
        Some(a) => {
            let cache = if path.starts_with("fonts/") {
                "max-age=86400"
            } else {
                "no-cache"
            };
            (
                [(header::CONTENT_TYPE, a.mime), (header::CACHE_CONTROL, cache)],
                a.bytes,
            )
                .into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn status(State(app): Shared) -> Json<Value> {
    app.recheck_ffmpeg();
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "folder": app.root().file_name().map(|n| n.to_string_lossy()),
        "ffmpeg": app.ffmpeg().map(|f| f.version.clone()),
        "ffmpegHint": platform::ffmpeg_install_hint(),
        "limits": *limits::LIMITS,
    }))
}

// ---------------------------------------------------------------- documents

#[derive(Deserialize)]
struct Rename {
    to: String,
}

fn list(store: &Store) -> ApiResult {
    Ok(Json(store.list()?).into_response())
}

fn load(store: &Store, name: &str) -> ApiResult {
    Ok(Json(store.load(name).map_err(|e| ApiError(StatusCode::NOT_FOUND, e))?).into_response())
}

fn save(store: &Store, name: &str, value: Value) -> ApiResult {
    done(store.save(name, &value))
}

// ---------------------------------------------------------------- media

#[derive(Deserialize)]
struct Since {
    #[serde(default)]
    since: u64,
}

async fn library(State(app): Shared, Query(q): Query<Since>) -> Response {
    Json(app.library.snapshot(q.since)).into_response()
}

async fn rescan(State(app): Shared) -> StatusCode {
    app.recheck_ffmpeg();
    app.library.clone().rescan(app.clone());
    StatusCode::ACCEPTED
}

#[derive(Deserialize)]
struct MediaQuery {
    path: String,
}

async fn media(
    State(app): Shared,
    UrlPath(variant): UrlPath<String>,
    Query(q): Query<MediaQuery>,
    headers: HeaderMap,
) -> ApiResult {
    // Only files the scan found can be named, which rules out path traversal.
    let item = app.library.get(&q.path).ok_or_else(not_found)?;
    let variant = match &*variant {
        "original" => None,
        name => Some(Variant::parse(name).ok_or_else(not_found)?),
    };
    // Making a proxy takes a while, and waiting requests would use up the
    // browser's connections. The client asks once the library says it's ready.
    if matches!(variant, Some(Variant::Proxy | Variant::Strip)) && !item.proxy {
        return Err(not_found());
    }
    let file = blocking(move || {
        let ffmpeg = app.ffmpeg();
        match variant {
            None => app.library.original(&item, ffmpeg.as_deref()),
            Some(v) => app.library.make(&item, v, ffmpeg.as_deref()),
        }
    })
    .await?;
    serve_file(&file, &headers).await
}

/// `bytes=a-b`, `bytes=a-` or `bytes=-n`, as an inclusive range.
fn parse_range(value: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = value.strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None; // several ranges: allowed to answer with the whole file
    }
    let (a, b) = spec.split_once('-')?;
    let (start, end) = match (a.parse::<u64>(), b.parse::<u64>()) {
        (Ok(a), Ok(b)) if a <= b => (a, b.min(size.saturating_sub(1))),
        (Ok(a), Err(_)) if b.is_empty() => (a, size.saturating_sub(1)),
        (Err(_), Ok(n)) if a.is_empty() && n > 0 => (size.saturating_sub(n), size.saturating_sub(1)),
        _ => return None,
    };
    Some(if start < size { Ok((start, end)) } else { Err(()) })
}

fn sniff(head: &[u8], path: &Path) -> &'static str {
    match image::guess_format(head) {
        Ok(f) => f.to_mime_type(),
        Err(_) if kind_of(path) == Some(Kind::Video) => "video/mp4",
        Err(_) => "application/octet-stream",
    }
}

async fn serve_file(path: &Path, request: &HeaderMap) -> ApiResult {
    let mut file = tokio::fs::File::open(path).await.map_err(|_| not_found())?;
    let size = file.metadata().await?.len();
    let mut head = vec![0; 32.min(size as usize)];
    file.read_exact(&mut head).await?;

    let range = request
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| parse_range(v, size));
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, sniff(&head, path))
        .header(header::ACCEPT_RANGES, "bytes")
        // URLs carry the cache key, so a changed file gets a new URL.
        .header(header::CACHE_CONTROL, "private, max-age=31536000, immutable");
    let (start, length) = match range {
        Some(Err(())) => {
            return Ok(Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())?);
        }
        Some(Ok((a, b))) => {
            response = response
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {a}-{b}/{size}"));
            (a, b - a + 1)
        }
        None => (0, size),
    };
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let body = Body::from_stream(ReaderStream::with_capacity(file.take(length), 64 * 1024));
    Ok(response.header(header::CONTENT_LENGTH, length).body(body)?)
}

#[derive(Deserialize)]
struct Upload {
    name: String,
}

/// Copies a dropped file to `Imported/`. The original is never touched.
async fn import(State(app): Shared, Query(q): Query<Upload>, request: Request) -> ApiResult {
    let name = safe_name(&q.name).ok_or_else(|| anyhow::anyhow!("bad file name"))?;
    if kind_of(Path::new(name)).is_none() {
        return Err(anyhow::anyhow!("{name} is not a supported photo or video").into());
    }
    let dir = app.root().join(IMPORT_DIR);
    tokio::fs::create_dir_all(&dir).await?;
    let tmp = temp_sibling(&dir.join(name));
    let written = async {
        let mut file = tokio::fs::File::create(&tmp).await?;
        let mut body = request.into_body().into_data_stream();
        while let Some(chunk) = body.try_next().await? {
            file.write_all(&chunk).await?;
        }
        file.sync_all().await?;
        anyhow::Ok(())
    };
    let result = match written.await {
        Ok(()) => {
            let dst = unused(&dir, name);
            tokio::fs::rename(&tmp, &dst)
                .await
                .map(|_| dst)
                .map_err(Into::into)
        }
        Err(e) => Err(e),
    };
    if result.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    let path = paths::relative(app.root(), &result?);
    app.library.clone().rescan(app.clone());
    Ok(Json(json!({ "path": path })).into_response())
}

// ---------------------------------------------------------------- fonts

async fn user_fonts(State(app): Shared) -> ApiResult {
    let fonts = blocking(move || Ok(fonts::user(app.root()))).await?;
    Ok(Json(fonts).into_response())
}

async fn system_fonts() -> ApiResult {
    Ok(Json(blocking(|| Ok(fonts::system())).await?).into_response())
}

async fn add_font(State(app): Shared, Query(q): Query<Upload>, body: Bytes) -> ApiResult {
    let name = safe_name(&q.name).filter(|n| fonts::is_font(Path::new(n)));
    let name = name.ok_or_else(|| anyhow::anyhow!("only .ttf and .otf fonts are supported"))?;
    let font = fonts::describe(&body, name.to_owned())
        .ok_or_else(|| anyhow::anyhow!("{name} is not a usable font"))?;
    let dir = app.root().join(FONTS_DIR);
    std::fs::create_dir_all(&dir)?;
    paths::write_atomic(&dir.join(name), &body)?;
    Ok(Json(font).into_response())
}

async fn font_file(State(app): Shared, UrlPath(name): UrlPath<String>) -> ApiResult {
    let name = safe_name(&name)
        .filter(|n| fonts::is_font(Path::new(n)))
        .ok_or_else(not_found)?;
    let path = paths::resolve(app.root(), &format!("{FONTS_DIR}/{name}")).ok_or_else(not_found)?;
    let bytes = tokio::fs::read(path).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "font/ttf"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        bytes,
    )
        .into_response())
}

// ---------------------------------------------------------------- export

#[derive(Deserialize)]
struct ExportStart {
    project: String,
    slides: usize,
}

async fn export_start(State(app): Shared, Json(q): Json<ExportStart>) -> ApiResult {
    let id = app.exports.start(app.root(), &q.project, q.slides)?;
    Ok(Json(json!({ "id": id })).into_response())
}

async fn export_progress(State(app): Shared, UrlPath(id): UrlPath<u64>) -> ApiResult {
    Ok(Json(app.exports.get(id)?.progress()).into_response())
}

async fn export_cancel(State(app): Shared, UrlPath(id): UrlPath<u64>) -> ApiResult {
    blocking(move || app.exports.cancel(id)).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn export_photo(
    State(app): Shared,
    UrlPath((id, slide)): UrlPath<(u64, usize)>,
    body: Bytes,
) -> ApiResult {
    done(app.exports.get(id)?.write_photo(slide, &body))
}

async fn export_layer(
    State(app): Shared,
    UrlPath((id, slide, file)): UrlPath<(u64, usize, String)>,
    body: Bytes,
) -> ApiResult {
    done(app.exports.get(id)?.write_layer(slide, &file, &body))
}

/// Answers when the slide is encoded. Progress is polled separately.
async fn export_video(
    State(app): Shared,
    UrlPath((id, slide)): UrlPath<(u64, usize)>,
    Json(spec): Json<VideoSlide>,
) -> ApiResult {
    let job = app.exports.get(id)?;
    done(job.encode(&app, slide, spec).await)
}

#[derive(Deserialize)]
struct Finish {
    #[serde(default)]
    reveal: bool,
}

async fn export_finish(State(app): Shared, UrlPath(id): UrlPath<u64>, Query(q): Query<Finish>) -> ApiResult {
    let job = app.exports.get(id)?;
    let folder = job.finish()?;
    if q.reveal {
        platform::open(&folder);
    }
    Ok(Json(job.progress()).into_response())
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some(Ok((0, 99))));
        assert_eq!(parse_range("bytes=900-", 1000), Some(Ok((900, 999))));
        assert_eq!(parse_range("bytes=-100", 1000), Some(Ok((900, 999))));
        assert_eq!(parse_range("bytes=0-5000", 1000), Some(Ok((0, 999))));
        assert_eq!(parse_range("bytes=1000-", 1000), Some(Err(())));
        assert_eq!(parse_range("bytes=0-1,5-6", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
    }
}
