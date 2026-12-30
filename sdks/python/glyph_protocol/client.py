"""Glyph Protocol client — discover, fetch cards, prepare, call."""
from __future__ import annotations

import copy
import time
import uuid
from typing import Any, Optional
from urllib.parse import quote

import httpx

from .core import canonical_hash
from .errors import (
    GlyphKeyRegistryError,
    GlyphKeyRevokedError,
    GlyphNotApprovedError,
    GlyphRevokedError,
    GlyphVerificationError,
)
from .pin_store import FilePinStore, Pin, PinStore
from .verify import (
    _compute_glyph_id,
    resolve_key,
    verify_glyph,
    verify_key_registry,
    verify_key_registry_update,
    verify_receipt,
)

PROTOCOL_VERSION = "1.0"

# How long call() relies on one look at the server's key registry, in seconds.
_REGISTRY_MAX_AGE = 3600
_NO_REGISTRY_MAX_AGE = 60


def _glyph_path(name: str, suffix: str = "") -> str:
    # `quote` leaves dots alone and httpx resolves dot segments, so these names
    # would reach another endpoint.
    if name in ("", ".", ".."):
        raise ValueError(f"Invalid glyph name: {name!r}")
    return f"/glyphs/{quote(name, safe='')}{suffix}"


def _json(res: httpx.Response, subject: str) -> Any:
    try:
        return res.json()
    except (ValueError, RecursionError) as err:  # not JSON, not UTF-8 or nested too deeply
        raise GlyphVerificationError(subject, "is not valid JSON") from err


def _card_verifies(card: Any, name: str, depth: str) -> bool:
    try:
        if card["name"] != name:
            return False
        # A server strips fields, and the signature, only below `rich`.
        if depth == "rich" and card["id"] != _compute_glyph_id(card):
            return False
        # An empty signature is present, and does not verify.
        return "signature" not in card or verify_glyph(card)
    except Exception:  # untrusted JSON: fail closed on any missing or odd value
        return False


def _receipt_matches(envelope: dict, call_id: str, card: Optional[dict] = None) -> bool:
    """True when the receipt is validly signed and describes this envelope and call.

    Only `card`, the one the caller approved, says who has to have signed it.
    """
    try:
        receipt = envelope["receipt"]
        if card is not None and (
            receipt["serverPublicKey"] != card["publicKey"] or receipt["glyphId"] != card["id"]
        ):
            return False
        inspection = envelope.get("inspection")
        # The server echoes the id we sent as `clientCallId` (RFC-0005); a 0.2
        # receipt carries it as `callId`. It stops a recorded envelope from
        # being replayed as this response.
        client_call_id = receipt.get("clientCallId")
        if client_call_id is None:
            client_call_id = receipt["callId"]
        return (
            verify_receipt(receipt)
            and canonical_hash(envelope["payload"]) == receipt["outputHash"]
            and canonical_hash({} if inspection is None else inspection)
            == receipt["inspectionHash"]
            and client_call_id == call_id
        )
    except Exception:  # untrusted JSON: fail closed on any missing or odd value
        return False


class Client:
    """HTTP client for a Glyph server. Mirrors `@glyphp/client.GlyphClient`.

    Always checked: the name, id and signature of a card, and that a receipt,
    when there is one, matches the response it came with.

    - `pin_store`: call() refuses a tool that has no pin, or whose card differs
      from the pinned one, before anything is sent.
    - `secure_mode`: requires a `pin_store`, and every response must carry a
      receipt signed by the pinned key for the pinned card.
    - `verify_receipts`: set to False to skip every receipt check.
    - `key_registry`: "server" makes call() refuse a tool whose signing key the
      server lists as revoked at `GET /keys`.

    `Client.production()` turns all of them on.
    """

    def __init__(
        self,
        base_url: str,
        *,
        auth_token: Optional[str] = None,
        timeout_seconds: float = 30.0,
        pin_store: Optional[PinStore] = None,
        secure_mode: bool = False,
        verify_receipts: bool = True,
        key_registry: Optional[str] = None,
    ) -> None:
        if secure_mode and pin_store is None:
            raise ValueError("secure_mode requires a pin_store (FilePinStore for persistence)")
        if key_registry not in (None, "server"):
            raise ValueError('key_registry must be "server" or None')
        self.base_url = base_url.rstrip("/")
        self._pins = pin_store
        self._secure_mode = secure_mode
        self._verify_receipts = verify_receipts
        self._check_revocations = key_registry == "server"
        # Signed cards that verified, by tool name.
        self._cards: dict[str, dict] = {}
        # The last key registry accepted, and until when call() relies on it.
        self._registry: Optional[dict] = None
        self._registry_fresh_until = 0.0
        headers = {"content-type": "application/json"}
        if auth_token:
            headers["authorization"] = f"Bearer {auth_token}"
        self._http = httpx.Client(
            base_url=self.base_url,
            timeout=timeout_seconds,
            headers=headers,
        )

    @classmethod
    def production(
        cls, base_url: str, *, pin_store: PinStore, **options: Any
    ) -> "Client":
        """A client with every check on. `options` are the constructor's.

        Only approved tools run, every receipt must verify against the pin, and
        a tool whose signing key the server lists as revoked is refused (a
        server that publishes no registry works). Use a `FilePinStore`.
        """
        if pin_store is None:
            raise ValueError("production() requires a pin_store (FilePinStore for persistence)")
        defaults = {"secure_mode": True, "verify_receipts": True, "key_registry": "server"}
        return cls(base_url, pin_store=pin_store, **{**defaults, **options})

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    # ---- discovery --------------------------------------------------------

    def health(self) -> dict:
        return _json(self._http.get("/health"), "The /health response")

    def handshake(
        self,
        *,
        consumer_id: str = "glyph-python",
        context_budget: int = 50_000,
        preferred_card_depth: str = "standard",
    ) -> dict:
        body = {
            "protocolVersion": PROTOCOL_VERSION,
            "consumerId": consumer_id,
            "contextBudget": context_budget,
            "preferredCardDepth": preferred_card_depth,
        }
        res = self._http.post("/handshake", json=body)
        res.raise_for_status()
        return _json(res, "The /handshake response")

    def lexicon(self) -> list[dict]:
        res = self._http.get("/lexicon")
        res.raise_for_status()
        return _json(res, "The /lexicon response")

    def get_card(self, name: str, *, depth: str = "rich") -> dict:
        """Fetches a card and checks it is the one asked for.

        Raises GlyphVerificationError if it has another name, its signature
        does not verify or, at depth `rich`, its id does not match its content.
        An unsigned card is returned: check `signature` before trusting it.
        """
        res = self._http.get(_glyph_path(name), params={"depth": depth})
        res.raise_for_status()
        card = _json(res, f'Card "{name}"')
        if not _card_verifies(card, name, depth):
            raise GlyphVerificationError(f'Card "{name}"')
        if card.get("signature"):
            self._cards[name] = copy.deepcopy(card)
        return card

    # ---- approval ---------------------------------------------------------

    def approve_card(self, card: dict, *, reinstate: bool = False) -> Pin:
        """Pins a card, so that call() runs exactly that content and key.

        This is the human approval step: call it after reviewing the card. The
        signature must verify. A revoked tool also needs `reinstate=True`.
        """
        if self._pins is None:
            raise RuntimeError("approve_card() needs a Client with a pin_store")
        name = card.get("name")
        if not card.get("signature") or not _card_verifies(card, name, "rich"):
            raise GlyphVerificationError(f'Card "{name}"')

        def approve(existing: Optional[Pin]) -> Pin:
            if existing and existing.revoked_at is not None and not reinstate:
                raise GlyphRevokedError(name, existing.revoke_reason)
            return Pin(tool_name=name, approved_at=FilePinStore.now(), card=copy.deepcopy(card))

        update = getattr(self._pins, "update", None)
        if update is not None:
            return update(name, approve)
        pin = approve(self._pins.get(name))
        self._pins.put(pin)
        return pin

    def _approved_card(self, name: str) -> Optional[dict]:
        """The card call() is held to, or None when nothing asks for one."""
        if self._pins is None:
            if not self._check_revocations:
                return None
            return self._cards.get(name) or self.get_card(name)
        pin = self._pins.get(name)
        if pin is None:
            raise GlyphNotApprovedError(name, "new")
        if pin.revoked_at is not None:
            raise GlyphRevokedError(name, pin.revoke_reason)
        approved = (pin.card.get("id"), pin.card.get("publicKey"))
        card = self._cards.get(name)
        if card is None or (card["id"], card.get("publicKey")) != approved:
            # Any other card is judged as the server serves it now.
            card = self.get_card(name)
        if (card["id"], card.get("publicKey")) != approved:
            raise GlyphNotApprovedError(name, "changed")
        if not card.get("signature"):
            raise GlyphVerificationError(f'Card "{name}"', "is not signed")
        return card

    # ---- key registry -----------------------------------------------------

    def get_key_registry(self) -> Optional[dict]:
        """Returns the server's KeyRegistry (RFC-0001), or None if 404.

        Raises GlyphVerificationError if the registry does not verify. Once
        this client has accepted one, raises GlyphKeyRegistryError if the next
        does not extend it or is gone: that could hide a revocation.
        """
        res = self._http.get("/keys")
        if res.status_code == 404:
            if self._registry is not None:
                raise GlyphKeyRegistryError(
                    "Key registry", "is no longer published (404)", "disappeared"
                )
            self._registry_fresh_until = time.monotonic() + _NO_REGISTRY_MAX_AGE
            return None
        res.raise_for_status()
        registry = _json(res, "Key registry")
        if not verify_key_registry(registry):
            raise GlyphVerificationError("Key registry")
        if self._registry is not None and not verify_key_registry_update(
            self._registry, registry
        ):
            raise GlyphKeyRegistryError(
                "Key registry", "does not extend the one seen before", "rolled_back"
            )
        self._registry = copy.deepcopy(registry)
        max_age = min(registry["ttlSeconds"], _REGISTRY_MAX_AGE)
        self._registry_fresh_until = time.monotonic() + max_age
        return registry

    def _ensure_key_not_revoked(self, name: str, card: dict) -> None:
        """Refuses a card signed by a key the server's registry lists as revoked.

        A key it does not list proceeds (RFC-0001 section 3). A lookup that
        fails stops the call: it cannot tell whether the key is still good.
        """
        public_key = card.get("publicKey")
        if not self._check_revocations or not public_key:
            return
        try:
            if time.monotonic() >= self._registry_fresh_until:
                self.get_key_registry()
            if self._registry is None:
                return
            found = resolve_key(self._registry, public_key)
        except Exception as err:
            raise GlyphKeyRegistryError(
                f'The key that signed "{name}"',
                f"could not be checked for revocation, so the call was not sent: {err}",
                err.reason if isinstance(err, GlyphKeyRegistryError) else "lookup_failed",
            ) from err
        if found["status"] == "revoked":
            raise GlyphKeyRevokedError(name, public_key, found["reason"])

    # ---- execution --------------------------------------------------------

    def prepare(self, name: str, input: dict) -> dict:
        res = self._http.post(_glyph_path(name, "/prepare"), json={"input": input})
        res.raise_for_status()
        return _json(res, f'The ticket for "{name}"')

    def call(
        self,
        name: str,
        input: dict,
        *,
        confirmation_token: Optional[str] = None,
        call_id: Optional[str] = None,
    ) -> dict:
        """Calls a glyph and returns the sealed envelope.

        Raises GlyphNotApprovedError, GlyphRevokedError, GlyphKeyRevokedError
        or GlyphKeyRegistryError before anything is sent. A GlyphVerificationError
        about the response or its receipt comes after the tool has run: do not
        retry it blindly.
        """
        path = _glyph_path(name, "/call")
        # Read once: the request names this card and the receipt is held to it.
        card = self._approved_card(name)
        if card is not None:
            self._ensure_key_not_revoked(name, card)
        call_id = call_id or str(uuid.uuid4())
        body: dict[str, Any] = {"input": input, "callId": call_id}
        if confirmation_token:
            body["confirmationToken"] = confirmation_token
        if card is not None:
            body["expectedGlyphId"] = card["id"]
        res = self._http.post(path, json=body)
        if res.status_code == 409:
            # Possibly GLYPH_CHANGED: judge the current card before the next call.
            self._cards.pop(name, None)
        res.raise_for_status()
        envelope = _json(res, f'The response of "{name}"')
        fields = envelope if isinstance(envelope, dict) else {}
        # A server that ignores `expectedGlyphId` may have run another card.
        if card is not None and fields.get("glyphId") != card["id"]:
            self._cards.pop(name, None)
        if self._verify_receipts:
            # Without secure mode there may be no approved key to hold the
            # receipt to, so it only has to be consistent, and may be missing.
            if self._secure_mode:
                matches = _receipt_matches(fields, call_id, card)
            else:
                matches = fields.get("receipt") is None or _receipt_matches(fields, call_id)
            if not matches:
                raise GlyphVerificationError(f'Receipt for "{name}"')
        return envelope
