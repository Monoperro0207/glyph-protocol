"""Signature verification — cards, receipts, manifests, key registries."""
from __future__ import annotations

import hashlib
import re
from datetime import datetime, timezone
from typing import Any, Optional

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PublicKey,
)

from .core import canonical_hash, fingerprint_key

# Fields that enter a card's canonical content (must match @glyphp/core).
_CARD_CANONICAL_FIELDS = [
    "version",
    "name",
    "intent",
    "tags",
    "cost",
    "idempotent",
    "input",
    "output",
    "examples",
    "failureModes",
    "provider",
    "requiredScopes",
    "attestation",
]


def _compute_glyph_id(card: dict) -> str:
    picked = {f: card.get(f) for f in _CARD_CANONICAL_FIELDS if f in card}
    return canonical_hash(picked)


def compute_keyless_subject_digest(card: dict) -> str:
    """SHA-256 (hex) of the card's attestation-exclusive canonical id.

    The digest a ``glyph-keyless-v1`` bundle commits to (RFC-0007 §3.1). The
    bundle rides inside ``card["attestation"]``, which itself enters the final
    id, so it cannot commit to ``sha256(card["id"])`` — it commits to the id
    the card has with the attestation slot absent, mirroring how the ed25519
    path signs an id that excludes ``signature``. For a card without an
    attestation this equals ``sha256(card["id"])``.

    Producers call this on the card content before attaching the attestation;
    verifiers recompute it from the received card (never from ``card["id"]``).
    """
    picked = {
        f: card.get(f)
        for f in _CARD_CANONICAL_FIELDS
        if f in card and f != "attestation"
    }
    pre_id = canonical_hash(picked)
    return hashlib.sha256(pre_id.encode("ascii")).hexdigest()


def _verify_ed25519(public_key_hex: str, message: bytes, signature_hex: str) -> bool:
    try:
        pk = Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_key_hex))
        pk.verify(bytes.fromhex(signature_hex), message)
        return True
    except (InvalidSignature, ValueError):
        return False


def verify_glyph(card: dict) -> bool:
    """Verifies the card's content hash and ed25519 signature."""
    pub = card.get("publicKey")
    sig = card.get("signature")
    if not pub or not sig:
        return False
    expected_id = _compute_glyph_id(card)
    if expected_id != card.get("id"):
        return False
    return _verify_ed25519(pub, expected_id.encode("ascii"), sig)


def verify_receipt(receipt: dict) -> bool:
    """Verifies a CallReceipt against its embedded serverPublicKey."""
    pub = receipt.get("serverPublicKey")
    sig = receipt.get("signature")
    if not pub or not sig:
        return False
    base = {k: v for k, v in receipt.items() if k != "signature"}
    return _verify_ed25519(pub, canonical_hash(base).encode("ascii"), sig)


def verify_manifest(manifest: dict) -> bool:
    """Verifies an UpdateManifest against its embedded serverPublicKey."""
    pub = manifest.get("serverPublicKey")
    sig = manifest.get("signature")
    if not pub or not sig:
        return False
    base = {k: v for k, v in manifest.items() if k != "signature"}
    return _verify_ed25519(pub, canonical_hash(base).encode("ascii"), sig)


# ---- key registry ---------------------------------------------------------

def _entry_payload(entry: dict) -> str:
    return canonical_hash(
        {
            "fingerprint": entry["fingerprint"],
            "publicKey": entry["publicKey"],
            "validFrom": entry["validFrom"],
            "signedBy": entry.get("signedBy"),
        }
    )


def _registry_payload(reg: dict) -> str:
    return canonical_hash(
        {
            "registryVersion": reg["registryVersion"],
            "serverId": reg["serverId"],
            "active": reg["active"],
            "keys": reg["keys"],
            "issuedAt": reg["issuedAt"],
            "ttlSeconds": reg["ttlSeconds"],
        }
    )


# `bytes.fromhex` alone also accepts whitespace, which the TypeScript SDK rejects.
_HEX = re.compile(r"(?:[0-9a-fA-F]{2})+")


def _verify_hex(public_key_hex: str, payload: str, signature_hex: str) -> bool:
    return bool(
        _HEX.fullmatch(public_key_hex) and _HEX.fullmatch(signature_hex)
    ) and _verify_ed25519(public_key_hex, payload.encode("ascii"), signature_hex)


def verify_key_registry(
    registry: dict, *, genesis_fingerprint: Optional[str] = None
) -> bool:
    """Verifies a KeyRegistry's chain-of-trust and outer signature.

    Fingerprints must be unique, exactly one entry (the genesis) has no
    `signedBy`, and every other entry must be signed by its `signedBy` entry
    and chain back to the genesis. The active key must not be revoked. Pass
    `genesis_fingerprint` to also pin the key the chain must start from.
    Malformed input returns False.
    """
    try:
        return _check_key_registry(registry, genesis_fingerprint)
    except Exception:  # untrusted JSON: fail closed on any missing or odd value
        return False


def _check_key_registry(registry: dict, genesis_fingerprint: Optional[str]) -> bool:
    if registry.get("registryVersion") != "1.0":
        return False
    keys = registry["keys"]
    if not isinstance(registry["serverId"], str) or not isinstance(registry["issuedAt"], str):
        return False
    ttl = registry["ttlSeconds"]
    # `bool` is an `int` in Python, but not a number in the other SDKs.
    if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or not isinstance(keys, list):
        return False
    by_fp: dict[str, dict] = {}
    for entry in keys:
        if not isinstance(entry["validFrom"], str):
            return False
        # One spelling per key: another case would be a second fingerprint for it.
        if entry["publicKey"] != entry["publicKey"].lower():
            return False
        fp = entry["fingerprint"]
        if fingerprint_key(entry["publicKey"]) != fp or fp in by_fp:
            return False
        by_fp[fp] = entry

    roots = [e for e in keys if e.get("signedBy") is None]
    if len(roots) != 1:
        return False
    genesis = roots[0]
    if genesis_fingerprint is not None and genesis["fingerprint"] != genesis_fingerprint:
        return False

    for entry in keys:
        if entry is genesis:
            continue
        parent = by_fp.get(entry["signedBy"])
        if not parent or not _verify_hex(
            parent["publicKey"], _entry_payload(entry), entry["signature"]
        ):
            return False
    # Walk the chain down from the genesis (a list also visits items appended
    # while iterating). Self-signed entries and cycles are never reached.
    reached = [genesis["fingerprint"]]
    for parent_fp in reached:
        reached.extend(e["fingerprint"] for e in keys if e.get("signedBy") == parent_fp)
    if len(reached) != len(keys):
        return False

    active = by_fp.get(registry["active"])
    if not active or active.get("revokedAt") is not None:
        return False
    return _verify_hex(
        active["publicKey"], _registry_payload(registry), registry["signature"]
    )


def verify_key_registry_update(previous: dict, next: dict) -> bool:
    """Verifies that `next` extends `previous`, a registry accepted earlier.

    Both must verify and start from the same genesis. Every entry of `previous`
    must be in `next` with the same signed fields, and still revoked if it was.
    Only the genesis may change its `validFrom`: no parent key signs it, and a
    server may rebuild that entry on every start. New entries and new
    revocations are allowed, but not a new entry signed by a key that
    `previous` already lists as revoked. A client that keeps the last registry it accepted
    can so refuse an older one, or a fork, that hides a revocation it has
    already seen. Malformed input returns False.
    """
    try:
        return _check_key_registry_update(previous, next)
    except Exception:  # untrusted JSON: fail closed on any missing or odd value
        return False


def _check_key_registry_update(previous: dict, following: dict) -> bool:
    if not verify_key_registry(previous):
        return False
    genesis = [e for e in previous["keys"] if e.get("signedBy") is None][0]
    if not verify_key_registry(following, genesis_fingerprint=genesis["fingerprint"]):
        return False
    known = {e["fingerprint"] for e in previous["keys"]}
    revoked = {e["fingerprint"] for e in previous["keys"] if e.get("revokedAt") is not None}
    # Only whoever took a revoked key would still sign with it.
    if any(e["fingerprint"] not in known and e.get("signedBy") in revoked for e in following["keys"]):
        return False
    by_key = {e["publicKey"].lower(): e for e in following["keys"]}
    for entry in previous["keys"]:
        kept = by_key.get(entry["publicKey"].lower())
        if kept is None:
            return False
        # The genesis was matched above, and its validFrom may change.
        if entry is not genesis and _entry_payload(kept) != _entry_payload(entry):
            return False
        if entry.get("revokedAt") is not None and kept.get("revokedAt") is None:
            return False
    return True


_RFC_3339 = re.compile(
    r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})", re.ASCII
)


def _parse_time(value: Any) -> Optional[datetime]:
    """An RFC 3339 timestamp as an aware datetime, or None if unreadable."""
    match = _RFC_3339.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    base, fraction, zone = match.groups()
    # Python 3.10 `fromisoformat` takes neither "Z" nor any number of decimals.
    micros = (fraction or "")[:6].ljust(6, "0")
    offset = "+00:00" if zone == "Z" else zone
    try:
        return datetime.fromisoformat(f"{base}.{micros}{offset}")
    except ValueError:
        return None


def resolve_key(
    registry: dict, public_key_hex: str, at: Optional[datetime] = None
) -> dict:
    """Looks up the status of a signing key at `at` (default: now).

    Returns `{status, entry?, reason?}` where status is 'active', 'retired',
    'revoked', 'expired', 'not-yet-valid' or 'unknown'. A naive `at` is read as
    UTC. Fails closed: any `revokedAt` means 'revoked' whatever `at` is, and an
    unreadable timestamp never yields 'active' or 'retired'. Does not verify
    the registry; call `verify_key_registry` first.
    """
    if at is None:
        at = datetime.now(timezone.utc)
    elif at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    target = fingerprint_key(public_key_hex.lower())
    for entry in registry["keys"]:
        if entry["fingerprint"] != target:
            continue
        if entry.get("revokedAt") is not None:
            return {
                "status": "revoked",
                "entry": entry,
                "reason": entry.get("revocationReason"),
            }
        valid_from = _parse_time(entry.get("validFrom"))
        if valid_from is None or at < valid_from:
            return {"status": "not-yet-valid", "entry": entry}
        if entry.get("validUntil") is None:
            return {"status": "active", "entry": entry}
        valid_until = _parse_time(entry["validUntil"])
        if valid_until is None or at >= valid_until:
            return {"status": "expired", "entry": entry}
        return {"status": "retired", "entry": entry}
    return {"status": "unknown"}
