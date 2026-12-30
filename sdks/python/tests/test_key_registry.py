"""KeyRegistry chain of trust and key resolution (RFC-0001)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import glyph_protocol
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


def _registry(active: Key, keys: list[dict], **changes: Any) -> dict:
    base = {
        "registryVersion": "1.0",
        "serverId": "acme.test",
        "active": active.fingerprint,
        "keys": keys,
        "issuedAt": T0,
        "ttlSeconds": 3600,
        **changes,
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
        _registry(b, [entry_a, entry_b], ttlSeconds=True),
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


# ---- updates --------------------------------------------------------------


def _extends(previous: Any, following: Any) -> bool:
    return glyph_protocol.verify_key_registry_update(previous, following)


def test_update_accepts_itself_new_entries_and_new_revocations() -> None:
    a, b, entry_a, entry_b = _rotated()
    c = Key()
    entry_c = _entry(c, T1, parent=b)
    first = _registry(a, [_entry(a, T0)])
    second = _registry(b, [entry_a, entry_b])
    revoked_a = {**entry_a, "revokedAt": T1, "revocationReason": "compromise"}
    third = _registry(c, [entry_c, {**entry_b, "revokedAt": T1}, revoked_a])
    assert _extends(first, first) is True
    assert _extends(first, second) is True  # `a` gained a validUntil
    assert _extends(second, third) is True
    assert _extends(first, third) is True


def test_update_rejects_a_lost_revocation() -> None:
    _, b, entry_a, entry_b = _rotated()
    before = _registry(b, [entry_a, entry_b])
    for revoked_at in (T1, "", False, 0):
        after = _registry(b, [{**entry_a, "revokedAt": revoked_at}, entry_b])
        assert _extends(before, after) is True
        assert _extends(after, before) is False
        null = _registry(b, [{**entry_a, "revokedAt": None}, entry_b])
        assert _extends(after, null) is False
        assert _extends(null, before) is True


def test_update_rejects_a_fork_that_leaves_an_entry_out() -> None:
    a, b, entry_a, entry_b = _rotated()
    seen = _registry(b, [{**entry_a, "revokedAt": T1}, entry_b])
    rogue = Key()
    fork = _registry(rogue, [_entry(a, T0), _entry(rogue, T1, parent=a)])
    assert verify_key_registry(fork) is True
    assert _extends(seen, fork) is False


def test_update_rejects_a_new_key_vouched_for_by_a_revoked_one() -> None:
    a, b, entry_a, entry_b = _rotated()
    seen = _registry(b, [{**entry_a, "revokedAt": T1}, entry_b])
    rogue, later = Key(), Key()
    entry_rogue = _entry(rogue, T1, parent=a)
    revoked_a = {**entry_a, "revokedAt": T1}
    # Every known entry and revocation is kept: only the new signer gives it away.
    for fork in (
        _registry(rogue, [revoked_a, entry_b, entry_rogue]),
        _registry(rogue, [revoked_a, {**entry_b, "revokedAt": T1}, entry_rogue]),
        _registry(later, [revoked_a, entry_b, entry_rogue, _entry(later, T1, parent=rogue)]),
    ):
        assert verify_key_registry(fork) is True
        assert _extends(seen, fork) is False


def test_update_rejects_another_genesis() -> None:
    _, b, entry_a, entry_b = _rotated()
    c = Key()
    # Every key of the first registry is there, under a new root.
    rerooted = _registry(c, [_entry(c, T0), _entry(b, T1, parent=c)])
    assert _extends(_registry(b, [_entry(b, T1)]), rerooted) is False
    other = Key()
    unrelated = _registry(other, [_entry(other, T0)])
    assert _extends(_registry(b, [entry_a, entry_b]), unrelated) is False


def test_update_rejects_changed_signed_fields() -> None:
    a, b, entry_a, entry_b = _rotated()
    c = Key()
    entry_c = _entry(c, T1, parent=b)
    before = _registry(c, [entry_a, entry_b, entry_c])
    moved = [
        [entry_a, _entry(b, T0, parent=a), entry_c],
        [entry_a, entry_b, _entry(c, T1, parent=a)],
    ]
    for keys in moved:
        after = _registry(c, keys)
        assert verify_key_registry(after) is True
        assert _extends(before, after) is False


def test_update_accepts_a_genesis_rebuilt_with_another_valid_from() -> None:
    a, b, entry_a, entry_b = _rotated()
    restarted = {**entry_a, "validFrom": T1}
    # One key, as a server that rebuilds its registry on every start.
    assert _extends(_registry(a, [_entry(a, T0)]), _registry(a, [_entry(a, T1)])) is True
    before = _registry(b, [entry_a, entry_b])
    assert _extends(before, _registry(b, [restarted, entry_b])) is True
    # The restart must not drop a revocation, nor touch what a parent signed.
    revoked = _registry(b, [{**entry_a, "revokedAt": T1}, entry_b])
    assert _extends(revoked, _registry(b, [restarted, entry_b])) is False
    assert _extends(revoked, _registry(b, [{**restarted, "revokedAt": T1}, entry_b])) is True
    assert _extends(before, _registry(b, [restarted, _entry(b, T0, parent=a)])) is False


def test_update_needs_both_registries_to_verify() -> None:
    _, b, entry_a, entry_b = _rotated()
    good = _registry(b, [entry_a, entry_b])
    for bad in (None, {}, [], {**good, "keys": None}, {**good, "serverId": "evil.test"}):
        assert _extends(good, bad) is False
        assert _extends(bad, good) is False
        assert _extends(bad, bad) is False
