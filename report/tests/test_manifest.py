import json
from pathlib import Path

import pytest

from kinviz_report.manifest import ER_ALL, ITEMS, parse_stem, scan

PDF_NAMES = [
    "Internal_Rotation_Contralateral_2026-01-14T13-54-08-140Z",
    "Internal_Rotation_Affected_2026-01-14T13-54-17-936Z",
    "Flexion_Contralateral_Passive_2026-01-14T13-46-50-341Z",
    "Flexion_Contralateral_Active_2026-01-14T13-44-35-432Z",
    "Flexion_Affected_Passive_2026-01-14T13-48-06-169Z",
    "Flexion_Affected_Active_2026-01-14T13-45-19-542Z",
    "External_Rotation_Vertex_Side_Contralateral_2026-01-14T13-58-19-853Z",
    "External_Rotation_Vertex_Side_Affected_2026-01-14T13-58-27-800Z",
    "External_Rotation_Vertex_Front_Contralateral_2026-01-14T14-01-03-282Z",
    "External_Rotation_Vertex_Front_Affected_2026-01-14T14-01-13-178Z",
    "External_Rotation_Neck_Side_Contralateral_2026-01-14T13-57-46-163Z",
    "External_Rotation_Neck_Side_Affected_2026-01-14T13-58-01-913Z",
    "External_Rotation_Neck_Front_Contralateral_2026-01-14T13-58-55-586Z",
    "External_Rotation_Neck_Front_Affected_2026-01-14T13-59-04-541Z",
    "Abduction_Contralateral_Passive_2026-01-14T13-52-12-594Z",
    "Abduction_Contralateral_Active_2026-01-14T13-50-05-772Z",
    "Abduction_Affected_Passive_2026-01-14T13-52-58-472Z",
    "Abduction_Affected_Active_2026-01-14T13-50-23-186Z",
]

REAL_NAMES = [
    "10000001_Abduction_Affected_Active_2025-01-15T14-45-41-795Z",
    "10000001_Abduction_Affected_Passive_2025-01-15T14-48-08-378Z",
    "10000001_Abduction_Contralateral_Active_2025-01-15T14-45-13-258Z",
    "10000001_Abduction_Contralateral_Passive_2025-01-15T14-47-34-541Z",
    "10000001_External_Rotation_Affected_2025-01-15T14-53-14-163Z",
    "10000001_External_Rotation_Contralateral_2025-01-15T14-52-14-604Z",
    "10000001_Flexion_Affected_Active_2025-01-15T14-42-39-275Z",
    "10000001_Flexion_Affected_Passive_2025-01-15T14-43-24-355Z",
    "10000001_Flexion_Contralateral_Active_2025-01-15T14-40-27-165Z",
    "10000001_Flexion_Contralateral_Passive_2025-01-15T14-41-30-304Z",
    "10000001_Internal_Rotation_Affected_2025-01-15T14-49-47-673Z",
    "10000001_Internal_Rotation_Contralateral_2025-01-15T14-49-34-262Z",
]


def test_every_protocol_and_recorder_name_is_recognised():
    for stem in PDF_NAMES + REAL_NAMES:
        c = parse_stem(stem)
        assert c.status != "unrecognised", stem
        assert c.movement and c.role and c.timestamp
    assert parse_stem("demo_trial_frontal").status == "unrecognised"


def test_items_follow_movement_variant_and_mode():
    assert parse_stem(REAL_NAMES[0]).items == ["elevation_lateral"]
    assert parse_stem(REAL_NAMES[1]).items == []  # passive
    assert parse_stem(REAL_NAMES[4]).items == ER_ALL  # one clip holds all five ER poses
    assert parse_stem(PDF_NAMES[6]).items == ["er_vertex_back"]
    assert parse_stem(PDF_NAMES[12]).items == ["er_neck_front"]
    assert parse_stem(REAL_NAMES[10]).items == ["internal_rotation"]
    assert sum(v["max"] for v in ITEMS.values()) == 40


def test_real_name_fields():
    c = parse_stem(REAL_NAMES[6])
    assert (c.subject, c.movement, c.role, c.mode) == ("10000001", "Flexion", "Affected", "Active")
    assert c.label == "Flexion · affected · active"


def make_files(root: Path, stem: str, *exts: str) -> None:
    for e in exts:
        root.joinpath(f"{stem}.{e}").write_bytes(b"x")


def test_scan_classifies_ready_missing_skipped(tmp_path):
    make_files(tmp_path, REAL_NAMES[0], "json", "landmarks.json", "mp4")  # ready
    make_files(tmp_path, REAL_NAMES[1], "mp4")  # passive -> skipped
    make_files(tmp_path, REAL_NAMES[4], "json", "webm")  # no landmarks
    make_files(tmp_path, REAL_NAMES[10], "mp4")  # video only
    (tmp_path / "notes.txt").write_text("ignored")

    m = scan(tmp_path)

    by = {c.stem: c for c in m.clips}
    assert m.subject == "10000001"
    assert by[REAL_NAMES[0]].status == "ready"
    assert by[REAL_NAMES[0]].landmarks.name.endswith(".landmarks.json")
    assert by[REAL_NAMES[1]].status == "skipped"
    assert by[REAL_NAMES[4]].status == "missing" and by[REAL_NAMES[4]].reason == "no .landmarks.json"
    assert by[REAL_NAMES[4]].video.suffix == ".webm"
    assert by[REAL_NAMES[10]].status == "missing" and by[REAL_NAMES[10]].reason == "no .json, .landmarks.json"
    assert [c.stem for c in m.ready()] == [REAL_NAMES[0]]
    # order: Flexion, Abduction, External, Internal; affected before contralateral
    assert [c.movement for c in m.clips] == ["Abduction", "Abduction", "External_Rotation", "Internal_Rotation"]


def test_scan_rejects_mixed_subjects_unless_selected(tmp_path):
    make_files(tmp_path, REAL_NAMES[0], "mp4")
    make_files(tmp_path, "999_" + REAL_NAMES[0].split("_", 1)[1], "mp4")
    with pytest.raises(ValueError, match="several subjects"):
        scan(tmp_path)
    m = scan(tmp_path, subject="999")
    assert m.subject == "999" and len(m.clips) == 1


def test_include_passive_marks_passive_missing_instead_of_skipped(tmp_path):
    make_files(tmp_path, REAL_NAMES[1], "mp4")
    m = scan(tmp_path, include_passive=True)
    assert m.clips[0].status == "missing"


SIDE_NAMES = [
    "flex_video_left_20250115T080929_fdc61715",
    "flex_passive_video_right_20250115T080822_a6e623ea",
    "abd_gh_passive_video_left_20250115T080642_7d3a60c2",
    "er_video_right_20250115T081308_178fd203",
    "ir_video_left_20250115T081032_7899cdd5",
    "er0_video_right_20250115T081151_b2d576aa",
    "er0_gh_passive_video_right_20250115T151100_9e876d0c",
]


def recorder_meta(stem: str, patient: int = 1001) -> str:
    item = stem.split("_2026")[0]
    return json.dumps({"file_id": "x", "patient_id": patient, "item_id": item, "kind": "video",
                       "recorded_at": "2025-01-15 08:06:04+00:00", "duration_ms": 1000, "schema": 2})


def test_side_named_recorder_stems():
    by = {s: parse_stem(s) for s in SIDE_NAMES}
    c = by[SIDE_NAMES[0]]
    assert (c.movement, c.role, c.mode, c.items) == ("Flexion", "Left", None, ["elevation_forward"])
    assert c.label == "Flexion · left"
    assert by[SIDE_NAMES[1]].mode == "Passive" and by[SIDE_NAMES[1]].items == []
    assert by[SIDE_NAMES[2]].variant == "Glenohumeral" and by[SIDE_NAMES[2]].items == []
    assert by[SIDE_NAMES[3]].items == ER_ALL and by[SIDE_NAMES[3]].role == "Right"
    assert by[SIDE_NAMES[4]].items == ["internal_rotation"]
    assert by[SIDE_NAMES[5]].movement == "External_Rotation_0" and by[SIDE_NAMES[5]].items == ["er0_rotation"]
    assert by[SIDE_NAMES[6]].mode == "Passive"
    assert parse_stem("xyz_video_left_20250115T080929_fdc61715").status == "unrecognised"


def test_scan_nested_folders_metadata_sidecars_and_overrides(tmp_path):
    root = tmp_path / "p1001"
    rec = root / "s_shoulder_exam" / "r50001"
    labs = rec / "labs"
    labs.mkdir(parents=True)
    (root / "output").mkdir()
    for stem in SIDE_NAMES[:6]:
        (rec / f"{stem}.webm").write_bytes(b"v")
        (rec / f"{stem}.json").write_text(recorder_meta(stem))
    # Labs solutions live in a subfolder because <stem>.json is taken by the recorder metadata
    for stem in (SIDE_NAMES[0], SIDE_NAMES[3], SIDE_NAMES[4]):
        (labs / f"{stem}.json").write_text('{"frames": [], "kanji_version": "0.15.0"}')
        (labs / f"{stem}.landmarks.json").write_text("{}")
    (root / "output" / f"{SIDE_NAMES[0]}.json").write_text("{}")   # ignored
    (root / "kinviz_overrides.json").write_text(json.dumps({
        SIDE_NAMES[3]: {"movement": "Internal_Rotation", "note": "video shows the behind-the-back test"},
        SIDE_NAMES[4]: {"movement": None, "note": "seated clip"},
    }))

    m = scan(root)

    by = {c.stem: c for c in m.clips}
    assert m.subject == "p1001"
    flex = by[SIDE_NAMES[0]]
    assert flex.status == "ready" and flex.json.parent == labs and flex.metadata.parent == rec
    assert flex.recorded_at.startswith("2025-01-15")
    er = by[SIDE_NAMES[3]]
    assert (er.movement, er.items, er.status) == ("Internal_Rotation", ["internal_rotation"], "ready")
    assert er.override.startswith("er → Internal Rotation") and er.label.endswith("reassigned")
    ir = by[SIDE_NAMES[4]]
    assert ir.movement is None and ir.items == [] and ir.status == "ready" and "not scored" in ir.label
    assert by[SIDE_NAMES[5]].status == "missing" and by[SIDE_NAMES[5]].reason == "no .json, .landmarks.json"
    assert by[SIDE_NAMES[1]].status == "skipped"
    assert m.to_dict()["clips"][0]["metadata"] is not None


def test_overrides_naming_unknown_clips_are_rejected(tmp_path):
    (tmp_path / f"{SIDE_NAMES[0]}.webm").write_bytes(b"v")
    (tmp_path / "kinviz_overrides.json").write_text(json.dumps({"nope": {"movement": None}}))
    with pytest.raises(ValueError, match="do not exist"):
        scan(tmp_path)


def test_trimmed_mp4_is_preferred_and_carries_its_crop_entry(tmp_path):
    stem = SIDE_NAMES[0]
    for ext in ("webm", "mp4"):
        (tmp_path / f"{stem}.{ext}").write_bytes(b"v")
    (tmp_path / f"{stem}.json").write_text(recorder_meta(stem))
    (tmp_path / "kinviz_crops.json").write_text(json.dumps({"_about": "x", "clips": {
        stem: {"start_s": 2.5, "end_s": 9.0, "source_duration_s": 10.0, "trimmed": True, "flag": "therapist at 5 s"}}}))
    m = scan(tmp_path)
    assert [c.stem for c in m.clips] == [stem]   # the crop log is not a clip
    c = m.clips[0]
    assert c.video.suffix == ".mp4" and c.trim["start_s"] == 2.5 and c.trim["flag"].startswith("therapist")
