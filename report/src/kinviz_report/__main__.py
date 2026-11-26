"""Command line entry point.

Subject dashboard (Constant score) from a folder of Akina Labs exports:
    kinviz-report --subject-dir /data/10000001 --out-dir /data/10000001/out
Single trial (classic report):
    kinviz-report --json X.json [--landmarks X.landmarks.json] --video X.mp4 --out R.html
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .build import BuildOptions, TrialInput, build_report
from .labs import landmarks_path_for
from .manifest import scan


def parse_args(argv: list[str] | None = None) -> BuildOptions:
    p = argparse.ArgumentParser(
        prog="kinviz-report",
        description="Assemble a self-contained HTML report from Akina Labs exports: a Constant-score "
        "dashboard for a folder of subject recordings, or a single-trial report.",
    )
    sub = p.add_argument_group("subject dashboard")
    sub.add_argument("--subject-dir", type=Path, help="folder with <stem>.json/.landmarks.json/.mp4 recordings of one subject")
    sub.add_argument("--subject", help="subject id to select when the folder holds several")
    sub.add_argument("--include-passive", action="store_true", help="embed passive clips as well (not scored)")
    sub.add_argument("--out-dir", type=Path, help="write <subject>.constant.html here (default: <subject-dir>/out)")
    single = p.add_argument_group("single trial")
    single.add_argument("--json", type=Path, help="Akina Labs solution (<stem>.json: ISB angles, body quaternions)")
    single.add_argument("--landmarks", type=Path, help="Akina Labs 3-D landmarks (default: <stem>.landmarks.json next to --json)")
    single.add_argument("--video", type=Path, help="source video (.mp4/.webm); omit or use --no-video to skip")
    single.add_argument("--no-video", action="store_true", help="do not embed a video")
    p.add_argument("--out", type=Path, help="output .html path (single trial; overrides --out-dir for a subject)")
    p.add_argument("--title", help="report title")
    p.add_argument("--transcode-video", action="store_true", help="re-encode videos smaller with ffmpeg (H.264, 540p)")
    p.add_argument("--video-height", type=int, default=540, help="transcode target height (default 540)")
    p.add_argument("--video-crf", type=int, default=28, help="transcode x264 CRF (default 28)")
    p.add_argument("--ffprobe", help="path to ffprobe (default: from PATH)")
    p.add_argument("--ffmpeg", help="path to ffmpeg (default: from PATH)")
    a = p.parse_args(argv)

    common = dict(
        title=a.title,
        transcode_video=a.transcode_video,
        video_height=a.video_height,
        video_crf=a.video_crf,
        ffprobe=a.ffprobe,
        ffmpeg=a.ffmpeg,
    )

    if a.subject_dir is not None:
        if a.json or a.landmarks:
            p.error("--subject-dir cannot be combined with --json/--landmarks")
        if not a.subject_dir.is_dir():
            p.error(f"--subject-dir {a.subject_dir} is not a directory")
        try:
            manifest = scan(a.subject_dir, a.subject, include_passive=a.include_passive)
        except ValueError as exc:
            p.error(str(exc))
        trials = [
            TrialInput(stem=c.stem, json_path=c.json, landmarks_path=c.landmarks, video_path=c.video, clip=c.to_dict())
            for c in manifest.ready()
        ]
        if not trials:
            p.error(
                f"no complete clip (json + landmarks.json + video) found in {a.subject_dir}: "
                + "; ".join(f"{c.stem}: {c.reason}" for c in manifest.clips)
            )
        out = a.out or (a.out_dir or a.subject_dir / "out") / f"{manifest.subject or 'subject'}.constant.html"
        return BuildOptions(trials=trials, out_path=out, manifest=manifest, **common)

    for path, label in ((a.json, "--json"), (a.out, "--out")):
        if path is None:
            p.error(f"{label} is required for a single-trial report (or use --subject-dir)")
    landmarks = a.landmarks or landmarks_path_for(a.json)
    for path, label in ((a.json, "--json"), (landmarks, "--landmarks")):
        if not path.exists():
            p.error(f"{label} {path} does not exist")
    video = None if a.no_video else a.video
    if video is not None and not video.exists():
        p.error(f"--video {video} does not exist")
    trial = TrialInput(stem=a.json.name.removesuffix(".json"), json_path=a.json, landmarks_path=landmarks, video_path=video)
    return BuildOptions(trials=[trial], out_path=a.out, **common)


def main(argv: list[str] | None = None) -> int:
    opts = parse_args(argv)
    try:
        build_report(opts)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
