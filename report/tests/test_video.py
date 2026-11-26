import json
from pathlib import Path

from kinviz_report.video import parse_ffprobe, probe

FIXTURE = Path(__file__).parent / "fixtures" / "ffprobe_sample.json"


def test_parse_ffprobe_sample():
    info = parse_ffprobe(json.loads(FIXTURE.read_text()), path="x.mp4", size_bytes=5789544)

    assert info.available
    assert info.codec == "h264"
    assert (info.width, info.height) == (1920, 1080)
    assert info.fps == 50.0
    assert info.n_frames == 419
    assert abs(info.duration_s - 8.38) < 1e-6
    assert not info.has_audio


def test_parse_ffprobe_without_video_stream():
    info = parse_ffprobe({"streams": [{"codec_type": "audio"}], "format": {}})

    assert not info.available
    assert "no video stream" in info.reason


def test_parse_ffprobe_derives_frame_count_when_missing():
    payload = {
        "streams": [{"codec_type": "video", "codec_name": "vp9", "r_frame_rate": "30/1", "duration": "2.0"}],
        "format": {},
    }

    info = parse_ffprobe(payload)

    assert info.n_frames == 60


def test_probe_reports_missing_ffprobe(tmp_path):
    video = tmp_path / "v.mp4"
    video.write_bytes(b"\0" * 10)

    info = probe(video, ffprobe="/nonexistent/ffprobe")

    assert not info.available
    assert info.size_bytes == 10
    assert "ffprobe failed" in info.reason
