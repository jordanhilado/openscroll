// SPDX-License-Identifier: MIT OR Apache-2.0
use std::{net::SocketAddr, path::PathBuf, process::ExitCode};

use openscroll::{platform, server, App};

const USAGE: &str = "\
OpenScroll - design seamless Instagram carousels, locally

USAGE:
    openscroll [FOLDER] [--port 7878] [--no-open]

ARGS:
    FOLDER         Folder with your photos and videos (default: current folder)

OPTIONS:
    --port <PORT>  Port on 127.0.0.1 (default: 7878, or the next free one)
    --no-open      Don't open the browser
    -h, --help     Show this help
    -V, --version  Show the version";

struct Args {
    folder: PathBuf,
    port: Option<u16>,
    open: bool,
}

/// `Ok(None)` means the request was fully handled (help or version).
fn parse_args(args: impl Iterator<Item = std::ffi::OsString>) -> Result<Option<Args>, String> {
    let (mut folder, mut port, mut open) = (None, None, true);
    let mut args = args.peekable();
    let parse_port = |s: &str| s.parse::<u16>().map_err(|_| format!("invalid port: {s:?}"));
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{USAGE}");
                return Ok(None);
            }
            Some("-V" | "--version") => {
                println!("openscroll {}", env!("CARGO_PKG_VERSION"));
                return Ok(None);
            }
            Some("--no-open") => open = false,
            Some("--port") => {
                let value = args.next().ok_or("--port needs a value")?;
                port = Some(parse_port(&value.to_string_lossy())?);
            }
            Some(s) if s.starts_with("--port=") => port = Some(parse_port(&s[7..])?),
            Some(s) if s.starts_with('-') => return Err(format!("unknown option: {s}")),
            _ if folder.is_none() => folder = Some(PathBuf::from(arg)),
            _ => return Err("only one folder can be opened at a time".into()),
        }
    }
    Ok(Some(Args {
        folder: folder.unwrap_or_else(|| PathBuf::from(".")),
        port,
        open,
    }))
}

/// Binds to loopback only. Without an explicit port, the next free one is used.
async fn bind(port: Option<u16>) -> std::io::Result<tokio::net::TcpListener> {
    let first = port.unwrap_or(7878);
    let mut result = tokio::net::TcpListener::bind(("127.0.0.1", first)).await;
    if port.is_none() {
        for candidate in first + 1..first + 20 {
            if result.is_ok() {
                break;
            }
            result = tokio::net::TcpListener::bind(("127.0.0.1", candidate)).await;
        }
    }
    result
}

async fn run(args: Args) -> anyhow::Result<()> {
    let app = App::new(&args.folder)?;
    let listener = bind(args.port)
        .await
        .map_err(|e| anyhow::anyhow!("can't listen on port {}: {e}", args.port.unwrap_or(7878)))?;
    let addr: SocketAddr = listener.local_addr()?;
    let url = format!("http://{addr}/");
    println!("OpenScroll is running at {url}");
    println!("Folder: {}", app.root().display());
    println!("Press Ctrl+C to quit.");

    app.library.clone().rescan(app.clone());
    if args.open {
        platform::open(&url);
    }
    axum::serve(listener, server::router(app.clone()))
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            app.exports.cancel_all();
            // Open video streams would otherwise hold the process up.
            tokio::spawn(async {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                std::process::exit(0);
            });
        })
        .await?;
    Ok(())
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args_os().skip(1)) {
        Ok(Some(args)) => args,
        Ok(None) => return ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("error: {message}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    let runtime = tokio::runtime::Runtime::new().expect("start async runtime");
    match runtime.block_on(run(args)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Option<Args>, String> {
        parse_args(args.iter().map(|s| s.into()))
    }

    #[test]
    fn parses_folder_port_and_flags() {
        let a = parse(&["My Photos", "--port", "9000", "--no-open"])
            .unwrap()
            .unwrap();
        assert_eq!(a.folder, PathBuf::from("My Photos"));
        assert_eq!(a.port, Some(9000));
        assert!(!a.open);
        assert_eq!(parse(&["--port=81"]).unwrap().unwrap().port, Some(81));
    }

    #[test]
    fn rejects_bad_input() {
        assert!(parse(&["--port", "banana"]).is_err());
        assert!(parse(&["--port"]).is_err());
        assert!(parse(&["--nope"]).is_err());
        assert!(parse(&["a", "b"]).is_err());
    }
}
