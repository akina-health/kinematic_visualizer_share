"""Foreground outside the patient's area, per frame (catches a hand or arm reaching in).

usage: python3 -I edges.py <full_mp4_root> <det_root> <out.json>
The camera is static, so the per-pixel median over the clip is the empty room plus the
seated/standing patient; pixels far from it outside the union of the patient's boxes (Vision
human rectangles, slightly expanded) are someone else or something moving in.
"""
import json
import statistics
import subprocess
import sys
from pathlib import Path

W, H = 128, 90
THR = 28            # grey-level difference from the background
PAD = 0.04          # expand the patient's union box by this (normalised)


def frames_of(mp4):
    raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(mp4), "-vf", f"scale={W}:{H}", "-f", "rawvideo", "-pix_fmt", "gray", "-fps_mode", "passthrough", "-"],
                         capture_output=True, check=True).stdout
    n = len(raw) // (W * H)
    return [raw[i * W * H:(i + 1) * W * H] for i in range(n)]


def main():
    full, det, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    res = {}
    for mp4 in sorted(full.glob("*/*.mp4")):
        key = f"{mp4.parent.name}/{mp4.stem}"
        d = json.loads((det / mp4.parent.name / (mp4.stem + ".json")).read_text())
        ts = [f["t"] for f in d["frames"]]
        frs = frames_of(mp4)
        n = min(len(frs), len(ts))
        # patient area: union of the boxes that overlap the median single box
        singles = [f["boxes"][0] for f in d["frames"] if len(f["boxes"]) == 1 and f["boxes"][0][4] >= 0.5]
        if not singles:
            res[key] = {"error": "no patient box"}
            continue
        ref = [statistics.median(b[k] for b in singles) for k in range(4)]
        cx = ref[0] + ref[2] / 2
        x0, y0, x1, y1 = ref[0], ref[1], ref[0] + ref[2], ref[1] + ref[3]
        for f in d["frames"]:
            for b in f["boxes"]:
                if b[4] >= 0.5 and b[0] <= cx <= b[0] + b[2]:      # a box through the patient's centre line
                    x0, y0, x1, y1 = min(x0, b[0]), min(y0, b[1]), max(x1, b[0] + b[2]), max(y1, b[1] + b[3])
        x0, y0, x1, y1 = max(0, x0 - PAD), max(0, y0 - PAD), min(1, x1 + PAD), min(1, y1 + PAD)
        inside = bytearray(W * H)
        for y in range(H):
            for x in range(W):
                if x0 * W <= x <= x1 * W and y0 * H <= y <= y1 * H:
                    inside[y * W + x] = 1
        n_out = W * H - sum(inside)
        step = max(1, n // 60)   # background from up to 60 frames
        sample = frs[:n:step]
        bg = bytes(int(statistics.median(s[p] for s in sample)) for p in range(W * H))
        frac, inner = [], []
        for i in range(n):
            f = frs[i]
            # global brightness drift (auto exposure) is removed via the median difference
            diffs = [f[p] - bg[p] for p in range(0, W * H, 7)]
            off = statistics.median(diffs)
            cnt = cin = 0
            for p in range(W * H):
                if abs(f[p] - bg[p] - off) > THR:
                    if inside[p]: cin += 1
                    else: cnt += 1
            frac.append(round(cnt / max(1, n_out), 4))
            inner.append(round(cin / max(1, W * H - n_out), 4))
        res[key] = {"t": ts[:n], "frac": frac, "inner": inner, "patient_box": [round(v, 3) for v in (x0, y0, x1, y1)]}
        peak = max(frac) if frac else 0
        print(f"{key:55s} peak {peak:.3f} frames>0.5% {sum(1 for v in frac if v > 0.005)}", flush=True)
    out.write_text(json.dumps(res))


main()
