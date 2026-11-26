"""Resolves a folder of subject recordings into trials and Constant-score items.

Two recorder naming schemes are understood. The first (August 2026) names roles::

    <subjectId>_<Movement>[_<Variant>]_<Affected|Contralateral>[_<Active|Passive>]_<ISO timestamp>.<ext>
    10000001_Flexion_Affected_Active_2025-01-15T14-42-39-275Z.mp4
    External_Rotation_Vertex_Side_Contralateral_2026-01-14T13-58-19-853Z.mp4   (protocol PDF, no subject)

The second (shoulder-exam form, November 2026) names sides, one folder per patient
(``p<id>/s_shoulder_exam/r<response>/``)::

    <item>[_gh][_passive]_video_<left|right>_<YYYYMMDDTHHMMSS>_<hash>.webm
    flex_video_left_20250115T080929_fdc61715.webm      item: flex, abd, er, ir, er0

and puts a small recorder-metadata ``<stem>.json`` (patient_id, item_id, recorded_at, …)
next to each video. That file is told apart from an Akina Labs solution by its content.

Each stem may come with ``.json`` (Akina Labs solution: ISB angles and body
quaternions), ``.landmarks.json`` (Akina Labs 3-D landmarks) and ``.mp4``/``.webm``
(video), anywhere below the subject folder (an ``out``/``output`` folder is ignored).
A clip is *ready* when all three exist; otherwise it is listed with the reason so the
dashboard can show the affected score items as "not available" instead of silently
scoring 0.

An optional ``kinviz_overrides.json`` in the subject folder reassigns clips whose
recorder label does not match what the video shows::

    {"er_video_left_20250115T081253_28d47994": {"movement": "Internal_Rotation", "note": "video shows …"},
     "ir_video_left_20250116T113456_95a99749": {"movement": null, "note": "seated ER-like clip, re-recorded"}}

``movement: null`` keeps the clip in the dashboard but feeds no score item.

A ``kinviz_crops.json`` next to the recordings describes trimmed mp4 copies of the webms
(``clips: {stem: {start_s, end_s, source_duration_s, note?, flag?}}``). The mp4 is preferred
over the webm; its trim window and any therapist-in-frame flag travel with the clip.
"""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .labs import LANDMARKS_SUFFIX

VIDEO_EXTS = (".mp4", ".webm")

STEM_RE = re.compile(
    r"^(?:(?P<subject>[A-Za-z0-9-]+)_)?"
    r"(?P<movement>Flexion|Abduction|External_Rotation|Internal_Rotation)"
    r"(?:_(?P<variant>Vertex_Side|Vertex_Front|Neck_Side|Neck_Front))?"
    r"_(?P<role>Affected|Contralateral)"
    r"(?:_(?P<mode>Active|Passive))?"
    r"_(?P<timestamp>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$"
)

SIDE_RE = re.compile(
    r"^(?P<item>[a-z0-9]+?)(?P<gh>_gh)?(?P<passive>_passive)?_video_(?P<side>left|right)"
    r"_(?P<timestamp>\d{8}T\d{6})_(?P<hash>[0-9a-f]+)$"
)
SIDE_ITEM_MOVEMENT = {
    "flex": "Flexion",
    "abd": "Abduction",
    "er": "External_Rotation",
    "ir": "Internal_Rotation",
    "er0": "External_Rotation_0",
}

MOVEMENT_ORDER = ["Flexion", "Abduction", "External_Rotation", "Internal_Rotation", "External_Rotation_0"]
ROLE_ORDER = ["Affected", "Contralateral", "Right", "Left"]
MOVEMENT_LABEL = {"External_Rotation_0": "External rotation at 0° abduction"}
OVERRIDES_FILE = "kinviz_overrides.json"
CROPS_FILE = "kinviz_crops.json"
IGNORED_DIRS = {"out", "output", "originals"}
METADATA_KEYS = ("item_id", "patient_id", "recorded_at")

# Constant-Murley ROM items (40 points). ``max`` is the item's point ceiling.
ITEMS: dict[str, dict[str, Any]] = {
    "elevation_forward": {"label": "Forward elevation", "component": "Forward elevation", "max": 10},
    "elevation_lateral": {"label": "Lateral elevation", "component": "Lateral elevation", "max": 10},
    "er_neck_back": {"label": "Hand behind head, elbow back", "component": "External rotation", "max": 2},
    "er_neck_front": {"label": "Hand behind head, elbow forward", "component": "External rotation", "max": 2},
    "er_vertex_back": {"label": "Hand on top of head, elbow back", "component": "External rotation", "max": 2},
    "er_vertex_front": {"label": "Hand on top of head, elbow forward", "component": "External rotation", "max": 2},
    "er_full_elevation": {"label": "Full elevation", "component": "External rotation", "max": 2},
    "internal_rotation": {"label": "Internal rotation", "component": "Internal rotation", "max": 10},
}
# Measured alongside the Constant score but not part of its 40 points.
EXTRA_ITEMS: dict[str, dict[str, Any]] = {
    "er0_rotation": {"label": "External rotation at 0° abduction", "component": "Extra (not scored)", "max": 0},
}

ER_ALL = ["er_neck_back", "er_neck_front", "er_vertex_back", "er_vertex_front", "er_full_elevation"]
ER_VARIANT = {
    "Neck_Side": ["er_neck_back"],
    "Neck_Front": ["er_neck_front"],
    "Vertex_Side": ["er_vertex_back"],
    "Vertex_Front": ["er_vertex_front"],
}


def items_for(movement: str, variant: str | None, mode: str | None) -> list[str]:
    """Score items a clip feeds; passive clips feed none (they are not scored)."""
    if mode == "Passive":
        return []
    if movement == "Flexion":
        return ["elevation_forward"]
    if movement == "Abduction":
        return ["elevation_lateral"]
    if movement == "External_Rotation":
        return list(ER_VARIANT.get(variant or "", ER_ALL))
    if movement == "Internal_Rotation":
        return ["internal_rotation"]
    if movement == "External_Rotation_0":
        return ["er0_rotation"]
    return []


@dataclass
class Clip:
    stem: str
    subject: str | None = None
    movement: str | None = None
    variant: str | None = None
    role: str | None = None
    mode: str | None = None
    timestamp: str | None = None
    items: list[str] = field(default_factory=list)
    recorder_item: str | None = None   # item id as the recorder named it (side-named scheme)
    recorded_at: str | None = None
    override: str | None = None        # why the clip was reassigned (kinviz_overrides.json)
    trim: dict[str, Any] | None = None # trim window of the mp4 copy (kinviz_crops.json)
    metadata: Path | None = None       # recorder metadata sidecar (side-named scheme)
    json: Path | None = None
    landmarks: Path | None = None
    video: Path | None = None
    status: str = "missing"  # ready | skipped | missing | unrecognised
    reason: str = ""

    @property
    def label(self) -> str:
        if not self.movement:
            if self.override and self.recorder_item:
                return f"{self.recorder_item} · {(self.role or '').lower()} · not scored ({self.timestamp})"
            return self.stem
        parts = [MOVEMENT_LABEL.get(self.movement, self.movement.replace("_", " "))]
        if self.variant:
            parts.append(self.variant.replace("_", " ").lower())
        if self.role:
            parts.append(self.role.lower())
        if self.mode:
            parts.append(self.mode.lower())
        if self.override:
            parts.append("reassigned")
        return " · ".join(parts)

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        for k in ("metadata", "json", "landmarks", "video"):
            d[k] = Path(d[k]).name if d[k] else None
        d["label"] = self.label
        return d


def parse_stem(stem: str) -> Clip:
    m = STEM_RE.match(stem)
    if not m:
        return _parse_side_stem(stem)
    g = m.groupdict()
    return Clip(
        stem=stem,
        subject=g["subject"],
        movement=g["movement"],
        variant=g["variant"],
        role=g["role"],
        mode=g["mode"],
        timestamp=g["timestamp"],
        items=items_for(g["movement"], g["variant"], g["mode"]),
    )


def _parse_side_stem(stem: str) -> Clip:
    m = SIDE_RE.match(stem)
    if not m:
        return Clip(stem=stem, status="unrecognised", reason="file name does not follow the recorder pattern")
    g = m.groupdict()
    item = g["item"] + ("_gh" if g["gh"] else "") + ("_passive" if g["passive"] else "")
    movement = SIDE_ITEM_MOVEMENT.get(g["item"])
    if movement is None:
        return Clip(stem=stem, status="unrecognised", reason=f"unknown recorder item '{g['item']}'", recorder_item=item)
    mode = "Passive" if g["passive"] else None
    return Clip(
        stem=stem,
        movement=movement,
        variant="Glenohumeral" if g["gh"] else None,
        role=g["side"].capitalize(),
        mode=mode,
        timestamp=g["timestamp"],
        items=items_for(movement, None, mode),
        recorder_item=item,
    )


def _sniff_json(path: Path) -> str:
    """'metadata' for a recorder sidecar, 'json' for an Akina Labs solution (or anything else)."""
    if path.stat().st_size > 64 * 1024:
        return "json"
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "json"
    if isinstance(doc, dict) and all(k in doc for k in METADATA_KEYS) and "frames" not in doc:
        return "metadata"
    return "json"


def _read_metadata(path: Path) -> dict[str, Any]:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return doc if isinstance(doc, dict) else {}


def load_overrides(data_dir: Path) -> dict[str, dict[str, Any]]:
    path = data_dir / OVERRIDES_FILE
    if not path.is_file():
        return {}
    doc = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(doc, dict):
        raise ValueError(f"{path}: expected an object mapping clip stems to overrides")
    return doc


def apply_override(clip: Clip, ov: dict[str, Any]) -> None:
    if "movement" in ov:
        mv = ov["movement"]
        if mv is not None and mv not in MOVEMENT_ORDER:
            raise ValueError(f"override for {clip.stem}: unknown movement {mv!r}")
        clip.movement = mv
        clip.variant = None
        clip.items = items_for(mv, None, clip.mode) if mv else []
    if "role" in ov:
        clip.role = ov["role"]
    note = ov.get("note") or "reassigned"
    was = clip.recorder_item or "recorder label"
    clip.override = f"{was} → {clip.movement.replace('_', ' ') if clip.movement else 'not scored'}: {note}"


def _walk(data_dir: Path):
    for path in sorted(data_dir.iterdir()):
        if path.is_dir():
            if path.name.lower() not in IGNORED_DIRS and not path.name.startswith("."):
                yield from _walk(path)
        elif path.is_file():
            yield path


def _stem_of(path: Path) -> tuple[str, str]:
    """Returns (stem, kind) for a recording file; kind in json/landmarks/video/other."""
    name = path.name
    if name.endswith(LANDMARKS_SUFFIX):
        return name[: -len(LANDMARKS_SUFFIX)], "landmarks"
    suffix = path.suffix.lower()
    if suffix == ".json":
        return path.stem, "json"
    if suffix in VIDEO_EXTS:
        return path.stem, "video"
    return path.stem, "other"


def _sort_key(c: Clip) -> tuple:
    mv = MOVEMENT_ORDER.index(c.movement) if c.movement in MOVEMENT_ORDER else len(MOVEMENT_ORDER)
    role = ROLE_ORDER.index(c.role) if c.role in ROLE_ORDER else len(ROLE_ORDER)
    return (mv, role, c.mode or "", c.variant or "", c.timestamp or "", c.stem)


@dataclass
class Manifest:
    data_dir: Path
    subject: str | None
    clips: list[Clip]

    def ready(self) -> list[Clip]:
        return [c for c in self.clips if c.status == "ready"]

    def to_dict(self) -> dict[str, Any]:
        return {
            "data_dir": str(self.data_dir),
            "subject": self.subject,
            "clips": [c.to_dict() for c in self.clips],
            "items": ITEMS,
            "extra_items": EXTRA_ITEMS,
        }


def scan(data_dir: Path, subject: str | None = None, include_passive: bool = False) -> Manifest:
    """Groups the files in ``data_dir`` by stem."""
    found: dict[str, Clip] = {}
    crops: dict[str, dict[str, Any]] = {}
    for path in _walk(data_dir):
        if path.name == CROPS_FILE:
            doc = json.loads(path.read_text(encoding="utf-8"))
            crops.update(doc.get("clips", {}) if isinstance(doc, dict) else {})
            continue
        if path.name.startswith("kinviz_"):
            continue
        stem, kind = _stem_of(path)
        if kind == "other":
            continue
        if kind == "json" and _sniff_json(path) == "metadata":
            kind = "metadata"
        clip = found.get(stem)
        if clip is None:
            clip = found[stem] = parse_stem(stem)
        if kind == "video" and clip.video is not None:
            continue  # keep the first video found (mp4 before webm by sort order)
        if kind in ("json", "landmarks") and getattr(clip, kind) is not None:
            raise ValueError(f"two {kind} files for {stem}: {getattr(clip, kind)} and {path}")
        setattr(clip, kind, path)

    for stem, crop in crops.items():
        clip = found.get(stem)
        if clip is not None and clip.video is not None and clip.video.suffix.lower() == ".mp4":
            clip.trim = crop

    for clip in found.values():
        if clip.metadata is None:
            continue
        meta = _read_metadata(clip.metadata)
        clip.recorded_at = meta.get("recorded_at")
        if clip.subject is None and meta.get("patient_id") is not None:
            pid = str(meta["patient_id"])
            # prefer the folder's spelling of the id (p1001 for patient 1001)
            clip.subject = data_dir.name if data_dir.name.lstrip("pP") == pid else pid

    overrides = load_overrides(data_dir)
    unknown = sorted(set(overrides) - set(found))
    if unknown:
        raise ValueError(f"{data_dir / OVERRIDES_FILE} names clips that do not exist: {', '.join(unknown)}")
    for stem, ov in overrides.items():
        apply_override(found[stem], ov)

    clips = sorted(found.values(), key=_sort_key)
    if subject:
        clips = [c for c in clips if c.subject == subject or c.status == "unrecognised"]
    subjects = sorted({c.subject for c in clips if c.subject})
    if len(subjects) > 1:
        raise ValueError(f"{data_dir} holds recordings of several subjects {subjects}; pass --subject to pick one")

    for c in clips:
        if c.status == "unrecognised":
            continue
        if c.mode == "Passive" and not include_passive:
            c.status, c.reason = "skipped", "passive clip (not part of the Constant score)"
            continue
        missing = [label for k, label in (("json", ".json"), ("landmarks", LANDMARKS_SUFFIX), ("video", "video")) if getattr(c, k) is None]
        if missing:
            c.status, c.reason = "missing", "no " + ", ".join(missing)
        else:
            c.status, c.reason = "ready", ""
    return Manifest(data_dir=data_dir, subject=subjects[0] if subjects else subject, clips=clips)
