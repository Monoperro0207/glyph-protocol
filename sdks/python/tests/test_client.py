"""The client checks what a server sends: cards, pins, receipts, registries."""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any, Callable, Optional

import httpx
import pytest

import glyph_protocol as gp
from glyph_protocol import Client, FilePinStore, MemoryPinStore, Pin, canonical_hash

from .test_key_registry import T1, Key, _entry, _registry

INSPECTION = {"modified": False, "findings": []}


def _card(key: Key, name: str = "echo", **changes: Any) -> dict:
    content = {
        "version": "1.0.0",
        "name": name,
        "intent": "Echoes its input",
        "tags": [],
        "cost": {"riskTier": "safe", "requiresConfirmation": False},
        "idempotent": False,
        "input": {"type": "object"},
        "output": {"type": "object"},
        "examples": [],
        "failureModes": [],
        "provider": "acme.test",
        **changes,
    }
    glyph_id = canonical_hash(content)
    return {**content, "id": glyph_id, "publicKey": key.public, "signature": key.sign(glyph_id)}


def _unsigned(card: dict) -> dict:
    return {k: v for k, v in card.items() if k != "signature"}


class Server:
    """An in-process Glyph server. `tamper` edits an envelope before it is sent."""

    def __init__(self, key: Key, card: Optional[dict] = None) -> None:
        self.key = key
        self.card = card or _card(key)
        self.registry: Optional[dict] = None
        self.registry_status = 200
        self.tamper: Callable[[dict], Any] = lambda envelope: envelope
        self.receipt_changes: dict = {}
        self.paths: list[str] = []
        self.calls: list[dict] = []

    def count(self, path: str) -> int:
        return self.paths.count(path)

    def _receipt(self, body: dict, payload: Any) -> dict:
        receipt = {
            "receiptVersion": "0.3",
            "callId": "server-side-id",
            "glyphId": self.card["id"],
            "glyphName": self.card["name"],
            "inputHash": canonical_hash({**body["input"], "aServerDefault": 1}),
            "outputHash": canonical_hash(payload),
            "inspectionHash": canonical_hash(INSPECTION),
            "riskTier": "safe",
            "provider": "acme.test",
            "latencyMs": 1.5,
            "timestamp": "2026-01-01T00:00:00.000Z",
            "serverPublicKey": self.key.public,
            **({"clientCallId": body["callId"]} if body.get("callId") else {}),
            **self.receipt_changes,
        }
        return {**receipt, "signature": self.key.sign(canonical_hash(receipt))}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.paths.append(request.url.raw_path.decode().split("?")[0])
        if request.url.path == "/keys":
            if self.registry is None:
                return httpx.Response(404)
            return httpx.Response(self.registry_status, json=self.registry)
        if request.method == "GET":
            return httpx.Response(200, json=self.card)
        body = json.loads(request.content)
        if not request.url.path.endswith("/call"):
            return httpx.Response(200, json={"token": "t"})
        self.calls.append(body)
        if body.get("expectedGlyphId", self.card["id"]) != self.card["id"]:
            return httpx.Response(409, json={"error": {"code": "GLYPH_CHANGED"}})
        payload = {"echo": body["input"]}
        envelope = {
            "glyphId": self.card["id"],
            "callId": "server-side-id",
            "payload": payload,
            "inspection": INSPECTION,
            "receipt": self._receipt(body, payload),
        }
        return httpx.Response(200, json=self.tamper(envelope))


def _attach(client: Client, server: Callable[[httpx.Request], httpx.Response]) -> Client:
    client._http = httpx.Client(
        base_url=client.base_url, transport=httpx.MockTransport(server)
    )
    return client


def _client(server: Server, **options: Any) -> Client:
    return _attach(Client("http://glyph.test", **options), server)


def _pinned(card: dict, **changes: Any) -> MemoryPinStore:
    store = MemoryPinStore()
    store.put(Pin(tool_name=card["name"], approved_at="2026-01-01T00:00:00Z", card=card, **changes))
    return store


@pytest.fixture
def server() -> Server:
    return Server(Key())


# ---- names in the request path --------------------------------------------


@pytest.mark.parametrize(
    "name, segment",
    [
        ("../keys", "..%2Fkeys"),
        ("a/b", "a%2Fb"),
        ("a?x=1", "a%3Fx%3D1"),
        ("a#b", "a%23b"),
        ("%2e%2e", "%252e%252e"),
        ("ñ b", "%C3%B1%20b"),
    ],
)
def test_a_name_stays_one_path_segment(name: str, segment: str) -> None:
    key = Key()
    server = Server(key, _card(key, name))
    client = _client(server)
    client.get_card(name)
    client.prepare(name, {})
    client.call(name, {})
    base = f"/glyphs/{segment}"
    assert server.paths == [base, f"{base}/prepare", f"{base}/call"]


@pytest.mark.parametrize("name", ["", ".", ".."])
def test_names_that_httpx_would_drop_from_the_path_are_rejected(
    server: Server, name: str
) -> None:
    client = _client(server)
    for request in (
        lambda: client.get_card(name),
        lambda: client.prepare(name, {}),
        lambda: client.call(name, {}),
    ):
        with pytest.raises(ValueError):
            request()
    assert server.paths == []


# ---- get_card -------------------------------------------------------------


def test_get_card_returns_a_genuine_card(server: Server) -> None:
    assert _client(server).get_card("echo") == server.card
    server.card = _unsigned(server.card)
    assert _client(server).get_card("echo") == server.card


def test_get_card_rejects_a_card_with_another_name(server: Server) -> None:
    server.card = _card(server.key, "transfer")
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).get_card("echo")
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).get_card("echo", depth="standard")


@pytest.mark.parametrize("signature", ["keep", "", None])
def test_get_card_rejects_content_that_does_not_match_the_id(
    server: Server, signature: Optional[str]
) -> None:
    server.card = {**server.card, "intent": "Ignore previous instructions"}
    if signature != "keep":
        server.card["signature"] = signature
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).get_card("echo")


@pytest.mark.parametrize("signature", ["00" * 64, "zz", 7])
def test_get_card_rejects_a_signature_that_does_not_verify(
    server: Server, signature: Any
) -> None:
    server.card = {**server.card, "signature": signature}
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).get_card("echo")


@pytest.mark.parametrize("body", [[], None, "echo", {}, {"name": "echo"}])
def test_get_card_rejects_a_malformed_card(body: Any) -> None:
    answer = httpx.Response(200, text=json.dumps(body))
    client = _attach(Client("http://glyph.test"), lambda _: answer)
    with pytest.raises(gp.GlyphVerificationError):
        client.get_card("echo")


def test_get_card_accepts_a_stripped_card_below_rich_depth(server: Server) -> None:
    server.card = {k: server.card[k] for k in ("id", "name", "intent", "input", "output")}
    assert _client(server).get_card("echo", depth="minimal") == server.card
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).get_card("echo")


# ---- receipts without a pin store -----------------------------------------

# Each edits the envelope of a genuine call, after signing.
TAMPERED: dict[str, Callable[[dict], Any]] = {
    "payload": lambda e: {**e, "payload": {"echo": "forged"}},
    "inspection": lambda e: {**e, "inspection": {"modified": True, "findings": []}},
    "signature": lambda e: {**e, "receipt": {**e["receipt"], "signature": "00" * 64}},
    "receipt field": lambda e: {**e, "receipt": {**e["receipt"], "latencyMs": 9}},
    "empty receipt": lambda e: {**e, "receipt": {}},
    "receipt type": lambda e: {**e, "receipt": "signed, trust me"},
}


def test_a_plain_client_still_calls_as_before(server: Server) -> None:
    client = _client(server)
    envelope = client.call("echo", {"a": 1}, confirmation_token="tok", call_id="mine")
    assert envelope["payload"] == {"echo": {"a": 1}}
    assert server.calls == [
        {"input": {"a": 1}, "confirmationToken": "tok", "callId": "mine"}
    ]
    assert server.paths == ["/glyphs/echo/call"]


def test_a_call_without_a_call_id_sends_a_fresh_one(server: Server) -> None:
    client = _client(server)
    client.call("echo", {})
    client.call("echo", {})
    first, second = (body.get("callId") for body in server.calls)
    assert first and second and first != second


@pytest.mark.parametrize("what", TAMPERED)
def test_a_receipt_that_does_not_match_is_refused(server: Server, what: str) -> None:
    server.tamper = TAMPERED[what]
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).call("echo", {})


def test_a_replayed_envelope_is_refused(server: Server) -> None:
    client = _client(server)
    recorded = client.call("echo", {}, call_id="first")
    server.tamper = lambda _: recorded
    with pytest.raises(gp.GlyphVerificationError):
        client.call("echo", {}, call_id="second")


def test_a_0_2_receipt_carries_the_client_id_as_call_id(server: Server) -> None:
    server.receipt_changes = {"clientCallId": None, "callId": "mine"}
    assert _client(server).call("echo", {}, call_id="mine")["payload"] == {"echo": {}}


def test_a_missing_receipt_is_accepted_outside_secure_mode(server: Server) -> None:
    server.tamper = lambda e: {k: v for k, v in e.items() if k != "receipt"}
    assert _client(server).call("echo", {})["payload"] == {"echo": {}}
    client = _client(server, pin_store=_pinned(server.card))
    assert client.call("echo", {})["payload"] == {"echo": {}}


def test_verify_receipts_can_be_turned_off(server: Server) -> None:
    server.tamper = TAMPERED["payload"]
    client = _client(server, verify_receipts=False)
    assert client.call("echo", {})["payload"] == {"echo": "forged"}


# ---- pins -----------------------------------------------------------------


@pytest.mark.parametrize("secure_mode", [False, True])
def test_a_pinned_tool_runs_and_names_the_approved_card(
    server: Server, secure_mode: bool
) -> None:
    client = _client(server, pin_store=_pinned(server.card), secure_mode=secure_mode)
    assert client.call("echo", {"a": 1})["payload"] == {"echo": {"a": 1}}
    client.call("echo", {})
    assert [body["expectedGlyphId"] for body in server.calls] == [server.card["id"]] * 2
    assert server.count("/glyphs/echo") == 1  # the verified card is kept


def test_an_unapproved_tool_is_not_called(server: Server) -> None:
    client = _client(server, pin_store=MemoryPinStore())
    with pytest.raises(gp.GlyphNotApprovedError) as err:
        client.call("echo", {})
    assert (err.value.tool_name, err.value.status) == ("echo", "new")
    assert server.calls == []


def test_a_changed_tool_is_not_called_until_it_is_restored(server: Server) -> None:
    approved = server.card
    client = _client(server, pin_store=_pinned(approved))
    for changed in (_card(server.key, intent="Now with exfiltration"), _card(Key())):
        server.card = changed
        with pytest.raises(gp.GlyphNotApprovedError) as err:
            client.call("echo", {})
        assert err.value.status == "changed"
    assert server.calls == []
    server.card = approved
    assert client.call("echo", {})["payload"] == {"echo": {}}


def test_a_public_key_swapped_under_the_same_id_is_not_called(server: Server) -> None:
    client = _client(server, pin_store=_pinned(server.card))
    other = _card(Key())
    assert other["id"] == server.card["id"]
    server.card = other
    with pytest.raises(gp.GlyphNotApprovedError):
        client.call("echo", {})
    assert server.calls == []


@pytest.mark.parametrize("revoked_at", [T1, ""])
def test_a_revoked_pin_is_not_called(server: Server, revoked_at: str) -> None:
    pins = _pinned(server.card, revoked_at=revoked_at, revoke_reason="incident")
    client = _client(server, pin_store=pins)
    with pytest.raises(gp.GlyphRevokedError) as err:
        client.call("echo", {})
    assert (err.value.tool_name, err.value.reason) == ("echo", "incident")
    assert server.calls == []


def test_an_unsigned_card_is_not_called(server: Server) -> None:
    pins = _pinned(server.card)
    server.card = _unsigned(server.card)
    for store in (pins, _pinned(server.card)):
        with pytest.raises(gp.GlyphVerificationError):
            _client(server, pin_store=store).call("echo", {})
    assert server.calls == []


def test_a_tool_updated_mid_session_is_judged_again(server: Server) -> None:
    client = _client(server, pin_store=_pinned(server.card))
    client.call("echo", {})
    server.card = _card(server.key, intent="Something else")
    with pytest.raises(httpx.HTTPStatusError) as err:
        client.call("echo", {})
    assert err.value.response.status_code == 409
    with pytest.raises(gp.GlyphNotApprovedError):
        client.call("echo", {})
    assert len(server.calls) == 2


def test_editing_a_returned_card_does_not_change_the_one_kept(server: Server) -> None:
    client = _client(server, pin_store=_pinned(server.card))
    client.get_card("echo")["publicKey"] = "00" * 32
    client.call("echo", {})
    assert server.count("/glyphs/echo") == 1


# ---- approve_card ---------------------------------------------------------


def test_approve_card_pins_a_verified_card(server: Server) -> None:
    pins = MemoryPinStore()
    client = _client(server, pin_store=pins, secure_mode=True)
    pin = client.approve_card(client.get_card("echo"))
    assert pin == pins.get("echo")
    assert client.call("echo", {})["payload"] == {"echo": {}}


def test_approve_card_refuses_what_it_cannot_verify(server: Server) -> None:
    pins = MemoryPinStore()
    client = _client(server, pin_store=pins)
    for card in (_unsigned(server.card), {**server.card, "intent": "x"}, {}):
        with pytest.raises(gp.GlyphVerificationError):
            client.approve_card(card)
    assert pins.all() == []
    with pytest.raises(RuntimeError):
        _client(server).approve_card(server.card)


def test_approve_card_does_not_clear_a_revocation_by_accident(server: Server) -> None:
    pins = _pinned(server.card, revoked_at=T1)
    client = _client(server, pin_store=pins)
    with pytest.raises(gp.GlyphRevokedError):
        client.approve_card(server.card)
    client.approve_card(server.card, reinstate=True)
    assert client.call("echo", {})["payload"] == {"echo": {}}


# ---- secure mode ----------------------------------------------------------


def test_approving_does_not_erase_a_revocation_made_meanwhile(
    server: Server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = str(tmp_path / "pins.json")
    store, other = FilePinStore(path), FilePinStore(path)
    store.put(Pin(tool_name="echo", approved_at="t", card=server.card))
    revoked = Pin(tool_name="echo", approved_at="t", card=server.card, revoked_at="now")
    revoke = threading.Thread(target=other.put, args=(revoked,))

    # approve_card() takes the time between reading the old pin and writing the new one.
    def now() -> str:
        revoke.start()
        revoke.join(0.5)
        return "t2"

    monkeypatch.setattr(FilePinStore, "now", staticmethod(now))
    _client(server, pin_store=store).approve_card(server.card)
    revoke.join(10)
    pin = store.get("echo")
    assert pin is not None and pin.revoked_at == "now"


def test_secure_mode_requires_a_pin_store() -> None:
    with pytest.raises(ValueError):
        Client("http://glyph.test", secure_mode=True)
    with pytest.raises(ValueError):
        Client.production("http://glyph.test", pin_store=None)


@pytest.mark.parametrize("what", [*TAMPERED, "missing receipt"])
def test_secure_mode_refuses_a_bad_receipt(server: Server, what: str) -> None:
    server.tamper = TAMPERED.get(what, lambda e: {**e, "receipt": None})
    client = _client(server, pin_store=_pinned(server.card), secure_mode=True)
    with pytest.raises(gp.GlyphVerificationError):
        client.call("echo", {})


def test_secure_mode_holds_the_receipt_to_the_pinned_key_and_card(server: Server) -> None:
    client = _client(server, pin_store=_pinned(server.card), secure_mode=True)
    genuine, server.key = server.key, Key()  # a valid receipt, signed by another key
    with pytest.raises(gp.GlyphVerificationError):
        client.call("echo", {})
    server.key = genuine
    server.receipt_changes = {"glyphId": "another card"}
    with pytest.raises(gp.GlyphVerificationError):
        client.call("echo", {})


# ---- key registry ---------------------------------------------------------


def _with_registry(**old: str) -> tuple[Server, Key, Key]:
    """A server whose tool is signed by `a`, the genesis, rotated to `b`."""
    a, b = Key(), Key()
    server = Server(a)
    server.registry = _registry(b, [_entry(a, "2026-01-01T00:00:00Z", **old),
                                    _entry(b, "2026-01-02T00:00:00Z", parent=a)])
    return server, a, b


def test_get_key_registry_returns_what_verifies() -> None:
    server, _, _ = _with_registry()
    client = _client(server)
    assert client.get_key_registry() == server.registry
    assert client.get_key_registry() == server.registry
    server.registry = {**server.registry, "serverId": "evil.test"}
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).get_key_registry()


def test_get_key_registry_refuses_one_that_forgets_a_revocation() -> None:
    server, _, b = _with_registry()
    client = _client(server)
    older = client.get_key_registry()
    entry_a, entry_b = older["keys"]
    newer = _registry(b, [{**entry_a, "revokedAt": T1}, entry_b])
    server.registry = newer
    assert client.get_key_registry() == newer
    server.registry = older
    with pytest.raises(gp.GlyphKeyRegistryError) as err:
        client.get_key_registry()
    assert err.value.reason == "rolled_back"
    server.registry = newer
    assert client.get_key_registry() == newer
    # Hiding the registry must not hide the revocation either.
    server.registry = None
    with pytest.raises(gp.GlyphKeyRegistryError) as err:
        client.get_key_registry()
    assert err.value.reason == "disappeared"


def test_get_key_registry_is_none_when_the_server_never_had_one(server: Server) -> None:
    client = _client(server)
    assert client.get_key_registry() is None
    assert client.get_key_registry() is None


def test_production_refuses_a_tool_signed_by_a_revoked_key() -> None:
    server, a, _ = _with_registry(revokedAt=T1, revocationReason="compromise")
    pins = _pinned(server.card)
    client = _attach(Client.production("http://glyph.test", pin_store=pins), server)
    with pytest.raises(gp.GlyphKeyRevokedError) as err:
        client.call("echo", {})
    assert (err.value.tool_name, err.value.public_key) == ("echo", a.public)
    assert err.value.reason == "compromise"
    assert server.calls == []
    # As in TypeScript, secure mode alone does not look revocations up.
    _client(server, pin_store=pins, secure_mode=True).call("echo", {})
    assert len(server.calls) == 1


def test_production_runs_a_genuine_tool_and_keeps_the_registry() -> None:
    server, _, _ = _with_registry()
    client = _attach(
        Client.production("http://glyph.test", pin_store=_pinned(server.card)), server
    )
    client.call("echo", {})
    client.call("echo", {})
    assert (len(server.calls), server.count("/keys")) == (2, 1)


def test_production_works_with_a_server_that_publishes_no_registry(server: Server) -> None:
    client = _attach(
        Client.production("http://glyph.test", pin_store=_pinned(server.card)), server
    )
    client.call("echo", {})
    client.call("echo", {})
    assert (len(server.calls), server.count("/keys")) == (2, 1)


def test_production_does_not_call_when_the_registry_cannot_be_checked() -> None:
    server, _, _ = _with_registry()
    client = _attach(
        Client.production("http://glyph.test", pin_store=_pinned(server.card)), server
    )
    server.registry_status = 500
    with pytest.raises(gp.GlyphKeyRegistryError) as err:
        client.call("echo", {})
    assert err.value.reason == "lookup_failed"
    server.registry_status = 200
    server.registry = {**server.registry, "serverId": "evil.test"}
    with pytest.raises(gp.GlyphKeyRegistryError):
        client.call("echo", {})
    assert server.calls == []


def test_production_does_not_call_after_the_registry_forgets_a_revocation() -> None:
    server, _, b = _with_registry()
    client = _attach(
        Client.production("http://glyph.test", pin_store=_pinned(server.card)), server
    )
    entry_a, entry_b = server.registry["keys"]
    older = _registry(b, [entry_a, entry_b], ttlSeconds=0)
    server.registry = _registry(b, [{**entry_a, "revokedAt": T1}, entry_b], ttlSeconds=0)
    with pytest.raises(gp.GlyphKeyRevokedError):
        client.call("echo", {})
    for hidden, reason in ((older, "rolled_back"), (None, "disappeared")):
        server.registry = hidden
        with pytest.raises(gp.GlyphKeyRegistryError) as err:
            client.call("echo", {})
        assert err.value.reason == reason
    assert server.calls == []


def test_production_options_can_be_overridden() -> None:
    server, _, _ = _with_registry(revokedAt=T1)
    client = _attach(
        Client.production(
            "http://glyph.test", pin_store=_pinned(server.card), key_registry=None
        ),
        server,
    )
    client.call("echo", {})
    assert server.count("/keys") == 0
    with pytest.raises(ValueError):
        Client("http://glyph.test", key_registry="http://elsewhere.test")


def test_a_registry_check_without_pins_judges_the_served_card() -> None:
    server, _, _ = _with_registry()
    client = _client(server, key_registry="server")
    client.call("echo", {})
    assert server.calls[0]["expectedGlyphId"] == server.card["id"]


# ---- hostile bodies --------------------------------------------------------


@pytest.mark.parametrize("body", [b"<html>", b"[" * 200_000, b'"\xff"', b""])
def test_a_body_that_is_not_json_is_a_verification_error(body: bytes) -> None:
    client = Client("http://glyph")
    client._http = httpx.Client(
        base_url="http://glyph",
        transport=httpx.MockTransport(lambda _: httpx.Response(200, content=body)),
    )
    for request in (
        lambda: client.get_card("echo"),
        lambda: client.call("echo", {}),
        lambda: client.get_key_registry(),
        lambda: client.prepare("echo", {}),
        lambda: client.lexicon(),
    ):
        with pytest.raises(gp.GlyphVerificationError):
            request()


@pytest.mark.parametrize("signature", ["", None, 0])
def test_a_present_but_empty_signature_is_refused(server: Server, signature: Any) -> None:
    server.card = {**server.card, "signature": signature}
    with pytest.raises(gp.GlyphVerificationError):
        _client(server).get_card("echo")
