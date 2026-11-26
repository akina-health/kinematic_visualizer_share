from pathlib import Path

import pytest

from kinviz_report.__main__ import parse_args


def touch(tmp_path: Path, *names: str) -> list[str]:
    out = []
    for n in names:
        p = tmp_path / n
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")
        out.append(str(p))
    return out


def test_single_trial_mode(tmp_path):
    j, lm, v = touch(tmp_path, "t.json", "t.landmarks.json", "t.mp4")

    opts = parse_args(["--json", j, "--video", v, "--out", str(tmp_path / "r.html")])

    assert len(opts.trials) == 1
    assert opts.trials[0].stem == "t"
    assert opts.trials[0].landmarks_path == Path(lm), "landmarks default to <stem>.landmarks.json"
    assert opts.trials[0].video_path == Path(v)
    assert opts.manifest is None


def test_single_trial_requires_json_landmarks_out(tmp_path):
    (j,) = touch(tmp_path, "t.json")
    with pytest.raises(SystemExit):
        parse_args(["--json", j, "--out", "r.html"])   # no t.landmarks.json
    touch(tmp_path, "t.landmarks.json")
    with pytest.raises(SystemExit):
        parse_args(["--json", j])


STEM = "10000001_Flexion_Affected_Active_2025-01-15T14-42-39-275Z"
STEM2 = "10000001_Abduction_Contralateral_Active_2025-01-15T14-45-13-258Z"


def test_subject_mode_collects_ready_clips_and_defaults_output(tmp_path):
    touch(tmp_path, f"{STEM}.json", f"{STEM}.landmarks.json", f"{STEM}.mp4")
    touch(tmp_path, f"{STEM2}.json", f"{STEM2}.mp4")  # no landmarks

    opts = parse_args(["--subject-dir", str(tmp_path), "--transcode-video"])

    assert [t.stem for t in opts.trials] == [STEM]
    assert opts.trials[0].clip["items"] == ["elevation_forward"]
    assert opts.out_path == tmp_path / "out" / "10000001.constant.html"
    assert opts.manifest is not None
    assert [c.status for c in opts.manifest.clips] == ["ready", "missing"]
    assert opts.transcode_video


def test_subject_mode_without_any_ready_clip_errors(tmp_path):
    touch(tmp_path, f"{STEM}.mp4")
    with pytest.raises(SystemExit):
        parse_args(["--subject-dir", str(tmp_path)])


def test_subject_and_single_flags_are_exclusive(tmp_path):
    (j,) = touch(tmp_path, "t.json")
    with pytest.raises(SystemExit):
        parse_args(["--subject-dir", str(tmp_path), "--json", j])

