//! Archived event media hygiene: make every clip decodable by browsers and every thumbnail meaningful.
//!
//! Google Nest `CameraClipPreview` MP4s switch resolution mid-stream (128×96 → 640×360 → 1080p) behind a
//! single `avcC` header, so Chrome aborts with `PIPELINE_ERROR_DECODE`. Frigate wake clips of the Nest
//! stream carry the same ramp-up whenever Frigate keeps the stream's first segment. Re-encoding to one
//! constant H.264 stream fixes them for good.

use std::path::Path;
use std::process::Stdio;
use tokio::process::Command;
use tracing::{info, warn};

const FFMPEG: &str = "/usr/bin/ffmpeg";

/// Re-encode `path` in place to constant 1280×720 H.264 (yuv420p, faststart). Keeps the original on failure.
pub async fn normalize_h264(path: &Path) -> bool {
    let tmp = path.with_extension("norm.mp4");
    let ok = Command::new(FFMPEG)
        .args(["-y", "-hide_banner", "-loglevel", "error", "-err_detect", "ignore_err", "-i"])
        .arg(path)
        .args([
            "-map", "0:v:0", "-map", "0:a?",
            "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart",
        ])
        .arg(&tmp)
        .stderr(Stdio::null())
        .status()
        .await
        .map(|s| s.success())
        .unwrap_or(false);
    let big_enough = std::fs::metadata(&tmp).map(|m| m.len() > 4096).unwrap_or(false);
    if ok && big_enough && std::fs::rename(&tmp, path).is_ok() {
        info!("Normalized clip to constant 720p H.264 -> {}", path.display());
        return true;
    }
    let _ = std::fs::remove_file(&tmp);
    warn!("Clip normalization failed, keeping original {}", path.display());
    false
}

/// True when the image is missing or a flat grey frame (10th and 90th luma percentiles nearly equal).
pub async fn is_flat_or_missing(jpg: &Path) -> bool {
    if !jpg.exists() {
        return true;
    }
    let out = match Command::new(FFMPEG)
        .args(["-hide_banner", "-nostats", "-i"])
        .arg(jpg)
        .args(["-vf", "signalstats,metadata=print:file=-", "-f", "null", "-"])
        .output()
        .await
    {
        Ok(o) => o,
        Err(_) => return false,
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let read = |key: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(key))
            .and_then(|v| v.trim().parse::<f64>().ok())
    };
    match (read("lavfi.signalstats.YLOW="), read("lavfi.signalstats.YHIGH=")) {
        (Some(lo), Some(hi)) => hi - lo < 12.0,
        _ => false,
    }
}

/// Write a representative, detailed frame of `mp4` to `jpg`. Frames with a flat luma histogram (the grey
/// decoder garbage of a corrupt Nest preview) are skipped; a fully grey clip falls back to any frame.
pub async fn thumbnail_from_clip(mp4: &Path, jpg: &Path) -> bool {
    const DETAILED: &str = "entropy,metadata=mode=select:key=lavfi.entropy.normalized_entropy.normal.Y:value=0.62:function=greater,thumbnail=30,scale=1280:-2";
    const ANY: &str = "thumbnail=60,scale=1280:-2";
    let tmp = jpg.with_extension("thumb.jpg");
    for filter in [DETAILED, ANY] {
        let _ = std::fs::remove_file(&tmp);
        let ok = Command::new(FFMPEG)
            .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
            .arg(mp4)
            .args(["-vf", filter, "-frames:v", "1", "-q:v", "3"])
            .arg(&tmp)
            .stderr(Stdio::null())
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if ok && std::fs::metadata(&tmp).map(|m| m.len() > 0).unwrap_or(false) && std::fs::rename(&tmp, jpg).is_ok() {
            return true;
        }
    }
    let _ = std::fs::remove_file(&tmp);
    false
}
