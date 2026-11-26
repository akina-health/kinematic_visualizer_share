# kinematic_visualizer

Turns Akina Labs captures of one subject into an offline HTML dashboard with the
range-of-motion (ROM) component of the Constant-Murley shoulder score: one report with the score
table, processing status per clip, the source video side by side with the animated 3-D joint
centres, and the per-clip signals the score was derived from.

```
<clip>.json            ──┐
<clip>.landmarks.json  ──┼──▶  kinviz-report (Python)  ──▶  <subject>.constant.html
<clip>.mp4             ──┘        (all clips of the subject)
```

The HTML opens by double-click in any modern browser, works offline, makes no network requests,
and embeds the videos, three.js and uPlot.

## 1. One-time setup

```sh
git clone <repository-url>
cd kinematic_visualizer

# Python >= 3.12 + uv; uv installs nothing else, the report has no runtime deps
curl -LsSf https://astral.sh/uv/install.sh | sh
```

Optional tools: `ffprobe`/`ffmpeg` (Homebrew `ffmpeg`) for video metadata, duration cross-checks
and the default video transcode; `node` for the tests; Google Chrome for the headless end-to-end test.

## 2. Inputs: one folder per subject

The clinic's recorder names every clip

```
<subjectId>_<Movement>_<Affected|Contralateral>[_<Active|Passive>]_<ISO timestamp>.<mp4|webm>
10000001_Flexion_Affected_Active_2025-01-15T14-42-39-275Z.mp4
10000001_External_Rotation_Contralateral_2025-01-15T14-52-14-604Z.mp4
```

and the Akina Labs export adds `<clip>.json` and `<clip>.landmarks.json` with the same stem. Per clip:

| File | What the pipeline needs from it |
|---|---|
| `<clip>.json` | kanji solution per `frame`: `isb` (21 ISB angles, degrees, order in `isb_names`), `q` (13 body quaternions), `timestamp_ms`; `kanji_version`, `mira_version`, `task_version` |
| `<clip>.landmarks.json` | 70 named 3-D landmarks per `frame` (`landmark_names`, `positions` flat xyz, `valid`), `coordinate_frame` `ground_y_up`, `units` metres, `fps` |
| `<clip>.mp4` / `.webm` | the recording the export was computed from; any codec browsers play; transcoded to 540p H.264 by default |

Which clip feeds which score item (`report/src/kinviz_report/manifest.py`):

| Movement | Camera | Score item(s) |
|---|---|---|
| `Flexion` (active) | side view, seated | forward elevation, 10 pts |
| `Abduction` (active) | front view, seated | lateral elevation, 10 pts |
| `External_Rotation` | front view, seated | one clip with five poses in sequence: hand behind head elbow back / forward, hand on head elbow back / forward, full elevation — 2 pts each |
| `Internal_Rotation` | filmed from behind, standing | level reached behind the back, 0–10 pts |
| `*_Passive` | — | skipped (not part of the Constant score); `--include-passive` embeds them unscored |

`Affected`/`Contralateral` are roles, not sides: the tested arm is detected from the data and the
dashboard states which arm each role resolved to.

**Shoulder-exam recorder (November 2026).** The newer recorder keeps one folder per patient
(`p<id>/s_shoulder_exam/r<response>/`) and names clips by side:

```
<item>[_gh][_passive]_video_<left|right>_<YYYYMMDDTHHMMSS>_<hash>.webm   + <stem>.json (recorder metadata)
flex_video_left_20250115T080929_fdc61715.webm
```

| Item | Movement | Score item(s) |
|---|---|---|
| `flex`, `abd`, `er`, `ir` | as above | as above |
| `er0` | external rotation at 0° abduction, seated, front view | **extra, not scored**: ER / IR / arc with the forearm as pointer |
| `*_passive`, `*_gh_passive` | — | skipped |

The dashboard then has **Right** and **Left** columns instead of Affected / Contralateral, and the
arm named in the file is the one scored (the data only cross-checks it; a contradicting clip is
flagged). The recorder's `<stem>.json` holds metadata only (told apart by content), so put the
Akina Labs `<stem>.json` + `<stem>.landmarks.json` in **any subfolder** of the patient folder, e.g.
`r50001/labs/`. Folders named `out`, `output` or `originals` are ignored.

**Mislabelled clips.** A `kinviz_overrides.json` in the patient folder reassigns clips whose label
does not match the video; the reassignment is shown in the score table and the recordings table:

```json
{"er_video_left_20250115T081253_28d47994": {"movement": "Internal_Rotation", "note": "video shows the behind-the-back test"},
 "ir_video_left_20250116T113456_95a99749": {"movement": null, "note": "ER sequence recorded under the ir label"}}
```

`movement` is one of `Flexion`, `Abduction`, `External_Rotation`, `Internal_Rotation`,
`External_Rotation_0`, or `null` (embedded, not scored).

**Trimmed copies.** When a recording folder holds `<stem>.mp4` next to `<stem>.webm`, the mp4 is
used. A `kinviz_crops.json` there records each mp4's window in the webm and whether the therapist
was in frame during the movement (shown as ⚠ on the item); see `scripts/trim/README.md`. Akina
Labs exports must be computed from the same mp4. Any item whose clip lacks one of the three files
is shown as **not available** and excluded from the total — it never counts as 0.

## 3. Run on real inputs

```sh
make subject DATA=/path/to/10000001
# -> /path/to/10000001/out/10000001.constant.html
```

For a batch of shoulder-exam patients:

```sh
for p in "$DATA_ROOT"/p*/; do sh scripts/subject.sh "$p" "$p/output"; done
# -> <patient>/output/<patient>.constant.html
```

Paths with spaces are fine as long as you quote them. `make subject` calls
`scripts/subject.sh <data-dir> [out-dir]`; you can call the script directly and append
`kinviz-report` flags (e.g. `--include-passive`, `--subject 10000001` when a folder holds several
subjects; `NO_TRANSCODE=1` embeds the original videos). Without the script:

```sh
cd report
uv run kinviz-report --subject-dir /path/to/10000001 --transcode-video
#    useful flags: --out FILE, --out-dir DIR, --subject ID, --include-passive, --video-height 540 --video-crf 28
```

The classic single-trial report still exists:
`uv run kinviz-report --json X.json [--landmarks X.landmarks.json] --video X.mp4 --out X.html`.

`kinviz-report` exits non-zero when no clip is complete, for a missing file or an export it
cannot read.

## 4. Reading the dashboard

1. **Constant score · range of motion**: totals per side (affected / contralateral, with the arm
   each resolved to), then one row per component and item with points, the measured value, warnings
   (⚠, affect the status) and notes (ⓘ, informational). Clicking a value opens the clip at the scored
   moment. Items without a complete recording read *n/a* with the reason.
2. **Processing status** (collapsed): the recordings table (every file found, its status and what it
   feeds), then the selected clip's checks, metadata, frame timeline and quality numbers.
3. **Source video & 3D animation**: the selected clip (dropdown, `N`/`P` keys) and its 3-D joint
   centres (raw landmarks with `R`), driven by one clock.
4. **Clip results**: the label strip (detected external-rotation pose, hand behind the back), the
   signals the score was derived from, and a summary table. Clicking a chart, strip or value seeks.

## 5. How the score is computed

`report/src/kinviz_report/template/metrics.js` is the output layer; every threshold is a constant
at the top of the file (`T`).

* **Forward / lateral elevation**: the 3-D shoulder→wrist angle against gravity, median-filtered
  and *held* for 0.3 s; banded 0–30° 0, 31–60° 2, 61–90° 4, 91–120° 6, 121–150° 8, >150° 10. The ISB
  humerothoracic angle is shown alongside; a plane of elevation off by more than 45° is flagged.
  (The code still scores the in-image humerus angle when a dataset carries 2-D keypoints; Akina
  Labs exports do not.)
* **External rotation**: per frame, the palm centre (mean of the 20 finger landmarks) is placed
  around the head centre (midpoint of the ears) (angle θ, 0 = straight above, negative = behind), the elbow azimuth
  (0 = lateral, 90 = forward) tells elbow back from forward, and humerus ≥ 140° with a straight elbow
  is full elevation. Labels are majority-filtered and a pose counts when held ≥ 0.5 s.
* **Internal rotation**: while the elbow is behind the trunk plane and the palm near the midline,
  the highest fingertip's height as a fraction of trunk length (hip-centre 0 … shoulder-centre 1)
  maps to buttock (2), lumbosacral (4), L3 (6), T12 (8), T7 / interscapular (10); never behind the
  back → lateral thigh (0).
* **External rotation at 0° abduction** (extra, `er0` clips, not in the 40 points): the forearm
  (elbow→wrist) against the trunk's anterior axis, both projected onto the plane perpendicular to the
  humerus (0° = forearm forward, + = external); only while the elbow is flexed ≥ 20° and the humerus
  elevated ≤ 45°; maxima held 0.3 s. Thresholds in `T.er0` are provisional.
* **Arm never raised**: an elevation or external-rotation clip in which neither arm gets above
  45° (p95) is still scored as measured (usually 0) and flagged ⚠ for review — a severely restricted
  shoulder and a tracking failure look the same in the data, so check the video. Only a tracked
  person far smaller than the subject's usual size makes an item *not available*.
* **Tested arm**: for side-named clips the arm in the file name. Otherwise the side with the larger sustained elevation (or hand height). Ambiguous
  frontal clips take the arm the other clips of the same role agree on, and a subject-level check
  flags inconsistent roles.

## 6. Tests

```sh
make test     # pytest, node --test
make e2e      # builds the dashboard and opens it in headless Chrome, checks for errors, saves a screenshot
make vendor   # rebuild the vendored three.js / uPlot bundles (pins in report/vendor/package.json)
```

The JS tests pose a synthetic stick figure (hand on head, behind the head, behind the back at known
heights), with and without 2-D keypoints.

## Layout

| Path | What |
|---|---|
| `report/` | Python package **kinviz-report**: manifest + Akina Labs export + video → HTML |
| `report/src/kinviz_report/labs.py` | Akina Labs export → base dataset |
| `report/src/kinviz_report/manifest.py` | file name → clip → score items |
| `report/src/kinviz_report/template/metrics.js` | the output layer (Constant score) |
| `report/src/kinviz_report/template/ui.js` | browser UI pieces (playback clock, overlays, charts) used by app.js |
| `scripts/subject.sh` | report for one subject folder |
| `sample_data/` | subject recordings (patient data, git-ignored); outputs go to `sample_data/out/` |

## Data contract (`schema_version` 1.x)

`labs.py` turns each clip into one base dataset, which `helpers.js` / `metrics.js` read. Column
arrays have one entry per frame (the union of the frame numbers in both files); per-frame geometric
blobs are flat number arrays or `null` for frames without a pose. No `NaN` anywhere.

* `meta` — generator, kanji / mira / task versions, source files, sampling (fps, n_frames,
  duration), units (m, deg, s, px), `coordinate_frame` (+X right, +Y down, +Z away from camera,
  origin at the recording's median hip centre).
* `names` — `isb_angles[21]`, `body_joints[13]`, `skeleton_landmarks[19]` (kanji's order),
  `skeleton_bones[{name,from,to}]`, `bone_lengths[10]`, `input_landmarks` (the 70 labs landmarks +
  `head_center`; named indices incl. hands `right 21–40` / `left 42–61`, fingertips; parents).
* `frames` — `frame_index`, `time_s`, `valid`, `ik_ok`, `isb_deg{name:[…]}` (degrees),
  `body_q` (13×wxyz), `skeleton_xyz` (19×xyz), `input_xyz` (71×xyz).
* `quality` — coverage, gaps, frames without angles, unobserved angles, bone lengths (median
  landmark distances), timing/jitter, runtime.

The report embeds `{report: {title, subject, manifest, checks…}, trials: [{stem, clip, checks,
video, dataset}]}` plus one base64 video block per trial.

## Notes on the data

* Labs landmarks come in a ground-aligned Y-up frame; `labs.py` turns them Y-down (180° about X)
  and the viewer turns them back. The body moves as recorded (no per-frame root).
* The skeleton's sacroiliac joint and suprasternal notch are the hip and shoulder midpoints, the
  head centre the ear midpoint, as in kanji's SAM 3D mapping.
* There are no 2-D keypoints, bounding boxes or meshes: the 2-D keypoint toggle is disabled, the
  bounding-box checks (image edge, tracked-person switch and size) never fire, and there is no mesh.
* Videos may be variable-frame-rate conversions from webm; synchronisation is time-based.

## License

MIT — see [LICENSE](LICENSE). The software is provided "as is", without warranty of any kind,
and the authors and copyright holders accept no liability arising from its use.

This is research software. It is not a medical device and its output is not intended for
diagnosis, treatment or other clinical decisions.

The license covers the code in this repository only:

* **Akina Labs is separate.** The input files are exports from Akina Labs, a separate product
  under its own terms. Producing them requires an Akina Labs account (or exports provided by
  Akina). This license grants no rights to Akina Labs.
* **No trademark rights.** The license does not grant permission to use the name "Akina", its
  logos or other trademarks, other than as needed to describe where the code comes from.
* **No data.** The license does not cover any recordings or exports processed with this code;
  those remain subject to their own consent and data-protection terms.
