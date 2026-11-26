import json
from pathlib import Path

import pytest

from kinviz_report.build import BuildOptions, TrialInput, build_report
from kinviz_report.labs import SKELETON_LANDMARKS, load_labs

LABS_NAMES = (
    ["nose", "left_eye", "right_eye", "left_ear", "right_ear", "left_shoulder", "right_shoulder", "left_elbow",
     "right_elbow", "left_hip", "right_hip", "left_knee", "right_knee", "left_ankle", "right_ankle", "left_big_toe",
     "left_small_toe", "left_heel", "right_big_toe", "right_small_toe", "right_heel"]
    + [f"right_{f}{k}" for f in ("thumb", "forefinger", "middle_finger", "ring_finger", "pinky_finger") for k in ("4", "3", "2", "_third_joint")]
    + ["right_wrist"]
    + [f"left_{f}{k}" for f in ("thumb", "forefinger", "middle_finger", "ring_finger", "pinky_finger") for k in ("4", "3", "2", "_third_joint")]
    + ["left_wrist", "left_olecranon", "right_olecranon", "left_cubital_fossa", "right_cubital_fossa",
       "left_acromion", "right_acromion", "neck"]
)
ISB = ["thorax_lateral_bend", "right_shoulder_elevation", "left_shoulder_elevation"]


def pose(dy: float) -> list[float]:
    """A standing figure in the labs frame (Y up, metres), lifted by ``dy``."""
    base = {"left_hip": (0.1, 1.0, 0.0), "right_hip": (-0.1, 1.0, 0.0), "left_shoulder": (0.2, 1.5, 0.0),
            "right_shoulder": (-0.2, 1.5, 0.0), "left_ear": (0.07, 1.7, 0.0), "right_ear": (-0.07, 1.7, 0.0)}
    out = []
    for i, n in enumerate(LABS_NAMES):
        x, y, z = base.get(n, (0.01 * i, 0.02 * i, 0.03))
        out += [x, y + dy, z]
    return out


def write_export(folder: Path, stem: str = "t", n: int = 6) -> Path:
    sol = {
        "schema_version": 1, "kanji_version": "0.15.0", "mira_version": "0.11.0", "task_version": "0.1.0",
        "track": {"id": 1, "frames_solved": n - 1}, "isb_names": ISB, "joint_names": ["hips"],
        "frames": [{"frame": f, "timestamp_ms": f * 1000 / 30, "isb": [1.0, 10.0 * f, 5.0], "q": [1.0, 0.0, 0.0, 0.0]} for f in range(1, n)],
    }
    lm = {
        "schema_version": 1, "coordinate_frame": "ground_y_up", "units": "metres", "landmark_names": LABS_NAMES, "fps": 30,
        "frames": [{"frame": 0, "timestamp_ms": 0, "valid": False, "positions": None}]
        + [{"frame": f, "timestamp_ms": round(f * 1000 / 30), "valid": True, "positions": pose(0.01 * f)} for f in range(1, n)],
    }
    (folder / f"{stem}.json").write_text(json.dumps(sol))
    (folder / f"{stem}.landmarks.json").write_text(json.dumps(lm))
    return folder / f"{stem}.json"


def test_frames_join_on_frame_number_and_keep_the_labs_angles(tmp_path):
    d = load_labs(write_export(tmp_path))
    f, q = d["frames"], d["quality"]

    assert f["frame_index"] == [0, 1, 2, 3, 4, 5]
    assert f["valid"] == [False, True, True, True, True, True]
    assert f["time_s"][1] == pytest.approx(1 / 30, abs=1e-4)
    assert f["isb_deg"]["right_shoulder_elevation"] == [None, 10.0, 20.0, 30.0, 40.0, 50.0]
    assert f["body_q"][0] is None and f["body_q"][1] == [1.0, 0.0, 0.0, 0.0]
    assert (q["n_frames"], q["n_valid"], q["n_ik_ok"], q["leading_invalid_frames"]) == (6, 5, 5, 1)
    assert q["gaps"] == [{"start": 0, "end": 0, "length": 1, "start_s": 0.0, "end_s": 0.0}]
    assert q["timing"]["fps_nominal"] == 30.0 and q["timing"]["monotonic"]
    assert d["meta"]["sampling"]["fps"] == 30.0


def test_landmarks_are_turned_y_down_and_centred_on_the_median_hip(tmp_path):
    d = load_labs(write_export(tmp_path))
    sk = d["frames"]["skeleton_xyz"]
    at = lambda f, name: sk[f][3 * SKELETON_LANDMARKS.index(name):3 * SKELETON_LANDMARKS.index(name) + 3]  # noqa: E731

    # median frame (3) has its hip centre at the origin; frame 5 is lifted 2 cm, i.e. -Y
    assert at(3, "sacroiliac_joint") == [0.0, 0.0, 0.0]
    assert at(5, "sacroiliac_joint") == pytest.approx([0.0, -0.02, 0.0])
    assert at(3, "suprasternal_notch") == pytest.approx([0.0, -0.5, 0.0])   # shoulder midpoint, above = -Y
    assert at(3, "right_shoulder") == pytest.approx([-0.2, -0.5, 0.0])
    assert sk[0] is None


def test_input_landmarks_name_hands_tips_and_the_head_centre(tmp_path):
    d = load_labs(write_export(tmp_path))
    il = d["names"]["input_landmarks"]
    named, names = il["named"], il["names"]

    assert il["count"] == len(LABS_NAMES) + 1 == len(d["frames"]["input_xyz"][1]) // 3
    assert (named["right_hand_first"], named["right_hand_last"]) == (21, 40)
    assert (named["left_hand_first"], named["left_hand_last"]) == (42, 61)
    assert names[named["right_index_tip"]] == "right_forefinger4"
    assert names[named["left_little_tip"]] == "left_pinky_finger4"
    hc = named["head_center"]
    assert d["frames"]["input_xyz"][3][3 * hc:3 * hc + 3] == pytest.approx([0.0, -0.7, 0.0])   # mid-ears
    assert names[il["parents"][named["right_index_tip"]]] == "right_forefinger3"
    assert names[il["parents"][names.index("right_forefinger_third_joint")]] == "right_wrist"


def test_missing_landmark_or_wrong_file_is_rejected(tmp_path):
    p = write_export(tmp_path)
    lm = json.loads((tmp_path / "t.landmarks.json").read_text())
    lm["landmark_names"] = [n for n in lm["landmark_names"] if n != "right_elbow"]
    (tmp_path / "t.landmarks.json").write_text(json.dumps(lm))
    with pytest.raises(ValueError, match="right_elbow"):
        load_labs(p)
    (tmp_path / "t.landmarks.json").write_text("{}")
    with pytest.raises(ValueError, match="not an Akina Labs export"):
        load_labs(p)


def test_report_builds_from_a_labs_export(tmp_path):
    p = write_export(tmp_path)
    out = tmp_path / "r.html"
    build_report(BuildOptions(trials=[TrialInput(stem="t", json_path=p, landmarks_path=tmp_path / "t.landmarks.json")], out_path=out))

    html = out.read_text()
    assert '"format":"akina-labs"' in html
    assert "glb-b64" not in html
