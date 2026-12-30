"""KeyRegistry chain of trust and key resolution (RFC-0001)."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from glyph_protocol import (
    canonical_hash,
    fingerprint_key,
    resolve_key,
    verify_key_registry,
)

T0 = "2026-01-01T00:00:00.000Z"
T1 = "2026-06-01T00:00:00.000Z"
MARCH = datetime(2026, 3, 1, tzinfo=timezone.utc)


class Key:
    def __init__(self) -> None:
        self._priv = Ed25519PrivateKey.generate()
        self.public = self._priv.public_key().public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        ).hex()
        self.fingerprint = fingerprint_key(self.public)

    def sign(self, message: str) -> str:
        return self._priv.sign(message.encode("ascii")).hex()


def _entry(key: Key, valid_from: str, parent: Key | None = None, **extra: str) -> dict:
    entry = {"fingerprint": key.fingerprint, "publicKey": key.public, "validFrom": valid_from}
    if parent:
        entry["signedBy"] = parent.fingerprint
        entry["signature"] = parent.sign(
            canonical_hash({**entry, "signedBy": parent.fingerprint})
        )
    return {**entry, **extra}


def _registry(active: Key, keys: list[dict]) -> dict:
    base = {
        "registryVersion": "1.0",
        "serverId": "acme.test",
        "active": active.fingerprint,
        "keys": keys,
        "issuedAt": T0,
        "ttlSeconds": 3600,
    }
    return {**base, "signature": active.sign(canonical_hash(base))}


def _rotated() -> tuple[Key, Key, dict, dict]:
    """Genesis A (retired) followed by B, authorised by A and active."""
    a, b = Key(), Key()
    return a, b, _entry(a, T0, validUntil=T1), _entry(b, T1, parent=a)


def test_accepts_a_rotation_chain_in_any_order() -> None:
    _, b, entry_a, entry_b = _rotated()
    assert verify_key_registry(_registry(b, [entry_a, entry_b])) is True
    assert verify_key_registry(_registry(b, [entry_b, entry_a])) is True


def test_accepts_a_successor_of_a_key_revoked_after_rotation() -> None:
    _, b, entry_a, entry_b = _rotated()
    revoked = {**entry_a, "revokedAt": T1, "revocationReason": "compromise"}
    assert verify_key_registry(_registry(b, [revoked, entry_b])) is True


def test_rejects_a_second_entry_without_signed_by() -> None:
    _, _, entry_a, _ = _rotated()
    rogue = Key()
    assert verify_key_registry(_registry(rogue, [entry_a, _entry(rogue, T1)])) is False


def test_rejects_duplicate_fingerprints() -> None:
    _, b, entry_a, entry_b = _rotated()
    assert verify_key_registry(_registry(b, [entry_a, entry_b, entry_b])) is False
    assert verify_key_registry(_registry(b, [entry_a, dict(entry_a), entry_b])) is False


def test_rejects_self_signed_entries_and_cycles() -> None:
    _, b, entry_a, entry_b = _rotated()
    c, d = Key(), Key()
    self_signed = _entry(c, T1, parent=c)
    assert verify_key_registry(_registry(b, [entry_a, self_signed, entry_b])) is False
    cycle = [entry_a, _entry(c, T1, parent=d), _entry(d, T1, parent=c)]
    assert verify_key_registry(_registry(d, cycle)) is False


def test_rejects_no_genesis_or_no_keys() -> None:
    _, b, _, entry_b = _rotated()
    assert verify_key_registry(_registry(b, [entry_b])) is False
    assert verify_key_registry(_registry(b, [])) is False


def test_returns_false_on_malformed_input() -> None:
    _, b, entry_a, entry_b = _rotated()
    registry = _registry(b, [entry_a, entry_b])
    no_server_id = {k: v for k, v in registry.items() if k != "serverId"}
    no_valid_from = {k: v for k, v in entry_a.items() if k != "validFrom"}
    cases = [
        None,
        {},
        {**registry, "keys": None},
        {**registry, "keys": [None]},
        {**registry, "signature": None},
        {**registry, "signature": "zz"},
        {**registry, "signature": "deadbeef"},
        {**registry, "signature": registry["signature"] + " "},
        _registry(b, [entry_a, {**entry_b, "signature": "not-hex"}]),
        _registry(b, [entry_a, {**entry_b, "signature": 7}]),
        _registry(b, [entry_a, {**entry_b, "signature": entry_b["signature"] + " "}]),
        {**registry, "keys": [{**entry_a, "publicKey": None}, entry_b]},
        _registry(b, [no_valid_from, entry_b]),
        no_server_id,
    ]
    for i, value in enumerate(cases):
        assert verify_key_registry(value) is False, f"case {i}"


def test_can_pin_the_genesis_fingerprint() -> None:
    _, b, entry_a, entry_b = _rotated()
    registry = _registry(b, [entry_a, entry_b])
    assert verify_key_registry(registry, genesis_fingerprint=entry_a["fingerprint"]) is True
    assert verify_key_registry(registry, genesis_fingerprint=entry_b["fingerprint"]) is False
    assert verify_key_registry(registry, genesis_fingerprint="") is False


@pytest.mark.parametrize("revoked_at", [T1, "2999-01-01T00:00:00Z", "not-a-date", ""])
def test_revoked_whatever_the_evaluation_time(revoked_at: str) -> None:
    a, b, entry_a, entry_b = _rotated()
    registry = _registry(b, [{**entry_a, "revokedAt": revoked_at}, entry_b])
    assert resolve_key(registry, a.public, at=MARCH)["status"] == "revoked"


def test_statuses_follow_the_evaluation_time() -> None:
    a, b, entry_a, entry_b = _rotated()
    registry = _registry(b, [entry_a, entry_b])

    def status(key: Key, at: datetime | None = None) -> str:
        return resolve_key(registry, key.public, at=at)["status"]

    assert status(a, MARCH) == "retired"
    assert status(a) == "expired"
    assert status(b) == "active"
    assert status(b, MARCH) == "not-yet-valid"
    assert status(a, datetime(2025, 1, 1, tzinfo=timezone.utc)) == "not-yet-valid"
    assert status(a, datetime(2026, 3, 1)) == "retired"  # naive means UTC
    assert status(Key()) == "unknown"


@pytest.mark.parametrize("bad", ["never", "foo 2014", "2025-01-01", "2025-13-01T00:00:00Z", ""])
def test_unparsable_validity_timestamps_fail_closed(bad: str) -> None:
    a, b, entry_a, entry_b = _rotated()

    def status(**patch: str) -> str:
        registry = _registry(b, [{**entry_a, **patch}, entry_b])
        return resolve_key(registry, a.public, at=MARCH)["status"]

    assert status(validFrom=bad) == "not-yet-valid"
    assert status(validUntil=bad) == "expired"


@pytest.mark.parametrize(
    "valid_from",
    [
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00.1Z",
        "2026-01-01T00:00:00.123456789Z",
        "2026-01-01T02:00:00.123+02:00",
    ],
)
def test_parses_rfc_3339_timestamps(valid_from: str) -> None:
    a, b, entry_a, entry_b = _rotated()
    registry = _registry(b, [{**entry_a, "validFrom": valid_from}, entry_b])
    assert resolve_key(registry, a.public, at=MARCH)["status"] == "retired"


def test_upper_case_hex_does_not_hide_a_revocation():
    a, b, old, new = _rotated()
    registry = _registry(b, [{**old, "revokedAt": T1}, new])
    assert resolve_key(registry, a.public.upper())["status"] == "revoked"


def test_public_key_must_be_lower_case_hex():
    key = Key()
    key.public = key.public.upper()
    key.fingerprint = fingerprint_key(key.public)
    assert verify_key_registry(_registry(key, [_entry(key, T0)])) is False
