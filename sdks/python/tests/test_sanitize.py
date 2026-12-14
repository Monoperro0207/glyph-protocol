"""Unit tests for `sanitize` that do not depend on the shared vectors file.

All characters are built from numeric code points so this source holds none
of the invisible characters under test.
"""
from __future__ import annotations

import json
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


# --- Step 0: unpaired surrogates (spec/protocol.md §8.3) --------------------
# Surrogates are built with chr(), so this file holds none.

FFFD = chr(0xFFFD)


def _kind_of(cp: int) -> str:
    return next(kind for kind, ranges in CLASSES.items() if any(lo <= cp <= hi for lo, hi in ranges))


def test_unpaired_surrogates_replaced_before_stripping_reported_bypass() -> None:
    # "Hi" + DB40 ZWSP DC49 DB40 RLO DC4E: removing U+200B and U+202E used to
    # leave the halves adjacent, and json.dumps wrote them as an escaped pair
    # that parsers read as the tag characters U+E0049 and U+E004E.
    text = "Hi" + "".join(map(chr, (0xDB40, 0x200B, 0xDC49, 0xDB40, 0x202E, 0xDC4E)))
    first = sanitize({"text": text})
    assert first["value"] == {"text": "Hi" + FFFD * 4}
    assert first["report"]["findings"] == [
        {"path": "/text", "kind": "bidi-override", "count": 1},
        {"path": "/text", "kind": "zero-width", "count": 1},
    ]
    assert sanitize(first["value"])["report"]["modified"] is False
    # What a consumer parses back from the wire carries no tag character.
    reparsed = json.loads(json.dumps(first["value"]))["text"]
    assert not any(_in_any(ord(ch)) for ch in reparsed)


def test_reproduction_through_json_loads() -> None:
    raw = '{"text":"Hi\\udb40\\u200b\\udc49\\udb40\\u202e\\udc4e"}'
    result = sanitize(json.loads(raw))
    assert result["value"] == {"text": "Hi" + FFFD * 4}
    assert [f["kind"] for f in result["report"]["findings"]] == ["bidi-override", "zero-width"]


def test_unpaired_and_paired_surrogates() -> None:
    hi, lo, smile = chr(0xD800), chr(0xDC00), chr(0x1F600)
    result = sanitize([lo + "a" + hi, lo + hi, hi + smile, smile + lo])
    assert result["value"] == [FFFD + "a" + FFFD, FFFD * 2, FFFD + smile, smile + FFFD]
    # Not a finding: Go's JSON decoder does this replacement before its
    # Sanitize can see it.
    assert result["report"] == {"modified": False, "findings": []}
    # An adjacent high + low pair in a str is the code point it encodes (what
    # json.dumps writes and every parser reads), so a tag spelled that way is
    # stripped as a tag.
    tag = sanitize("a" + chr(0xDB40) + chr(0xDC49) + "b")
    assert tag["value"] == "ab"
    assert tag["report"]["findings"] == [{"path": "", "kind": "unicode-tags", "count": 1}]
    # An escaped pair arriving through json.loads is already one code point.
    assert json.loads('"\\ud83d\\ude00"') == smile


def test_surrogateescape_bytes_become_replacement() -> None:
    # Undecodable bytes smuggled in as DC80-DCFF by surrogateescape.
    s = b"a\xff\xed\xa0\x80b".decode("utf-8", "surrogateescape")
    result = sanitize(s)
    assert result["value"] == "a" + FFFD * 4 + "b"
    assert result["report"]["modified"] is False


def test_brute_force_halves_around_every_strippable_bmp_code_point() -> None:
    # Every high half with 4 spread-out low halves, and every low half with 4
    # spread-out high halves, around every strippable BMP code point (the full
    # grid is in the differential fuzz). One string per code point and
    # direction: neighbouring triples cannot pair up (low then high is not a
    # pair), so this equals sanitizing each triple on its own.
    spread = (0x000, 0x155, 0x2AA, 0x3FF)
    bmp = [cp for lo, hi in ALL_RANGES for cp in range(lo, min(hi, 0xFFFF) + 1)]
    for cp in bmp:
        c = chr(cp)
        by_high = "".join(
            chr(0xD800 + a) + c + chr(0xDC00 + b) for a in range(0x400) for b in spread
        )
        by_low = "".join(
            chr(0xD800 + b) + c + chr(0xDC00 + a) for a in range(0x400) for b in spread
        )
        for s in (by_high, by_low):
            result = sanitize(s)
            n = 0x400 * len(spread)
            assert result["value"] == FFFD * (2 * n), f"U+{cp:04X}"
            assert result["report"]["findings"] == [{"path": "", "kind": _kind_of(cp), "count": n}]
            assert sanitize(result["value"])["report"]["modified"] is False


def test_object_keys_made_well_formed_later_key_wins() -> None:
    hi, lo = chr(0xD800), chr(0xDC00)
    value = {"k" + hi: "a" + chr(0x200B) + "b", hi: "x" + chr(0x200B), lo: "y" + chr(0x00AD)}
    result = sanitize(value)
    assert result["value"] == {"k" + FFFD: "ab", FFFD: "y"}
    assert result["report"]["findings"] == [
        {"path": "/k" + FFFD, "kind": "zero-width", "count": 1},
        {"path": "/" + FFFD, "kind": "zero-width", "count": 1},
    ]
    # Keys keep their other characters, invisible ones included.
    zw = "a" + chr(0x200B)
    assert sanitize({zw: "v"})["value"] == {zw: "v"}


def test_finding_paths_in_code_point_order() -> None:
    zw, lrm = "a" + chr(0x200B) + "b", chr(0x200E)
    keys = [chr(0x1F600), chr(0xFF76), "z" + chr(0x10000), "z" + chr(0xFFFC), "z" + chr(0xD7FF), "z"]
    value = {k: (zw if not k.startswith("z") else lrm) for k in keys}
    paths = [f["path"] for f in sanitize(value)["report"]["findings"]]
    assert paths == [
        "/z", "/z" + chr(0xD7FF), "/z" + chr(0xFFFC), "/z" + chr(0x10000),
        "/" + chr(0xFF76), "/" + chr(0x1F600),
    ]
