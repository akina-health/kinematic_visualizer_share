"""Encodes the trimmed mp4s and the crop log per recording folder (into a staging root)."""
import json, subprocess, sys
from pathlib import Path

data, stage, crop = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
dec = json.loads((crop / "decisions.json").read_text())
logs = {}
for src in sorted(data.glob("p*/s_shoulder_exam/*/*_video_*.webm")):
    stem = src.stem
    if "passive" in stem:
        continue
    patient = src.parts[len(data.parts)]
    rel = src.parent.relative_to(data)
    meta = json.loads(src.with_suffix(".json").read_text())
    dur = meta["duration_ms"] / 1000
    d = dec.get(f"{patient}/{stem}", {})
    start, end = d.get("start_s", 0.0), d.get("end_s")
    out = stage / rel / f"{stem}.mp4"
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(src), "-ss", f"{start:.3f}"]
    if end is not None:
        cmd += ["-to", f"{end:.3f}"]
    cmd += ["-an", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", "-movflags", "+faststart", str(out)]
    subprocess.run(cmd, check=True)
    got = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(out)], capture_output=True, text=True).stdout)
    trimmed = start > 0 or end is not None
    entry = {
        "source": src.name,
        "source_duration_s": round(dur, 3),
        "start_s": round(start, 3),
        "end_s": round(end if end is not None else dur, 3),
        "duration_s": round(got, 3),
        "trimmed": trimmed,
    }
    if d.get("note"): entry["note"] = d["note"]
    if d.get("flag"): entry["flag"] = d["flag"]
    logs.setdefault(rel, {})[stem] = entry
    print(f"{patient:6s} {stem:48s} {start:6.2f}–{entry['end_s']:<6.2f} -> {got:6.2f} s{'  TRIM' if trimmed else ''}{'  FLAG' if d.get('flag') else ''}")
for rel, entries in logs.items():
    doc = {
        "_about": "Trimmed mp4 copies of the active and er0 recordings (H.264, original resolution and frame timing, audio dropped). "
                  "start_s/end_s are positions in the source webm; t = 0 in the mp4 is start_s in the webm. Clips are trimmed only where the "
                  "therapist is in frame before or after the movement; a therapist in frame during the movement is not cut but flagged. "
                  "Detection: Apple Vision person boxes + foreground outside the patient's area, reviewed by eye.",
        "clips": entries,
    }
    (stage / rel / "kinviz_crops.json").write_text(json.dumps(doc, indent=1, ensure_ascii=False))
