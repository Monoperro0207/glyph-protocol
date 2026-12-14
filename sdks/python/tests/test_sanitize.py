"""Unit tests for `sanitize` that do not depend on the shared vectors file.

All characters are built from numeric code points so this source holds none
of the invisible characters under test.
"""
from __future__ import annotations

import unicodedata

import pytest

from glyph_protocol import sanitize

TAGS = [(0xE0000, 0xE007F)]
ZERO_WIDTH = [
    (0x00AD, 0x00AD), (0x034F, 0x034F), (0x115F, 0x1160), (0x17B4, 0x17B5),
    (0x180B, 0x180F), (0x200B, 0x200D), (0x2060, 0x2065), (0x206A, 0x206F),
    (0x3164, 0x3164), (0xFE00, 0xFE0F), (0xFEFF, 0xFEFF), (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFFB), (0x1BCA0, 0x1BCA3), (0x1D173, 0x1D17A), (0xE0080, 0xE0FFF),
]
BIDI = [(0x061C, 0x061C), (0x200E, 0x200F), (0x202A, 0x202E), (0x2066, 0x2069)]
CONTROL = [(0x00, 0x08), (0x0B, 0x0C), (0x0E, 0x1F), (0x7F, 0x9F)]

CLASSES = {
    "unicode-tags": TAGS,
    "zero-width": ZERO_WIDTH,
    "bidi-override": BIDI,
    "control-char": CONTROL,
}
ALL_RANGES = sorted(r for rs in CLASSES.values() for r in rs)
KEPT = {0x09, 0x0A, 0x0D}


def _in_any(cp: int) -> bool:
    return any(lo <= cp <= hi for lo, hi in ALL_RANGES)


def _endpoints():
    for kind, ranges in CLASSES.items():
        for lo, hi in ranges:
            for cp in sorted({lo, hi}):
                yield pytest.param(kind, cp, id=f"{kind}-{cp:X}")


@pytest.mark.parametrize("kind,cp", list(_endpoints()))
def test_range_endpoints_stripped_with_kind(kind: str, cp: int) -> None:
    result = sanitize("a" + chr(cp) + "b")
    assert result["value"] == "ab"
    assert result["report"]["findings"] == [{"path": "", "kind": kind, "count": 1}]
    assert result["report"]["modified"] is True


def _outside():
    for kind, ranges in CLASSES.items():
        for lo, hi in ranges:
            for cp in (lo - 1, hi + 1):
                if cp < 0 or _in_any(cp) or cp in KEPT:
                    continue
                # Skip code points NFKC would rewrite; they are not "kept as is".
                if unicodedata.normalize("NFKC", chr(cp)) != chr(cp):
                    continue
                yield pytest.param(cp, id=f"{kind}-{cp:X}")


@pytest.mark.parametrize("cp", list(_outside()))
def test_just_outside_ranges_kept(cp: int) -> None:
    s = "a" + chr(cp) + "b"
    result = sanitize(s)
    assert result["value"] == s
    assert result["report"] == {"modified": False, "findings": []}


@pytest.mark.parametrize("cp", sorted(KEPT))
def test_tab_lf_cr_kept(cp: int) -> None:
    s = "a" + chr(cp) + "b"
    assert sanitize(s)["value"] == s


def test_counts_are_per_code_point() -> None:
    s = "x" + chr(0x200B) * 3 + chr(0xFE0F) + "y"
    assert sanitize(s)["report"]["findings"] == [
        {"path": "", "kind": "zero-width", "count": 4}
    ]


def test_emoji_with_variation_selector_run_is_bare_emoji() -> None:
    emoji = chr(0x1F600)
    selectors = "".join(chr(cp) for cp in range(0xE0100, 0xE01F0))
    result = sanitize(emoji + selectors)
    assert result["value"] == emoji
    assert result["report"]["findings"] == [
        {"path": "", "kind": "zero-width", "count": 0xF0}
    ]


def test_hangul_fillers_removed_not_normalized_to_u1160() -> None:
    for cp in (0x3164, 0xFFA0):
        result = sanitize("a" + chr(cp) + "b")
        assert result["value"] == "ab"
        assert chr(0x1160) not in result["value"]
        kinds = [f["kind"] for f in result["report"]["findings"]]
        assert kinds == ["zero-width"]


def test_finding_order_within_string_follows_processing_then_sorted() -> None:
    s = chr(0x01) + chr(0x202E) + chr(0x200B) + chr(0xE0041) + "a"
    kinds = [f["kind"] for f in sanitize(s)["report"]["findings"]]
    # Sorted by (path, kind), which is alphabetical for a single path.
    assert kinds == ["bidi-override", "control-char", "unicode-tags", "zero-width"]


def test_nfkc_count_is_changed_code_points() -> None:
    # U+FB01 (fi ligature) and U+2460 change under NFKC; 'a' does not.
    result = sanitize("a" + chr(0xFB01) + chr(0x2460))
    assert result["value"] == "afi1"
    assert result["report"]["findings"] == [
        {"path": "", "kind": "nfkc-normalized", "count": 2}
    ]


def test_nfkc_count_falls_back_to_one_when_no_single_code_point_changes() -> None:
    # 'e' + combining acute composes to U+00E9 only as a pair.
    s = "e" + chr(0x0301)
    result = sanitize(s)
    assert result["value"] == chr(0xE9)
    assert result["report"]["findings"] == [
        {"path": "", "kind": "nfkc-normalized", "count": 1}
    ]


def test_nested_paths_and_escaping() -> None:
    value = {"a/b": ["ok", "x" + chr(0x200B)], "c~": "y" + chr(0x202E)}
    findings = sanitize(value)["report"]["findings"]
    assert findings == [
        {"path": "/a~1b/1", "kind": "zero-width", "count": 1},
        {"path": "/c~0", "kind": "bidi-override", "count": 1},
    ]


def test_idempotent() -> None:
    dirty = "".join(chr(cp) for lo, hi in ALL_RANGES for cp in (lo, hi)) + "A" + chr(0xFB01)
    once = sanitize({"k": [dirty]})
    twice = sanitize(once["value"])
    assert twice["value"] == once["value"]
    assert twice["report"] == {"modified": False, "findings": []}


def test_source_has_no_invisible_characters() -> None:
    import glyph_protocol.core as core

    text = open(core.__file__, encoding="utf-8").read()
    assert not any(_in_any(ord(ch)) and ch not in "\t\n\r" for ch in text)
