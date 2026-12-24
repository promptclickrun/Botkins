//! Pictures of an X11 display, with no Electron (`host/x11screen.mjs`).
//!
//! A server that runs an X server (Xvnc, Xvfb, Xorg with the dummy driver) and gives the service `DISPLAY` (and `XAUTHORITY` when the
//! server needs one) lets a paired phone watch it and, with xdotool, control it. The picture comes from a command-line tool: ffmpeg
//! (x11grab), a single frame or a continuous encoded stream, or else ImageMagick's `import`. The display's size comes from
//! `xdotool getdisplaygeometry`, else from `xdpyinfo`. There is one display, "1".

use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use bk_base::{Result, js};
use bk_core::BoxFuture;
use bk_credentials::tools::{self, ToolOptions};
use bk_linkextras::{AVC_31, AVC_42, VideoMedia};
use regex::Regex;
use tokio::{io::AsyncReadExt, process::Command};
use tokio_util::sync::CancellationToken;

use crate::{
    capture::{Capture, Display, FrameRequest, Granted, Permission, Permissions, PointerAt, Recording, Shot},
    failure, jpeg_size,
    video::{ScreenVideo, video_limits},
};

/// Said when neither ffmpeg nor ImageMagick is there.
pub const NEED_CAPTURE_TOOL: &str = "Install ffmpeg or ImageMagick on this computer to show its screen.";

/// The tool's arguments for one JPEG of `display` at `width` pixels wide, on standard output.
pub fn capture_command(tool: &str, display: &str, width: i64, quality: f64) -> Vec<String> {
    let rounded = js::round(quality);
    let q = if rounded == 0.0 || !rounded.is_finite() { 60.0 } else { rounded }.clamp(1.0, 100.0);
    let words = |list: &[&str]| list.iter().map(|word| (*word).to_owned()).collect::<Vec<_>>();
    if tool == "ffmpeg" {
        // ffmpeg's JPEG scale runs from 2 (best) to 31.
        let qscale = js::round(31.0 - (q / 100.0) * 29.0) as i64;
        // x11grab takes the whole display at its current size. Raw video needs no stream probing.
        let scale = format!("scale='max(2,trunc(min(iw,{width})/2)*2)':-2");
        let mut args =
            words(&["-loglevel", "error", "-nostdin", "-f", "x11grab", "-probesize", "32", "-draw_mouse", "1", "-i", display, "-frames:v", "1", "-vf"]);
        args.extend([scale, "-q:v".to_owned(), qscale.to_string()]);
        args.extend(words(&["-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"]));
        return args;
    }
    let mut args = words(&["-silent", "-display", display, "-window", "root", "-resize"]);
    args.extend([format!("{width}x>"), "-quality".to_owned(), (q as i64).to_string(), "jpg:-".to_owned()]);
    args
}

/// ffmpeg's arguments for a continuous encoded stream of the display.
pub fn video_args(mime_type: &str, display: &str, max_width: f64, fps: f64) -> Vec<String> {
    let limits = video_limits(mime_type, max_width, fps);
    let (width, long, short, rate) = (limits.width, limits.long, limits.short, limits.fps);
    let level31 = mime_type == AVC_31;
    let landscape = "gte(iw,ih)";
    let scale = format!(
        "scale=w='min(iw,min({width},if({landscape},{long},{short})))':h='min(ih,if({landscape},{short},{long}))':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,setsar=1"
    );
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "x11grab", "-probesize", "32", "-framerate"].map(str::to_owned).into();
    args.extend([rate.to_string()]);
    args.extend(["-draw_mouse", "1", "-i"].map(str::to_owned));
    args.push(display.to_owned());
    args.extend(["-an", "-filter_threads", "1", "-vf"].map(str::to_owned));
    args.push(scale);
    args.extend(
        ["-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-level:v"]
            .map(str::to_owned),
    );
    args.push(if level31 { "3.1" } else { "4.2" }.to_owned());
    args.extend(["-g".to_owned(), rate.div_ceil(2).to_string(), "-crf".to_owned(), "23".to_owned(), "-maxrate".to_owned()]);
    args.push(if level31 { "3000k" } else { "6000k" }.to_owned());
    args.extend(
        [
            "-bufsize",
            "1000k",
            "-f",
            "mp4",
            "-movflags",
            "+empty_moov+default_base_moof+frag_keyframe",
            "-frag_duration",
            "80000",
            "-flush_packets",
            "1",
            "pipe:1",
        ]
        .map(str::to_owned),
    );
    args
}

/// An X11 display as a [`Capture`].
pub struct X11Screen {
    display: String,
    xauthority: Option<String>,
    dirs: Vec<PathBuf>,
}

impl X11Screen {
    /// `display` is the X display (`DISPLAY`), such as ":20". `xauthority` is the authority file the server needs, if any. `dirs` is where
    /// tools are looked for.
    pub fn new(display: impl Into<String>, xauthority: Option<String>, dirs: Vec<PathBuf>) -> Self {
        Self { display: display.into(), xauthority, dirs }
    }

    fn options(&self, timeout: Duration) -> ToolOptions {
        let mut extra = vec![("DISPLAY".to_owned(), self.display.clone())];
        if let Some(authority) = self.xauthority.as_ref().filter(|authority| !authority.is_empty()) {
            extra.push(("XAUTHORITY".to_owned(), authority.clone()));
        }
        ToolOptions { env: tools::tool_env(&self.dirs, &extra), timeout, ..ToolOptions::default() }
    }

    fn find(&self, name: &str) -> Option<PathBuf> {
        tools::find_tool(name, &self.dirs, "linux")
    }

    async fn geometry(&self) -> Result<(u32, u32)> {
        let xdotool = self.find("xdotool");
        if let Some(path) = &xdotool {
            let out = tools::run_tool("xdotool", Some(path), &["getdisplaygeometry".to_owned()], &self.options(Duration::from_secs(5))).await?;
            let numbers: Vec<f64> = js::trim(&out).split_whitespace().map(js::parse_number).collect();
            if let [width, height, ..] = numbers[..]
                && width > 0.0
                && height > 0.0
            {
                return Ok((width as u32, height as u32));
            }
        }
        let xdpyinfo = self.find("xdpyinfo");
        if let Some(path) = &xdpyinfo {
            let out = tools::run_tool("xdpyinfo", Some(path), &["-display".to_owned(), self.display.clone()], &self.options(Duration::from_secs(5))).await?;
            let found = Regex::new(r"dimensions:\s+([0-9]+)x([0-9]+)").expect("a fixed pattern").captures(&out);
            if let Some(found) = found {
                return Ok((found[1].parse().unwrap_or(0), found[2].parse().unwrap_or(0)));
            }
        }
        let sentence = if xdotool.is_some() || xdpyinfo.is_some() {
            format!("The X display {} couldn't be read.", self.display)
        } else {
            "Install xdotool on this computer to show its screen.".to_owned()
        };
        Err(failure(&sentence))
    }

    fn capturer(&self) -> Option<(&'static str, PathBuf)> {
        ["ffmpeg", "import"].into_iter().find_map(|tool| self.find(tool).map(|path| (tool, path)))
    }
}

impl Capture for X11Screen {
    fn sources(&self) -> BoxFuture<Result<Vec<Display>>> {
        let screen = self.clone_parts();
        Box::pin(async move {
            let (width, height) = screen.geometry().await?;
            Ok(vec![Display { id: "1".into(), label: format!("Display {}", screen.display), width, height, primary: true }])
        })
    }

    fn frame(&self, request: FrameRequest) -> BoxFuture<Result<Shot>> {
        let screen = self.clone_parts();
        Box::pin(async move {
            if request.display != "1" {
                return Err(failure("That display isn't available."));
            }
            let Some((tool, path)) = screen.capturer() else { return Err(failure(NEED_CAPTURE_TOOL)) };
            let width = i64::from(request.max_width.max(2));
            let args = capture_command(tool, &screen.display, width, f64::from(request.quality));
            let jpeg = tools::run_tool_bytes("Screen capture", Some(&path), &args, &screen.options(Duration::from_secs(15))).await?;
            let Some((width, height)) = jpeg_size(&jpeg) else { return Err(failure("The screen couldn't be captured.")) };
            Ok(Shot { jpeg, width, height })
        })
    }

    fn can_record(&self) -> bool {
        self.find("ffmpeg").is_some()
    }

    fn record(&self, request: Recording) -> BoxFuture<Result<Arc<dyn VideoMedia>>> {
        let screen = self.clone_parts();
        Box::pin(async move {
            let Some(ffmpeg) = screen.find("ffmpeg") else { return Err(failure("No compatible desktop video format is available.")) };
            if request.display != "1" {
                return Err(failure("That display isn't available."));
            }
            let Some(mime) = request.formats.iter().find(|format| format.as_str() == AVC_42 || format.as_str() == AVC_31).cloned() else {
                return Err(failure("There is no shared desktop video format."));
            };
            let args = video_args(&mime, &screen.display, f64::from(request.max_width), f64::from(request.fps));
            let kill = CancellationToken::new();
            let (video, opening) = ScreenVideo::new(request.stop.clone(), {
                let kill = kill.clone();
                move || kill.cancel()
            });
            let env = screen.options(Duration::from_secs(0)).env;
            let started = Command::new(&ffmpeg)
                .args(&args)
                .env_clear()
                .envs(env)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn();
            let stopped = || failure("The desktop video encoder stopped.");
            match started {
                Err(_) => video.end(stopped()),
                Ok(mut child) => {
                    let Some(mut stdout) = child.stdout.take() else {
                        video.end(stopped());
                        return opening.await.unwrap_or_else(|_| Err(stopped()));
                    };
                    let pushing = video.clone();
                    tokio::spawn(async move {
                        let mut chunk = vec![0u8; 64 * 1024];
                        loop {
                            tokio::select! {
                                () = kill.cancelled() => break,
                                read = stdout.read(&mut chunk) => match read {
                                    Ok(0) | Err(_) => break,
                                    Ok(count) => pushing.push(&mime, chunk[..count].to_vec()),
                                },
                            }
                        }
                        let _ = child.kill().await;
                        pushing.end(stopped());
                    });
                }
            }
            opening.await.unwrap_or_else(|_| Err(stopped()))
        })
    }

    fn knows_permissions(&self) -> bool {
        true
    }

    // X11 asks for no permission: whoever may open the display may read it and post input to it.
    fn permissions(&self) -> BoxFuture<Option<Permissions>> {
        Box::pin(async { Some(Permissions { screen_recording: Some(true), accessibility: Some(true) }) })
    }

    fn has_pointer(&self) -> bool {
        true
    }

    fn pointer(&self) -> BoxFuture<Option<PointerAt>> {
        let screen = self.clone_parts();
        Box::pin(async move {
            let xdotool = screen.find("xdotool")?;
            let index: u64 =
                Regex::new(r":[0-9]+\.([0-9]+)$").expect("a fixed pattern").captures(&screen.display).and_then(|found| found[1].parse().ok()).unwrap_or(0);
            let args =
                ["getmouselocation", "--shell", "getdisplaygeometry", "--screen"].map(str::to_owned).into_iter().chain([index.to_string()]).collect::<Vec<_>>();
            let out = tools::run_tool("xdotool", Some(&xdotool), &args, &screen.options(Duration::from_secs(5))).await.ok()?;
            let found = Regex::new(r"(?s)^X=([0-9]+)\nY=([0-9]+)\nSCREEN=([0-9]+)\n.*?([0-9]+) ([0-9]+)\s*$").expect("a fixed pattern").captures(&out)?;
            let number = |at: usize| found[at].parse::<f64>().unwrap_or(0.0);
            let (x, y, current, width, height) = (number(1), number(2), number(3), number(4), number(5));
            if current != index as f64 || x >= width || y >= height {
                return None;
            }
            Some(PointerAt { display: "1".into(), x: x / (width - 1.0).max(1.0), y: y / (height - 1.0).max(1.0) })
        })
    }

    fn granted(&self) -> BoxFuture<Granted> {
        Box::pin(async { Granted::OPEN })
    }

    fn request(&self, _permission: Permission) -> BoxFuture<Result<Granted>> {
        Box::pin(async { Ok(Granted::OPEN) })
    }
}

impl X11Screen {
    fn clone_parts(&self) -> Self {
        Self { display: self.display.clone(), xauthority: self.xauthority.clone(), dirs: self.dirs.clone() }
    }
}
