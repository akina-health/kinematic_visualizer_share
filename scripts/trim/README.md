# Trimming the therapist out of shoulder-exam recordings

Used for a batch of clinical shoulder-exam recordings. Trims in
**time only**: a clip is cut where the therapist is in frame before or after the movement; a
therapist in frame *during* the movement is not cut but flagged (it then shows as ⚠ on the
dashboard item). Passive clips are not touched.

1. Convert every active / er0 webm to a full-length mp4 (detection input, scratch):
   `ffmpeg -i X.webm -an -c:v libx264 -crf 18 -pix_fmt yuv420p -fps_mode passthrough X.mp4`
2. `swiftc -O people.swift -o people` and run `people X.mp4 X.json` per clip — person boxes per
   frame from Apple Vision (on-device, no model download).
3. `python3 -I edges.py <mp4 root> <det root> edges.json` — foreground outside the patient's area
   per frame (catches a hand or arm reaching in, which a whole-person detector misses).
4. `python3 -I windows.py <det root> edges.json windows.json` — proposes windows. The motion
   signal is too coarse to know where a movement starts, so the final windows were set by eye from
   2 fps timelines of the flagged clips and written to `decisions.json`.
5. `python3 -I encode.py <Data root> <stage root> <dir with decisions.json>` — encodes the trimmed
   mp4s from the original webms (H.264 CRF 18, original resolution and frame timing) plus a
   `kinviz_crops.json` per recording folder; then copy the stage tree into the Data folder.

The dashboard resolver prefers `<stem>.mp4` over `<stem>.webm` and reads `kinviz_crops.json`.
Akina Labs exports must be computed from the **mp4** (t = 0 is `start_s` in the webm).
