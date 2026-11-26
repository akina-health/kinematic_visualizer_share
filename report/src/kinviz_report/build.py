"""Builds the self-contained HTML report from one or several trials of a subject."""

from __future__ import annotations

import base64
import datetime as dt
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import __version__
from .assemble import assemble, escape_json_for_script, escape_title, guard_script, payload_block
from .checks import median_bbox_height, run_checks, tracking_size_check
from .labs import load_labs
from .manifest import Manifest
from .video import VideoInfo, probe, transcode

TEMPLATE_DIR = Path(__file__).parent / "template"
LEVEL_ORDER = ["pass", "info", "warn", "fail"]


@dataclass
class TrialInput:
    """One recording: Akina Labs solution + landmarks, video and its manifest entry."""

    stem: str
    json_path: Path
    landmarks_path: Path
    video_path: Path | None = None
    clip: dict[str, Any] = field(default_factory=dict)


@dataclass
class BuildOptions:
    trials: list[TrialInput]
    out_path: Path
    title: str | None = None
    manifest: Manifest | None = None
    transcode_video: bool = False
    video_height: int = 540
    video_crf: int = 28
    ffprobe: str | None = None
    ffmpeg: str | None = None


def read_template_part(name: str) -> str:
    return (TEMPLATE_DIR / name).read_text(encoding="utf-8")


def _log(msg: str) -> None:
    print(msg, file=sys.stderr)


def _embed_video(trial: TrialInput, opts: BuildOptions) -> tuple[VideoInfo | None, bytes]:
    if trial.video_path is None:
        return None, b""
    info = probe(trial.video_path, opts.ffprobe)
    if not info.available:
        _log(f"warning [{trial.stem}]: {info.reason}")
    if opts.transcode_video:
        with tempfile.TemporaryDirectory() as tmp:
            small = Path(tmp) / "video.mp4"
            transcode(trial.video_path, small, opts.video_height, opts.video_crf, opts.ffmpeg)
            data = small.read_bytes()
        info.transcoded = {
            "height": opts.video_height,
            "crf": opts.video_crf,
            "size_bytes": len(data),
            "original_size_bytes": trial.video_path.stat().st_size,
        }
        return info, data
    return info, trial.video_path.read_bytes()


def _video_mime(path: Path | None, transcoded: bool) -> str:
    if transcoded or path is None or path.suffix.lower() == ".mp4":
        return "video/mp4"
    return "video/webm" if path.suffix.lower() == ".webm" else "video/mp4"


def build_trial(index: int, trial: TrialInput, opts: BuildOptions) -> tuple[dict[str, Any], str]:
    """Returns the trial document (dataset + metadata + checks) and its payload HTML."""
    dataset = load_labs(trial.json_path, trial.landmarks_path)
    video_info, video_bytes = _embed_video(trial, opts)
    checks = run_checks(dataset, video_info.to_dict() if video_info else None)

    doc = {
        "index": index,
        "stem": trial.stem,
        "clip": trial.clip,
        "inputs": {
            "json": trial.json_path.name,
            "landmarks": trial.landmarks_path.name,
            "video": trial.video_path.name if trial.video_path else None,
        },
        "sizes_bytes": {"json": trial.json_path.stat().st_size + trial.landmarks_path.stat().st_size, "video": len(video_bytes)},
        "video": video_info.to_dict() if video_info else None,
        "checks": [c.to_dict() for c in checks],
        "worst_level": max((c.level for c in checks), key=LEVEL_ORDER.index, default="pass"),
        "dataset": dataset,
    }
    mime = _video_mime(trial.video_path, opts.transcode_video) if video_bytes else ""
    return doc, payload_block(f"video-b64-{index}", base64.b64encode(video_bytes).decode("ascii"), mime)


def build_report(opts: BuildOptions) -> Path:
    if not opts.trials:
        raise ValueError("at least one trial with json + landmarks is required")
    trials: list[dict[str, Any]] = []
    payloads: list[str] = []
    for i, trial in enumerate(opts.trials):
        _log(f"[{i + 1}/{len(opts.trials)}] {trial.stem}")
        doc, payload = build_trial(i, trial, opts)
        trials.append(doc)
        payloads.append(payload)

    # subject-level check: a clip whose tracked person is much smaller than in the other clips
    heights = [median_bbox_height(t["dataset"]) for t in trials]
    finite = sorted(h for h in heights if h is not None)
    subject_median = finite[len(finite) // 2] if len(finite) >= 2 else None
    for t, h in zip(trials, heights):
        c = tracking_size_check(h, subject_median)
        if c is not None:
            t["checks"].append(c.to_dict())
            t["worst_level"] = max((x["level"] for x in t["checks"]), key=LEVEL_ORDER.index, default="pass")

    first = trials[0]["dataset"]
    subject = opts.manifest.subject if opts.manifest else None
    title = opts.title or (f"Constant score · subject {subject}" if subject else None) \
        or first.get("meta", {}).get("source", {}).get("trial_id") or opts.trials[0].json_path.stem
    all_checks = [c for t in trials for c in t["checks"]]
    worst = max((c["level"] for c in all_checks), key=LEVEL_ORDER.index, default="pass")
    document = {
        "report": {
            "title": title,
            "subject": subject,
            "generated_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "tool": {"name": "kinviz-report", "version": __version__},
            "vendor": read_template_part("vendor/VERSIONS").strip().splitlines(),
            "worst_level": worst,
            "manifest": opts.manifest.to_dict() if opts.manifest else None,
        },
        "trials": trials,
    }

    parts = {
        "TITLE": escape_title(title),
        "CSS": guard_script(read_template_part("style.css") + "\n" + read_template_part("vendor/uPlot.min.css"), "CSS"),
        "THREE_BUNDLE": guard_script(read_template_part("vendor/three.bundle.js"), "THREE_BUNDLE"),
        "CHART_LIB": guard_script(read_template_part("vendor/uPlot.iife.min.js"), "CHART_LIB"),
        "HELPERS_JS": guard_script(read_template_part("helpers.js"), "HELPERS_JS"),
        "METRICS_JS": guard_script(read_template_part("metrics.js"), "METRICS_JS"),
        "UI_JS": guard_script(read_template_part("ui.js"), "UI_JS"),
        "APP_JS": guard_script(read_template_part("app.js"), "APP_JS"),
        "DATA_JSON": escape_json_for_script(document),
        "PAYLOADS": "\n".join(payloads),
    }
    html = assemble(read_template_part("index.html"), parts)

    opts.out_path.parent.mkdir(parents=True, exist_ok=True)
    opts.out_path.write_text(html, encoding="utf-8")

    size_mb = opts.out_path.stat().st_size / 1e6
    video_mb = sum(t["sizes_bytes"]["video"] for t in trials) / 1e6
    _log(
        f"wrote {opts.out_path} ({size_mb:.1f} MB; {len(trials)} trial(s), "
        f"video {video_mb:.1f} MB); checks: {len(all_checks)}, worst level: {worst}"
    )
    return opts.out_path

