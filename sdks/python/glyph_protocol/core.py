"""Pure functions — canonicalization, hashing, sanitization, fingerprints.

These mirror @glyphp/core exactly. Cross-language compatibility is verified
against `spec/canonical/*-vectors.json` in the test suite.
"""
from __future__ import annotations

import hashlib
import re
import unicodedata
from typing import Any

import rfc8785

# ECMAScript Number.MAX_SAFE_INTEGER — beyond it, integers are not exactly
# representable as IEEE-754 doubles and ECMAScript silently rounds at parse.
_MAX_SAFE_INTEGER = 2**53 - 1


def canonicalize(value: Any) -> Any:
    """Sort object keys and recurse into lists. Preserves primitive types.

    Matches the TypeScript `canonicalize()` — the JCS serialization of the
    result is the canonical pre-image of the SHA-256 hash. Note: the key
    order of the output bytes is decided by `canonical_bytes` (UTF-16 code
    units, per RFC 8785), not by this function's code-point sort.
    """
    if isinstance(value, dict):
        return {k: canonicalize(value[k]) for k in sorted(value.keys())}
    if isinstance(value, list):
        return [canonicalize(v) for v in value]
    return value


def _coerce_large_ints(value: Any) -> Any:
    """Convert ints beyond ±(2^53 − 1) to floats, replicating ECMAScript.

    `JSON.parse` in ECMAScript reads every number as a double, silently
    rounding integers above MAX_SAFE_INTEGER. Python's `json.loads` keeps
    full-precision ints, which `rfc8785` rejects; coercing to float applies
    the same rounding ECMAScript already applied, so both SDKs serialize the
    same bytes.
    """
    if isinstance(value, dict):
        return {k: _coerce_large_ints(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_coerce_large_ints(v) for v in value]
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > _MAX_SAFE_INTEGER:
        return float(value)
    return value


def canonical_bytes(value: Any) -> bytes:
    """Canonical UTF-8 bytes of a JSON value per RFC 8785 (JCS).

    Delegates to `rfc8785` for the serialization the spec mandates
    (spec/protocol.md §8.1): keys sorted by UTF-16 code units and ECMAScript
    number formatting (`1.0` → `1`, `1e-07` → `1e-7`, `-0.0` → `0`) — Python's
    `json.dumps` diverges on all three.
    """
    return rfc8785.dumps(_coerce_large_ints(value))


def canonical_hash(value: Any) -> str:
    """SHA-256 hex of `canonical_bytes(value)`."""
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def fingerprint_key(public_key_hex: str) -> str:
    """SHA-256 fingerprint of a hex ed25519 public key (matches @glyphp/core)."""
    return hashlib.sha256(public_key_hex.encode("ascii")).hexdigest()


# ---- sanitization ----------------------------------------------------------
#
# Mirrors @glyphp/core `sanitize()`. The same code points are removed in the
# same order, so the removal findings are identical across SDKs; NFKC follows
# this Python's Unicode version (spec/protocol.md §8.3).

# Every Unicode Default_Ignorable_Code_Point plus U+FFF9-FFFB, as a fixed
# explicit list (deliberately NOT derived from `unicodedata`, whose tables
# vary by Python version). Built from numeric code points so this source
# contains none of the invisible characters it strips.
_STRIP_CLASSES: tuple[tuple[str, tuple[tuple[int, int], ...]], ...] = (
    # Tag block.
    ("unicode-tags", ((0xE0000, 0xE007F),)),
    # Zero-width / invisible format / filler / variation selectors:
    # soft hyphen, CGJ, Hangul fillers, Khmer inherent vowels, Mongolian
    # selectors, ZWSP/ZWNJ/ZWJ, word joiner and invisible operators,
    # deprecated format chars, Hangul filler U+3164, VS1-16, BOM,
    # halfwidth Hangul filler, specials, shorthand/musical format controls,
    # and the unassigned default-ignorable tail E0080-E0FFF (incl. VS17-256).
    (
        "zero-width",
        (
            (0x00AD, 0x00AD),
            (0x034F, 0x034F),
            (0x115F, 0x1160),
            (0x17B4, 0x17B5),
            (0x180B, 0x180F),
            (0x200B, 0x200D),
            (0x2060, 0x2065),
            (0x206A, 0x206F),
            (0x3164, 0x3164),
            (0xFE00, 0xFE0F),
            (0xFEFF, 0xFEFF),
            (0xFFA0, 0xFFA0),
            (0xFFF0, 0xFFFB),
            (0x1BCA0, 0x1BCA3),
            (0x1D173, 0x1D17A),
            (0xE0080, 0xE0FFF),
        ),
    ),
    # Bidirectional marks, embeddings, overrides and isolates.
    (
        "bidi-override",
        ((0x061C, 0x061C), (0x200E, 0x200F), (0x202A, 0x202E), (0x2066, 0x2069)),
    ),
    # C0 (excluding tab/lf/cr) + DEL + C1 controls.
    (
        "control-char",
        ((0x00, 0x08), (0x0B, 0x0C), (0x0E, 0x1F), (0x7F, 0x9F)),
    ),
)


def _build_regex(ranges: tuple[tuple[int, int], ...]) -> re.Pattern[str]:
    body = "".join(
        f"\\U{lo:08X}" if lo == hi else f"\\U{lo:08X}-\\U{hi:08X}" for lo, hi in ranges
    )
    return re.compile(f"[{body}]")


_STRIP_REGEXES: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (kind, _build_regex(ranges)) for kind, ranges in _STRIP_CLASSES
)


def _escape_path_token(token: str) -> str:
    return token.replace("~", "~0").replace("/", "~1")


# A surrogate pair, or a single surrogate. Python keeps surrogates in a `str`
# as separate code points (e.g. from `json.loads` of an unpaired `\uD800`
# escape, or `surrogateescape` decoding), and `json.dumps` writes a
# high + low run back as an escaped pair that every parser reads as one
# supplementary character.
_SURROGATES = re.compile("[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]")


def _surrogate_repl(m: re.Match[str]) -> str:
    pair = m.group()
    if len(pair) == 2:
        return chr(0x10000 + ((ord(pair[0]) - 0xD800) << 10) + (ord(pair[1]) - 0xDC00))
    return "\ufffd"


def _well_formed(s: str) -> str:
    """Step 0 of spec/protocol.md §8.3: read the string as UTF-16 would.

    An adjacent high + low surrogate becomes the code point it encodes (what
    the TypeScript reference and any JSON parser see), and every remaining
    surrogate becomes U+FFFD (what Go's JSON decoder produces). Without this,
    removing a character between two halves leaves them adjacent, and the
    serialized output carries a character the strip passes never saw. Not
    reported as a finding: an SDK whose decoder did the replacement cannot
    count it.
    """
    return _SURROGATES.sub(_surrogate_repl, s)


def _sanitize_string(s: str, path: str) -> tuple[str, list[dict]]:
    findings: list[dict] = []

    out = _well_formed(s)
    for kind, pattern in _STRIP_REGEXES:
        count = len(pattern.findall(out))
        if count:
            findings.append({"path": path, "kind": kind, "count": count})
            out = pattern.sub("", out)
    nfkc = unicodedata.normalize("NFKC", out)
    if nfkc != out:
        # Same rule as the reference: code points that change under NFKC,
        # falling back to 1 (e.g. when only a cross-code-point composition
        # changed the string).
        changed = sum(1 for ch in out if unicodedata.normalize("NFKC", ch) != ch)
        findings.append({"path": path, "kind": "nfkc-normalized", "count": changed or 1})
        out = nfkc
    return out, findings


def _sanitize_value(value: Any, path: str) -> tuple[Any, list[dict]]:
    if isinstance(value, str):
        return _sanitize_string(value, path)
    if isinstance(value, list):
        out: list[Any] = []
        findings: list[dict] = []
        for i, item in enumerate(value):
            v, f = _sanitize_value(item, f"{path}/{i}")
            out.append(v)
            findings.extend(f)
        return out, findings
    if isinstance(value, dict):
        # Keys are not sanitized, only made well-formed (step 0). If two keys
        # become equal, the later one wins, as in a JSON decoder that does
        # the replacement itself (Go's).
        entries: dict[Any, Any] = {}
        for k, v in value.items():
            entries[_well_formed(k) if isinstance(k, str) else k] = v
        out_d: dict[Any, Any] = {}
        findings = []
        for k, v in entries.items():
            nv, f = _sanitize_value(v, f"{path}/{_escape_path_token(str(k))}")
            out_d[k] = nv
            findings.extend(f)
        return out_d, findings
    return value, []


def sanitize(value: Any) -> dict:
    """Returns `{value, report: {modified, findings}}`.

    `findings` is sorted by (path, kind) in code point order (Python's `str`
    ordering; paths hold no surrogates after step 0), so the report is
    deterministic and matches the TypeScript implementation.
    """
    out, findings = _sanitize_value(value, "")
    findings.sort(key=lambda f: (f["path"], f["kind"]))
    return {
        "value": out,
        "report": {"modified": len(findings) > 0, "findings": findings},
    }
