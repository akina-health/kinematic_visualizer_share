"""Chooses the time window to keep per clip.

usage: python3 -I windows.py <det_root> <edges.json> <out.json>

Intrusion (therapist) = a second person box (Apple Vision) OR foreground outside the patient's
area (edges.py) for >= 2 consecutive frames, widened by MARGIN_S. Patient movement = foreground
inside the patient's area above the clip's resting level.

Rules: trim in time only; keep the clean stretch that holds the
whole movement; when the therapist is in frame during the movement, keep the clip (trim only
intrusions before/after the movement) and flag it.
"""
import json
import statistics
import sys
from pathlib import Path

MIN_CONF = 0.5
OTHER_IOU = 0.2
EDGE_FRAC = 0.005    # foreground fraction outside the patient's area
SKIP_START_S = 0.15  # the first frames of a recording are encoder warm-up
MIN_RUN = 2
MARGIN_S = 0.3
MOVE_ABOVE = 0.012   # inner foreground above the resting level (10th percentile)
MOVE_RUN = 3


def iou(a, b):
    ax2, ay2, bx2, by2 = a[0] + a[2], a[1] + a[3], b[0] + b[2], b[1] + b[3]
    iw, ih = max(0, min(ax2, bx2) - max(a[0], b[0])), max(0, min(ay2, by2) - max(a[1], b[1]))
    inter = iw * ih
    return inter / (a[2] * a[3] + b[2] * b[3] - inter + 1e-12)


def runs_of(mask, min_len):
    out, i, n = [], 0, len(mask)
    while i < n:
        if mask[i]:
            j = i
            while j + 1 < n and mask[j + 1]:
                j += 1
            if j - i + 1 >= min_len:
                out.append((i, j))
            i = j + 1
        else:
            i += 1
    return out


def analyse(det, edge):
    frames = det["frames"]
    n = min(len(frames), len(edge["t"]))
    ts = edge["t"][:n]
    end_t = det.get("duration") or ts[-1]
    boxes = [[b for b in f["boxes"] if b[4] >= MIN_CONF] for f in frames[:n]]
    singles = [bs[0] for bs in boxes if len(bs) == 1]
    ref = [statistics.median(b[k] for b in singles) for k in range(4)] if singles else None
    vision = []
    for bs in boxes:
        if not bs or ref is None:
            vision.append(False); continue
        best = max(bs, key=lambda b: iou(b, ref))
        vision.append(any(b is not best and iou(b, best) < OTHER_IOU for b in bs))
    edge_hit = [ts[i] >= SKIP_START_S and edge["frac"][i] > EDGE_FRAC for i in range(n)]
    raw = [vision[i] or edge_hit[i] for i in range(n)]
    intr = runs_of(raw, MIN_RUN)
    bad = [False] * n
    for a, b in intr:
        for k in range(n):
            if ts[a] - MARGIN_S <= ts[k] <= ts[b] + MARGIN_S:
                bad[k] = True
    inner = edge["inner"][:n]
    rest = sorted(inner)[max(0, n // 10)]
    moving_raw = [inner[i] > rest + MOVE_ABOVE and not bad[i] for i in range(n)]
    mruns = runs_of(moving_raw, MOVE_RUN)
    moving = [False] * n
    for a, b in mruns:
        for k in range(a, b + 1):
            moving[k] = True
    t_at = lambda i: ts[i] if i < n else end_t
    res = {
        "duration_s": round(end_t, 3),
        "intrusions_s": [[round(ts[a], 2), round(ts[b], 2)] for a, b in intr],
        "movement_s": [round(ts[mruns[0][0]], 2), round(ts[mruns[-1][1]], 2)] if mruns else None,
        "flags": [],
    }
    if not intr:
        res.update(start_s=0.0, end_s=round(end_t, 3), action="kept whole: no therapist detected")
        return res
    clean = runs_of([not x for x in bad], 1)
    if mruns:
        m0, m1 = mruns[0][0], mruns[-1][1]
        holding = [s for s in clean if s[0] <= m0 and s[1] >= m1]
    else:
        holding = []
    if holding:
        s = holding[0]
        res.update(start_s=round(ts[s[0]], 3), end_s=round(t_at(s[1] + 1), 3), action="trimmed to the clean stretch holding the movement")
        return res
    if not mruns and clean:
        s = max(clean, key=lambda s: t_at(s[1] + 1) - ts[s[0]])
        res.update(start_s=round(ts[s[0]], 3), end_s=round(t_at(s[1] + 1), 3), action="trimmed to the longest clean stretch")
        res["flags"].append("no patient movement detected — review")
        return res
    if not mruns:
        res.update(start_s=0.0, end_s=round(end_t, 3), action="kept whole")
        res["flags"].append("someone else in frame throughout and no patient movement detected — review")
        return res
    # the therapist is in frame during the movement: trim only intrusions outside it
    m0, m1 = mruns[0][0], mruns[-1][1]
    first = 0
    while first < m0 and bad[first]:
        first += 1
    # skip a leading intrusion entirely before the movement
    lead = [s for s in clean if s[1] < m0]
    lead_bad = any(bad[k] for k in range(0, m0))
    if lead_bad:
        last_bad_before = max(k for k in range(0, m0) if bad[k])
        first = last_bad_before + 1
    last = n - 1
    trail_bad = any(bad[k] for k in range(m1 + 1, n))
    if trail_bad:
        last = min(k for k in range(m1 + 1, n) if bad[k]) - 1
    during = [[round(ts[a], 2), round(ts[b], 2)] for a, b in intr if ts[b] + MARGIN_S >= ts[m0] and ts[a] - MARGIN_S <= ts[m1]]
    res.update(start_s=round(ts[first], 3), end_s=round(t_at(last + 1), 3), action="kept the movement; therapist in frame during it")
    res["flags"].append(f"therapist in frame during the movement at {during} s — not cut, review")
    return res


def main():
    det_root, edges, out = Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text()), Path(sys.argv[3])
    result = {}
    for key, e in sorted(edges.items()):
        if "frac" not in e:
            result[key] = {"action": "no patient detected", "flags": ["no patient box"]}
            continue
        p, stem = key.split("/")
        result[key] = analyse(json.loads((det_root / p / f"{stem}.json").read_text()), e)
    out.write_text(json.dumps(result, indent=1))
    for k, r in result.items():
        if r.get("intrusions_s") or r.get("flags"):
            print(f"{k:52s} keep {r['start_s']:6.2f}–{r['end_s']:<6.2f}/{r['duration_s']:<6.2f} move {r['movement_s']} intr {r['intrusions_s']} | {r['action']} {r['flags']}")
    print(f"{sum(1 for r in result.values() if r.get('intrusions_s'))} of {len(result)} clips with an intrusion; {sum(1 for r in result.values() if r.get('flags'))} flagged")


main()
