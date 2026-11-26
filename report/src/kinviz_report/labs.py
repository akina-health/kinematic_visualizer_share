"""Converts an Akina Labs export into the base dataset (schema 1.x) the dashboard reads.

One recording comes as two files next to its video::

    <stem>.json             kanji solution per frame: ISB angles (deg) and body quaternions
    <stem>.landmarks.json   70 named 3-D landmarks per frame (ground_y_up, metres)

The angles are taken as they are. The landmarks are turned into the dashboard's frame
(+X right, +Y down, +Z away from the camera) by one 180° rotation about X, with the
origin at the recording's median hip centre (the viewer hides points lying exactly on
the origin, so a per-frame hip origin would hide the sacroiliac joint), and fill both the 19 skeleton landmarks (the joint centres the
viewer and the metrics use) and ``input_xyz`` (every landmark plus a synthetic head centre,
indexed by ``names.input_landmarks.named``). Labs exports carry no 2-D keypoints, bounding
box or mesh, so the checks and overlays that need them stay empty.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import time
from pathlib import Path
from typing import Any

from . import __version__

SCHEMA_VERSION = "1.0.0"
LANDMARKS_SUFFIX = ".landmarks.json"
CONVERGENCE_WINDOW = 30
COMMON_FPS = (24.0, 25.0, 29.97, 30.0, 50.0, 59.94, 60.0, 100.0, 120.0)

DEC_M, DEC_DEG, DEC_Q, DEC_S = 4, 4, 6, 4

# kanji's SkeletonLandmarkEnum order; ``skeleton_bones`` indexes into it.
SKELETON_LANDMARKS = [
    "sacroiliac_joint", "suprasternal_notch", "nose", "left_ear", "right_ear",
    "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist",
    "left_hip", "right_hip", "left_knee", "right_knee", "left_ankle", "right_ankle",
    "left_foot_index", "right_foot_index",
]
# Skeleton landmark -> labs landmarks it is the mean of (kanji's SAM 3D mapping: the
# sacroiliac joint and the suprasternal notch are hip and shoulder midpoints).
SKELETON_SOURCE = {
    "sacroiliac_joint": ("left_hip", "right_hip"),
    "suprasternal_notch": ("left_shoulder", "right_shoulder"),
    "left_foot_index": ("left_big_toe",),
    "right_foot_index": ("right_big_toe",),
}
SKELETON_BONES = [
    ("interaural_distance", 3, 4), ("left_clavicle", 1, 5), ("left_femur", 11, 13), ("left_foot", 15, 17),
    ("left_humerus", 5, 7), ("left_pelvis", 0, 11), ("left_radius", 7, 9), ("left_tibia", 13, 15),
    ("neck", 1, 2), ("right_clavicle", 1, 6), ("right_femur", 12, 14), ("right_foot", 16, 18),
    ("right_humerus", 6, 8), ("right_pelvis", 0, 12), ("right_radius", 8, 10), ("right_tibia", 14, 16),
    ("spine", 0, 1),
]
BONE_LENGTHS = [
    ("right_humerus", "right_shoulder", "right_elbow"), ("right_radius", "right_elbow", "right_wrist"),
    ("left_humerus", "left_shoulder", "left_elbow"), ("left_radius", "left_elbow", "left_wrist"),
    ("right_femur", "right_hip", "right_knee"), ("right_tibia", "right_knee", "right_ankle"),
    ("right_foot", "right_ankle", "right_big_toe"), ("left_femur", "left_hip", "left_knee"),
    ("left_tibia", "left_knee", "left_ankle"), ("left_foot", "left_ankle", "left_big_toe"),
]
FINGERS = [("thumb", "thumb"), ("index", "forefinger"), ("middle", "middle_finger"), ("ring", "ring_finger"), ("little", "pinky_finger")]
HEAD_CENTER = "head_center"   # appended to input_xyz: midpoint of the ears


def _load(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def landmarks_path_for(json_path: Path) -> Path:
    return json_path.with_name(json_path.name.removesuffix(".json") + LANDMARKS_SUFFIX)


def _r(v: float | None, decimals: int) -> float | None:
    return None if v is None or not math.isfinite(v) else round(v, decimals)


def _parent_of(name: str) -> str | None:
    """Kinematic parent among the labs landmarks, for the viewer's raw-joint overlay."""
    side = "left" if name.startswith("left_") else "right" if name.startswith("right_") else ""
    base = name[len(side) + 1:] if side else name
    p = lambda n: f"{side}_{n}"  # noqa: E731
    fixed = {
        "nose": "neck", "neck": None, HEAD_CENTER: "neck",
        "eye": "nose", "ear": p("eye"), "shoulder": "neck", "acromion": p("shoulder"),
        "elbow": p("shoulder"), "olecranon": p("elbow"), "cubital_fossa": p("elbow"), "wrist": p("elbow"),
        "hip": None, "knee": p("hip"), "ankle": p("knee"), "heel": p("ankle"),
        "big_toe": p("ankle"), "small_toe": p("ankle"),
    }
    if base in fixed:
        return fixed[base]
    for _, finger in FINGERS:   # <finger>_third_joint -> wrist, <finger>2 -> third joint, 3 -> 2, 4 -> 3
        if base == f"{finger}_third_joint":
            return p("wrist")
        for k, parent in (("2", "_third_joint"), ("3", "2"), ("4", "3")):
            if base == finger + k:
                return p(finger + parent)
    return None


def input_landmark_names(labs_names: list[str]) -> dict[str, Any]:
    """``names.input_landmarks`` for the labs landmark set plus the synthetic head centre."""
    names = list(labs_names) + [HEAD_CENTER]
    idx = {n: i for i, n in enumerate(names)}
    named: dict[str, int] = {n: i for i, n in enumerate(names)}
    for side in ("right", "left"):
        # the palm is the mean over the index range hand_first..hand_last (finger joints, no wrist)
        hand = [i for n, i in idx.items() if n.startswith(side + "_") and any(f in n for _, f in FINGERS)]
        if not hand or len(hand) != max(hand) - min(hand) + 1:
            raise ValueError(f"{side} finger landmarks are not contiguous in the labs landmark order")
        named[f"{side}_hand_first"], named[f"{side}_hand_last"] = min(hand), max(hand)
        named[f"{side}_hand_root"] = idx[f"{side}_middle_finger_third_joint"]
        for tip, finger in FINGERS:
            named[f"{side}_{tip}_tip"] = idx[f"{side}_{finger}4"]
    parents = [idx[pn] if (pn := _parent_of(n)) in idx else -1 for n in names]
    return {"count": len(names), "names": names, "named": named, "parents": parents}


def _timing(time_s: list[float], frame_index: list[int], valid: list[bool]) -> dict[str, Any]:
    """Frame-interval statistics over valid frames; gaps are normalised by their frame count."""
    vf = [i for i, v in enumerate(valid) if v]
    dts = []
    monotonic = True
    for a, b in zip(vf, vf[1:]):
        d = (time_s[b] - time_s[a]) / max(1, frame_index[b] - frame_index[a])
        monotonic &= d > 0
        dts.append(d)
    contiguous = all(b == a + 1 for a, b in zip(frame_index, frame_index[1:]))
    if not dts:
        return {"fps_nominal": None, "fps_estimated": None, "dt_mean_s": None, "dt_std_s": None, "dt_min_s": None,
                "dt_max_s": None, "n_dt_outliers": 0, "monotonic": monotonic, "frame_indices_contiguous": contiguous}
    mean = sum(dts) / len(dts)
    std = math.sqrt(sum((d - mean) ** 2 for d in dts) / len(dts))
    s = sorted(dts)
    median = s[len(s) // 2] if len(s) % 2 else 0.5 * (s[len(s) // 2 - 1] + s[len(s) // 2])
    fps = 1.0 / median if median > 0 else None
    nominal = min((c for c in COMMON_FPS if fps and abs(fps - c) / c <= 0.005), key=lambda c: abs(fps - c), default=None)
    return {
        "fps_nominal": nominal, "fps_estimated": _r(fps, 3), "dt_mean_s": _r(mean, 6), "dt_std_s": _r(std, 6),
        "dt_min_s": _r(s[0], 6), "dt_max_s": _r(s[-1], 6),
        "n_dt_outliers": sum(1 for d in dts if median > 0 and abs(d - median) / median > 0.10),
        "monotonic": monotonic, "frame_indices_contiguous": contiguous,
    }


def _gaps(valid: list[bool], fps: float) -> list[dict[str, Any]]:
    gaps, start = [], None
    for i, v in enumerate(valid + [True]):
        if not v and start is None:
            start = i
        elif v and start is not None:
            gaps.append({"start": start, "end": i - 1, "length": i - start,
                         "start_s": _r(start / fps, DEC_S), "end_s": _r((i - 1) / fps, DEC_S)})
            start = None
    return gaps


def load_labs(json_path: Path, landmarks_path: Path | None = None) -> dict[str, Any]:
    """Reads one labs recording and returns it as a kinviz base dataset."""
    t_start = time.perf_counter()
    landmarks_path = landmarks_path or landmarks_path_for(json_path)
    sol, lm = _load(json_path), _load(landmarks_path)
    for path, doc, keys in ((json_path, sol, ("frames", "isb_names")), (landmarks_path, lm, ("frames", "landmark_names"))):
        if not isinstance(doc, dict) or any(k not in doc for k in keys):
            raise ValueError(f"{path}: not an Akina Labs export (missing {', '.join(k for k in keys if k not in doc)})")
    if lm.get("units", "metres") != "metres":
        raise ValueError(f"{landmarks_path}: units {lm.get('units')!r}, expected metres")
    lm_names: list[str] = lm["landmark_names"]
    li = {n: i for i, n in enumerate(lm_names)}
    missing = [n for n in SKELETON_LANDMARKS + ["left_big_toe", "right_big_toe"] if n not in li and n not in SKELETON_SOURCE]
    if missing:
        raise ValueError(f"{landmarks_path}: landmarks missing: {missing}")
    isb_names: list[str] = sol["isb_names"]
    lm_fps = float(lm.get("fps") or 30.0)

    # one row per frame number found in either file; the landmark file usually also has frame 0
    sol_by_frame = {int(f["frame"]): f for f in sol["frames"]}
    lm_by_frame = {int(f["frame"]): f for f in lm["frames"]}
    frame_index = sorted(set(sol_by_frame) | set(lm_by_frame))
    n = len(frame_index)

    def t_of(f: int) -> float:
        s, l_ = sol_by_frame.get(f), lm_by_frame.get(f)
        if s is not None and s.get("timestamp_ms") is not None:
            return float(s["timestamp_ms"]) / 1000.0
        if l_ is not None and l_.get("timestamp_ms") is not None:
            return float(l_["timestamp_ms"]) / 1000.0
        return f / lm_fps

    time_s = [t_of(f) for f in frame_index]
    has_ts = any(sol_by_frame.get(f, {}).get("timestamp_ms") is not None for f in frame_index)

    def positions(f: int) -> list[float] | None:
        l_ = lm_by_frame.get(f)
        pos = l_.get("positions") if l_ is not None and l_.get("valid", True) else None
        return pos if pos is not None and len(pos) == 3 * len(lm_names) and all(v is not None for v in pos) else None

    # ground_y_up -> +Y down / +Z away from camera (180° about X)
    flip = lambda pos, n: (pos[3 * li[n]], -pos[3 * li[n] + 1], -pos[3 * li[n] + 2])  # noqa: E731
    hips = [tuple(0.5 * (a + b) for a, b in zip(flip(pos, "left_hip"), flip(pos, "right_hip")))
            for pos in map(positions, frame_index) if pos is not None]
    origin = tuple(sorted(c)[len(c) // 2] for c in zip(*hips)) if hips else (0.0, 0.0, 0.0)

    valid, ik_ok, skeleton, inputs, body_q = [], [], [], [], []
    isb_cols: dict[str, list[float | None]] = {k: [] for k in isb_names}
    bone_series: dict[str, list[float]] = {name: [] for name, _, _ in BONE_LENGTHS}
    for f in frame_index:
        s, pos = sol_by_frame.get(f), positions(f)
        ok_pos = pos is not None
        ok_sol = s is not None and len(s.get("isb") or []) == len(isb_names)
        valid.append(ok_pos)
        ik_ok.append(ok_pos and ok_sol)
        for k, name in enumerate(isb_names):
            isb_cols[name].append(_r(float(s["isb"][k]), DEC_DEG) if ok_pos and ok_sol and s["isb"][k] is not None else None)
        body_q.append([_r(float(v), DEC_Q) for v in s["q"]] if ok_pos and ok_sol and s.get("q") else None)
        if not ok_pos:
            skeleton.append(None)
            inputs.append(None)
            continue
        p = lambda n: flip(pos, n)  # noqa: E731
        rel = lambda v: tuple(a - b for a, b in zip(v, origin))  # noqa: E731
        mean = lambda names: rel(tuple(sum(c) / len(names) for c in zip(*(p(m) for m in names))))  # noqa: E731
        sk = [mean(SKELETON_SOURCE.get(name, (name,))) for name in SKELETON_LANDMARKS]
        skeleton.append([_r(c, DEC_M) for v in sk for c in v])
        raw = [rel(p(m)) for m in lm_names] + [mean(("left_ear", "right_ear"))]
        inputs.append([_r(c, DEC_M) for v in raw for c in v])
        for name, a, b in BONE_LENGTHS:
            bone_series[name].append(math.dist(p(a), p(b)))

    n_valid = sum(valid)
    timing = _timing(time_s, frame_index, valid)
    fps = timing["fps_nominal"] or timing["fps_estimated"] or lm_fps
    vt = [t for t, v in zip(time_s, valid) if v]
    duration_s = (vt[-1] - vt[0] + 1.0 / fps) if vt else 0.0
    gaps = _gaps(valid, fps)
    lead = next((i for i, v in enumerate(valid) if v), n)
    trail = next((i for i, v in enumerate(reversed(valid)) if v), n) if lead < n else 0
    longest = max((g["length"] for g in gaps), default=0)

    def median(xs: list[float]) -> float | None:
        s = sorted(xs)
        return None if not s else s[len(s) // 2] if len(s) % 2 else 0.5 * (s[len(s) // 2 - 1] + s[len(s) // 2])

    quality = {
        "person_detected": n_valid > 0,
        "n_frames": n, "n_valid": n_valid, "n_invalid": n - n_valid,
        "coverage_pct": round(100.0 * n_valid / n, 2) if n else 0.0,
        "n_ik_ok": sum(ik_ok),
        "n_ik_failed": sum(1 for v, k in zip(valid, ik_ok) if v and not k),
        "ik_failed_frames": [i for i, (v, k) in enumerate(zip(valid, ik_ok)) if v and not k],
        "gaps": gaps, "longest_gap_frames": longest, "longest_gap_s": _r(longest / fps, DEC_S),
        "leading_invalid_frames": lead, "trailing_invalid_frames": trail,
        "out_of_frame": {"margin_px": None, "bbox_edge_frames": [], "bbox_edge_counts": {"top": 0, "bottom": 0, "left": 0, "right": 0},
                         "keypoints_2d_outside_frames": [], "n_keypoints_2d_outside_total": 0},
        "isb_null_counts": {k: sum(1 for v, ok in zip(col, ik_ok) if ok and v is None) for k, col in isb_cols.items()},
        "shoulder_singular_counts": {"right": 0, "left": 0},
        # landmark distances, not solver bone estimates: no convergence to report
        "bone_lengths": {
            "final_m": {name: _r(median(bone_series[name]), DEC_M) for name, _, _ in BONE_LENGTHS},
            "convergence": {"window_frames": CONVERGENCE_WINDOW, "std_last_window_m": {}, "max_abs_change_last_window_m": {}},
            "source": "median landmark distance over valid frames",
        },
        "ik_residual_m": None,
        "timing": timing,
        "kanji_warnings": {"total": None, "frames_with_warnings": [], "messages_by_count": {}},   # not exported
        "runtime": {"total_ms": round((time.perf_counter() - t_start) * 1000.0, 1), "solve_ms_mean": None, "solve_ms_max": None},
    }
    meta = {
        "generated_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "tool": {"name": "kinviz-report", "version": __version__},
        "kanji": {"version": sol.get("kanji_version"), "commit": None, "is_monocular": None},
        "source": {
            "format": "akina-labs",
            "json": json_path.name, "landmarks": landmarks_path.name, "trial_id": json_path.name.removesuffix(".json"),
            "schema_version": sol.get("schema_version"), "landmarks_schema_version": lm.get("schema_version"),
            "mira_version": sol.get("mira_version"), "task_version": sol.get("task_version"),
            "track_id": (sol.get("track") or {}).get("id"),
        },
        "sampling": {"fps": round(fps, 3), "n_frames": n, "duration_s": round(duration_s, DEC_S),
                     "timestamps_source": "timestamps_ms" if has_ts else "assumed_fps"},
        "units": {"length": "m", "angle": "deg", "time": "s", "pixel": "px"},
        "coordinate_frame": {
            "name": "labs_hip_centred",
            "axes": "+X right, +Y down, +Z away from camera (right-handed)",
            "up_axis": "-Y",
            "origin": "median hip centre (mean of left_hip and right_hip) over the valid frames; the body moves as recorded",
            "from_labs": f"labs {lm.get('coordinate_frame', 'ground_y_up')} (x, y, z) -> (x, -y, -z), minus the origin",
            "origin_labs_m": [_r(origin[0], DEC_M), _r(-origin[1], DEC_M), _r(-origin[2], DEC_M)],
            "note": "body_q quaternions are copied unchanged from the labs export (kanji's internal frame)",
        },
    }
    names = {
        "isb_angles": isb_names,
        "isb_angle_units": "deg",
        "body_joints": sol.get("joint_names") or [],
        "body_q_layout": "13 x [w, x, y, z], flat 52",
        "skeleton_landmarks": SKELETON_LANDMARKS,
        "skeleton_bones": [{"name": nm, "from": a, "to": b} for nm, a, b in SKELETON_BONES],
        "bone_lengths": [name for name, _, _ in BONE_LENGTHS],
        "input_landmarks": input_landmark_names(lm_names),
    }
    frames = {
        "frame_index": frame_index,
        "time_s": [_r(t, DEC_S) for t in time_s],
        "valid": valid,
        "ik_ok": ik_ok,
        "isb_deg": isb_cols,
        "body_q": body_q,
        "skeleton_xyz": skeleton,
        "input_xyz": inputs,
    }
    return {"schema_version": SCHEMA_VERSION, "meta": meta, "names": names, "frames": frames, "quality": quality}
