import math

import pytest

from kinviz_report.assemble import (
    REQUIRED_PLACEHOLDERS,
    AssembleError,
    assemble,
    escape_json_for_script,
    guard_script,
    wrap_base64,
)

TEMPLATE = "".join("{{%s}}|" % name for name in sorted(REQUIRED_PLACEHOLDERS))


def full_parts(**overrides):
    parts = {name: name.lower() for name in REQUIRED_PLACEHOLDERS}
    parts.update(overrides)
    return parts


def test_assemble_fills_every_placeholder_once():
    parts = full_parts(APP_JS="var x = '{{TITLE}}';")

    html = assemble(TEMPLATE, parts)

    # Single pass: the {{TITLE}} inside the inserted APP_JS survives untouched.
    assert "var x = '{{TITLE}}';" in html
    assert html.count("{{") == 1
    for name in REQUIRED_PLACEHOLDERS:
        if name != "APP_JS":
            assert name.lower() + "|" in html


def test_assemble_rejects_unknown_and_unused_parts():
    with pytest.raises(AssembleError, match="no content for placeholders"):
        assemble(TEMPLATE + "{{EXTRA}}", full_parts())
    with pytest.raises(AssembleError, match="never referenced"):
        assemble(TEMPLATE, full_parts(UNUSED="x"))
    with pytest.raises(AssembleError, match="lacks required"):
        assemble("{{TITLE}}", {"TITLE": "t"})


def test_json_escaping_neutralises_script_close_and_rejects_nan():
    text = escape_json_for_script({"a": "</script><!--", "b": 1.5})

    assert "</script" not in text
    assert "\\u003c/script" in text
    with pytest.raises(ValueError):
        escape_json_for_script({"nan": math.nan})


def test_guard_script_escapes_script_close():
    assert guard_script("x = '</script>'", "APP_JS") == "x = '<\\/script>'"
    assert guard_script("plain", "APP_JS") == "plain"
    with pytest.raises(AssembleError):
        guard_script("</style>", "CSS")


def test_wrap_base64_inserts_newlines_without_changing_content():
    raw = "A" * 2500

    wrapped = wrap_base64(raw, width=1000)

    assert wrapped.count("\n") == 2
    assert wrapped.replace("\n", "") == raw
    assert wrap_base64("") == ""

