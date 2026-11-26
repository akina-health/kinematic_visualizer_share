from kinviz_report.checks import FAIL, INFO, PASS, WARN, median_bbox_height, run_checks, tracking_size_check


def dataset(**quality):
    q = {
        "person_detected": True,
        "n_frames": 251,
        "n_valid": 250,
        "coverage_pct": 99.6,
        "gaps": [{"start": 0, "end": 0, "length": 1}],
        "longest_gap_frames": 1,
        "leading_invalid_frames": 1,
        "trailing_invalid_frames": 0,
        "n_ik_ok": 250,
        "n_ik_failed": 0,
        "ik_residual_m": {"trial_mean": 0.024},
        "bone_lengths": {"convergence": {"window_frames": 30, "std_last_window_m": {"femur": 0.0001}}},
        "kanji_warnings": {"total": 0},
        "out_of_frame": {"bbox_edge_frames": [179], "bbox_edge_counts": {"top": 1}, "keypoints_2d_outside_frames": []},
        "timing": {"monotonic": True, "dt_std_s": 0.0, "fps_estimated": 30.0},
    }
    q.update(quality)
    return {
        "meta": {"sampling": {"fps": 30.0, "duration_s": 8.3333}, "image": {"width": 1920, "height": 1080}},
        "quality": q,
    }


def by_id(checks):
    return {c.id: c for c in checks}


def test_good_trial_passes_core_checks():
    checks = by_id(run_checks(dataset(), None))

    assert checks["person"].level == PASS
    assert checks["coverage"].level == PASS
    assert checks["gaps"].level == INFO  # edge frame only
    assert checks["ik"].level == PASS
    assert checks["residual"].level == PASS
    assert checks["oof"].level == INFO


def test_coverage_and_gap_thresholds():
    checks = by_id(
        run_checks(
            dataset(coverage_pct=70.0, gaps=[{"start": 10, "end": 19, "length": 10}], longest_gap_frames=10),
            None,
        )
    )

    assert checks["coverage"].level == FAIL
    assert checks["gaps"].level == WARN


def test_video_duration_and_fps_cross_checks():
    video = {"available": True, "duration_s": 8.38, "fps": 50.0, "width": 1920, "height": 1080}

    checks = by_id(run_checks(dataset(), video))

    assert checks["duration"].level == WARN  # 47 ms off: more than a frame, less than 200 ms
    assert checks["fps"].level == INFO
    assert "resolution" not in checks


def test_no_person_fails():
    checks = by_id(run_checks(dataset(person_detected=False, n_valid=0, coverage_pct=0.0), None))

    assert checks["person"].level == FAIL


def test_bbox_jumps_flag_person_switch():
    frames = {"bbox_xyxy": [[100, 100, 300, 500]] * 5 + [[600, 100, 800, 500]] * 5 + [None] + [[600, 100, 800, 500]] * 3}
    d = dataset()
    d["frames"] = frames

    checks = by_id(run_checks(d, None))

    assert checks["person_switch"].level == WARN
    assert "frame(s): 5" in checks["person_switch"].message


def test_smooth_bbox_passes_person_switch():
    d = dataset()
    d["frames"] = {"bbox_xyxy": [[100 + i, 100, 300 + i, 500] for i in range(20)]}

    checks = by_id(run_checks(d, None))

    assert checks["person_switch"].level == PASS


def test_duration_check_uses_the_full_frame_span_not_only_valid_frames():
    d = dataset()
    d["frames"] = {"time_s": [i / 30.0 for i in range(300)]}   # 10 s of frames, 2.5 s of them invalid
    d["meta"]["sampling"]["duration_s"] = 7.5
    video = {"available": True, "duration_s": 10.0, "fps": 30.0, "width": 1920, "height": 1080}

    checks = by_id(run_checks(d, video))

    assert checks["duration"].level == PASS


def test_tracking_size_check_flags_small_tracked_objects():
    assert median_bbox_height({"frames": {"bbox_xyxy": [[0, 0, 10, 500], None, [0, 0, 10, 340], [0, 0, 10, 345]]}}) == 345
    assert median_bbox_height({"frames": {}}) is None
    assert tracking_size_check(340, 520).level == WARN
    assert tracking_size_check(500, 520).level == PASS
    assert tracking_size_check(None, 520) is None
