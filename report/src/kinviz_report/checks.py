"""Pass / warn / fail rules over the base dataset and the video.

Each rule returns a ``Check`` that the report renders as a badge. Thresholds
are deliberately simple and documented in the message text so a reader can
judge them.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

PASS, WARN, FAIL, INFO = "pass", "warn", "fail", "info"
LEVEL_ORDER = [PASS, INFO, WARN, FAIL]


@dataclass
class Check:
    id: str
    level: str
    title: str
    message: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _fmt(v: float | None, digits: int = 3) -> str:
    return "n/a" if v is None else f"{v:.{digits}f}"


def bbox_jumps(dataset: dict[str, Any]) -> list[int]:
    """Frames whose bounding box centre or height jumps relative to the previous valid frame."""
    boxes = dataset.get("frames", {}).get("bbox_xyxy")
    if not boxes:
        return []
    widths = [b[2] - b[0] for b in boxes if b]
    if not widths:
        return []
    widths.sort()
    median_w = widths[len(widths) // 2]
    jumps: list[int] = []
    prev = None
    for i, b in enumerate(boxes):
        if not b:
            continue
        if prev is not None:
            cx, pcx = (b[0] + b[2]) / 2, (prev[0] + prev[2]) / 2
            h, ph = b[3] - b[1], prev[3] - prev[1]
            if abs(cx - pcx) > 0.25 * median_w or (ph > 0 and abs(h - ph) / ph > 0.2):
                jumps.append(i)
        prev = b
    return jumps


def run_checks(
    dataset: dict[str, Any],
    video: dict[str, Any] | None,
) -> list[Check]:
    checks: list[Check] = []
    q = dataset.get("quality", {})
    sampling = dataset.get("meta", {}).get("sampling", {})
    fps = sampling.get("fps") or 30.0
    n_frames = q.get("n_frames", 0)
    n_valid = q.get("n_valid", 0)
    pose_duration = sampling.get("duration_s")
    # Leading/trailing invalid frames still occupy video time: compare the full frame span.
    times = [t for t in (dataset.get("frames", {}).get("time_s") or []) if t is not None]
    if len(times) >= 2:
        pose_duration = times[-1] - times[0] + 1.0 / fps

    # --- detection / coverage -------------------------------------------
    if not q.get("person_detected", False):
        checks.append(Check("person", FAIL, "Person detected", "No valid frame in the trial."))
    else:
        checks.append(Check("person", PASS, "Person detected", f"{n_valid} of {n_frames} frames carry a pose."))

    coverage = q.get("coverage_pct", 0.0)
    level = PASS if coverage >= 95 else WARN if coverage >= 80 else FAIL
    checks.append(
        Check("coverage", level, "Frame coverage", f"{coverage:.1f} % valid frames (warn < 95 %, fail < 80 %).")
    )

    longest = q.get("longest_gap_frames", 0)
    leading, trailing = q.get("leading_invalid_frames", 0), q.get("trailing_invalid_frames", 0)
    interior_gaps = [g for g in q.get("gaps", []) if g.get("start", 0) > 0 and g.get("end", 0) < n_frames - 1]
    if not q.get("gaps"):
        checks.append(Check("gaps", PASS, "Gaps", "No missing frames."))
    elif not interior_gaps:
        checks.append(
            Check(
                "gaps",
                INFO,
                "Gaps",
                f"Only edge frames missing ({leading} leading, {trailing} trailing); no interior gaps.",
            )
        )
    else:
        level = WARN if longest > 5 else INFO
        checks.append(
            Check(
                "gaps",
                level,
                "Gaps",
                f"{len(interior_gaps)} interior gap(s), longest {longest} frames "
                f"({_fmt(longest / fps, 2)} s; warn > 5 frames).",
            )
        )

    # --- IK -----------------------------------------------------------------
    n_failed = q.get("n_ik_failed", 0)
    checks.append(
        Check(
            "ik",
            PASS if n_failed == 0 else WARN,
            "IK solve",
            f"{q.get('n_ik_ok', 0)} frames solved, {n_failed} failed.",
        )
    )

    residual = (q.get("ik_residual_m") or {}).get("trial_mean")
    if residual is not None:
        level = PASS if residual < 0.03 else WARN if residual < 0.06 else FAIL
        checks.append(
            Check(
                "residual",
                level,
                "IK residual",
                f"Mean joint-centre residual {residual * 100:.1f} cm (warn ≥ 3 cm, fail ≥ 6 cm).",
            )
        )

    conv = (q.get("bone_lengths") or {}).get("convergence", {})
    stds = [v for v in (conv.get("std_last_window_m") or {}).values() if v is not None]
    if stds:
        worst = max(stds)
        level = PASS if worst < 0.002 else WARN
        checks.append(
            Check(
                "bones",
                level,
                "Bone-length convergence",
                f"Max std over the last {conv.get('window_frames', '?')} frames {worst * 1000:.1f} mm (warn ≥ 2 mm).",
            )
        )

    warnings = (q.get("kanji_warnings") or {}).get("total")
    if warnings is not None:   # None: the export does not report solver warnings
        checks.append(
            Check(
                "solver_warnings",
                PASS if warnings == 0 else WARN,
                "Solver warnings",
                f"{warnings} warning(s) emitted by kanji.",
            )
        )

    # --- out of frame ---------------------------------------------------------
    oof = q.get("out_of_frame") or {}
    edge_frames = oof.get("bbox_edge_frames", [])
    kp_out = oof.get("keypoints_2d_outside_frames", [])
    if not edge_frames and not kp_out:
        checks.append(Check("oof", PASS, "Out of frame", "Subject fully inside the image on every valid frame."))
    else:
        counts = oof.get("bbox_edge_counts", {})
        edges = ", ".join(f"{k} {v}" for k, v in counts.items() if v)
        level = WARN if kp_out or len(edge_frames) > 0.05 * max(n_valid, 1) else INFO
        checks.append(
            Check(
                "oof",
                level,
                "Out of frame",
                f"Bounding box touches the image edge on {len(edge_frames)} frame(s) ({edges}); "
                f"{len(kp_out)} frame(s) with 2-D keypoints outside the image.",
            )
        )

    # --- tracked person switches (therapist walking through the frame) ------------
    jumps = bbox_jumps(dataset)
    if dataset.get("frames", {}).get("bbox_xyxy") is not None:
        if not jumps:
            checks.append(Check("person_switch", PASS, "Tracked person", "Bounding box moves smoothly; no sign of a tracked-person switch."))
        else:
            shown = ", ".join(str(f) for f in jumps[:10]) + (" …" if len(jumps) > 10 else "")
            checks.append(
                Check(
                    "person_switch",
                    WARN,
                    "Tracked person",
                    f"Bounding box jumps (> 25 % of its width or > 20 % height change) at {len(jumps)} frame(s): {shown}. "
                    "Another person may have been tracked there; metrics ignore ±0.5 s around each jump.",
                )
            )

    # --- timing -----------------------------------------------------------------
    timing = q.get("timing") or {}
    dt_std = timing.get("dt_std_s")
    if timing.get("monotonic") is False:
        checks.append(Check("timing", FAIL, "Timestamps", "Timestamps are not monotonic."))
    elif dt_std is not None and dt_std > 0.002:
        checks.append(
            Check("timing", WARN, "Timestamps", f"Frame interval jitter {dt_std * 1000:.1f} ms std (warn > 2 ms).")
        )
    else:
        checks.append(
            Check(
                "timing",
                PASS,
                "Timestamps",
                f"{_fmt(timing.get('fps_estimated'), 2)} fps estimated, jitter {_fmt((dt_std or 0) * 1000, 2)} ms.",
            )
        )

    # --- video cross-checks -----------------------------------------------------
    if video and video.get("available"):
        vdur, vfps = video.get("duration_s"), video.get("fps")
        if vdur is not None and pose_duration is not None:
            diff = abs(vdur - pose_duration)
            level = PASS if diff <= 1.0 / fps else WARN if diff <= 0.2 else FAIL
            checks.append(
                Check(
                    "duration",
                    level,
                    "Pose vs video duration",
                    f"Pose {pose_duration:.3f} s vs video {vdur:.3f} s (Δ {diff * 1000:.0f} ms; "
                    f"warn > 1 frame, fail > 200 ms).",
                )
            )
        if vfps is not None and abs(vfps - fps) > 0.01:
            checks.append(
                Check(
                    "fps",
                    INFO,
                    "Frame rates",
                    f"Pose {fps:g} fps, video {vfps:g} fps. Synchronisation is time-based, "
                    "so pose frame indices are not video frame numbers.",
                )
            )
        else:
            checks.append(Check("fps", PASS, "Frame rates", f"Pose and video both {fps:g} fps."))
        image = dataset.get("meta", {}).get("image", {})
        if video.get("width") and image.get("width") and (
            video["width"] != image["width"] or video.get("height") != image.get("height")
        ):
            checks.append(
                Check(
                    "resolution",
                    WARN,
                    "Image size",
                    f"2-D keypoints assume {image['width']}x{image['height']} but the video is "
                    f"{video['width']}x{video['height']}.",
                )
            )
    elif video is not None:
        checks.append(Check("video", INFO, "Video metadata", video.get("reason") or "not probed"))

    return checks


def median_bbox_height(dataset: dict[str, Any]) -> float | None:
    boxes = [b for b in (dataset.get("frames", {}).get("bbox_xyxy") or []) if b]
    if not boxes:
        return None
    heights = sorted(b[3] - b[1] for b in boxes)
    return heights[len(heights) // 2]


def tracking_size_check(height: float | None, subject_median: float | None, ratio_warn: float = 0.7) -> Check | None:
    """Compares one clip's tracked-person height with the subject's median over all clips.

    A therapist caught at the frame edge (whose track then persists after they leave) comes out much
    smaller than the subject.
    """
    if height is None or subject_median is None or subject_median <= 0:
        return None
    ratio = height / subject_median
    if ratio < ratio_warn:
        return Check(
            "tracking_size",
            WARN,
            "Tracked person size",
            f"Tracked bounding box is {ratio * 100:.0f} % of the subject's median height across clips "
            f"(warn < {ratio_warn * 100:.0f} %): the tracker probably followed another person (e.g. the therapist at the frame edge); score items from this clip are not available.",
        )
    return Check("tracking_size", PASS, "Tracked person size", f"Tracked bounding box is {ratio * 100:.0f} % of the subject's median height across clips.")
