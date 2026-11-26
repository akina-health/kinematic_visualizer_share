"""Single-pass template substitution.

The template contains ``{{NAME}}`` placeholders. Substitution happens in one
regex pass so a ``{{`` sequence inside an inserted payload (for example in a
minified JS bundle) is never re-substituted.
"""

from __future__ import annotations

import html
import json
import re
from typing import Any, Mapping

PLACEHOLDER = re.compile(r"\{\{([A-Z0-9_]+)\}\}")

REQUIRED_PLACEHOLDERS = frozenset(
    {
        "TITLE",
        "CSS",
        "THREE_BUNDLE",
        "CHART_LIB",
        "HELPERS_JS",
        "METRICS_JS",
        "UI_JS",
        "APP_JS",
        "DATA_JSON",
        "PAYLOADS",
    }
)


class AssembleError(ValueError):
    """Raised when a template and its parts do not fit together."""


def escape_json_for_script(data: Any) -> str:
    """Serialise ``data`` so it is safe inside a ``<script>`` element.

    ``<`` is written as ``\\u003c`` which covers both ``</script>`` and
    ``<!--``. ``allow_nan=False`` guarantees valid JSON (no ``NaN`` tokens).
    """
    text = json.dumps(data, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    return text.replace("<", "\\u003c")


def guard_script(js: str, name: str) -> str:
    """Make a JS/CSS payload safe to inline in a classic script/style block."""
    lowered = js.lower()
    if "</script" in lowered:
        js = re.sub(r"</script", r"<\\/script", js, flags=re.IGNORECASE)
    if name == "CSS" and "</style" in lowered:
        raise AssembleError("CSS payload contains '</style'")
    return js


def wrap_base64(b64: str, width: int = 1000) -> str:
    """Insert newlines so the HTML has no multi-megabyte single line."""
    if not b64:
        return ""
    return "\n".join(b64[i : i + width] for i in range(0, len(b64), width))


def assemble(template: str, parts: Mapping[str, str], required: frozenset[str] = REQUIRED_PLACEHOLDERS) -> str:
    """Fill every ``{{NAME}}`` in ``template`` from ``parts``.

    Raises ``AssembleError`` for placeholders without a part, for parts that
    the template never references, and for missing required placeholders
    (``required`` defaults to the subject dashboard's set).
    """
    found = set(PLACEHOLDER.findall(template))
    missing_required = required - found
    if missing_required:
        raise AssembleError(f"template lacks required placeholders: {sorted(missing_required)}")
    unknown = found - set(parts)
    if unknown:
        raise AssembleError(f"no content for placeholders: {sorted(unknown)}")
    unused = set(parts) - found
    if unused:
        raise AssembleError(f"parts never referenced by template: {sorted(unused)}")

    def repl(match: re.Match[str]) -> str:
        return parts[match.group(1)]

    return PLACEHOLDER.sub(repl, template)


def escape_title(title: str) -> str:
    return html.escape(title, quote=True)


def payload_block(element_id: str, b64: str, mime: str = "") -> str:
    """A non-executing script block carrying one base64 asset (empty when absent)."""
    attr = f' data-mime="{html.escape(mime, quote=True)}"' if mime else ""
    return f'<script id="{element_id}" type="text/plain"{attr}>{wrap_base64(b64)}</script>'
