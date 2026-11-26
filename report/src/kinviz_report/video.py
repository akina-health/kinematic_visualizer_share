"""Video metadata via ffprobe and optional transcoding via ffmpeg.

Both tools are optional: without ffprobe the report still embeds the video
and reads duration/resolution at runtime in the browser.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import asdict, dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any


@dataclass
class VideoInfo:
    available: bool
    path: str = ""
    size_bytes: int = 0
    codec: str | None = None
    profile: str | None = None
    pix_fmt: str | None = None
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    n_frames: int | None = None
    duration_s: float | None = None
    has_audio: bool = False
    reason: str | None = None
    transcoded: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _parse_rate(text: str | None) -> float | None:
    if not text or text in ("0/0", "0"):
        return None
    try:
        return float(Fraction(text))
    except (ValueError, ZeroDivisionError):
        return None


def parse_ffprobe(payload: dict[str, Any], path: str = "", size_bytes: int = 0) -> VideoInfo:
    """Turn ffprobe's ``-show_format -show_streams`` JSON into a ``VideoInfo``."""
    streams = payload.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if video is None:
        return VideoInfo(available=False, path=path, size_bytes=size_bytes, reason="no video stream")
    fmt = payload.get("format", {})

    fps = _parse_rate(video.get("avg_frame_rate")) or _parse_rate(video.get("r_frame_rate"))
    duration = _first_float(video.get("duration"), fmt.get("duration"))
    n_frames = _first_int(video.get("nb_frames"), video.get("nb_read_frames"))
    if n_frames is None and fps and duration:
        n_frames = round(fps * duration)

    return VideoInfo(
        available=True,
        path=path,
        size_bytes=size_bytes or _first_int(fmt.get("size")) or 0,
        codec=video.get("codec_name"),
        profile=video.get("profile"),
        pix_fmt=video.get("pix_fmt"),
        width=_first_int(video.get("width")),
        height=_first_int(video.get("height")),
        fps=fps,
        n_frames=n_frames,
        duration_s=duration,
        has_audio=any(s.get("codec_type") == "audio" for s in streams),
    )


def _first_float(*values: Any) -> float | None:
    for v in values:
        if v is None:
            continue
        try:
            return float(v)
        except (TypeError, ValueError):
            continue
    return None


def _first_int(*values: Any) -> int | None:
    for v in values:
        if v is None:
            continue
        try:
            return int(v)
        except (TypeError, ValueError):
            continue
    return None


def probe(path: Path, ffprobe: str | None = None) -> VideoInfo:
    """Run ffprobe on ``path``; never raises, reports failures in ``reason``."""
    size = path.stat().st_size if path.exists() else 0
    exe = ffprobe or shutil.which("ffprobe")
    if exe is None:
        return VideoInfo(available=False, path=str(path), size_bytes=size, reason="ffprobe not found")
    cmd = [exe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)]
    try:
        out = subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=60)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
        return VideoInfo(available=False, path=str(path), size_bytes=size, reason=f"ffprobe failed: {exc}")
    try:
        payload = json.loads(out.stdout)
    except json.JSONDecodeError as exc:
        return VideoInfo(available=False, path=str(path), size_bytes=size, reason=f"ffprobe output unreadable: {exc}")
    return parse_ffprobe(payload, path=str(path), size_bytes=size)


def transcode(
    src: Path,
    dst: Path,
    height: int = 540,
    crf: int = 28,
    ffmpeg: str | None = None,
) -> Path:
    """Re-encode ``src`` to a smaller H.264 file, keeping the frame timing.

    The frame rate is deliberately untouched so time-based synchronisation
    with the pose data stays valid. Raises on failure.
    """
    exe = ffmpeg or shutil.which("ffmpeg")
    if exe is None:
        raise FileNotFoundError("ffmpeg not found; cannot transcode")
    cmd = [
        exe,
        "-y",
        "-loglevel",
        "error",
        "-i",
        str(src),
        "-an",
        "-vf",
        f"scale=-2:'min({height},ih)'",  # never upscale (some recorders deliver 320x240)
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        str(crf),
        "-preset",
        "veryfast",
        "-movflags",
        "+faststart",
        str(dst),
    ]
    subprocess.run(cmd, check=True, timeout=600)
    return dst
