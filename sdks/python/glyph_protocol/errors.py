"""Errors the client raises when a check fails. Mirrors `@glyphp/client`."""
from __future__ import annotations

from typing import Optional


class GlyphVerificationError(Exception):
    """A card, a receipt or a key registry failed verification."""

    def __init__(self, subject: str, problem: str = "failed verification") -> None:
        super().__init__(f"{subject} {problem}")


class GlyphKeyRegistryError(GlyphVerificationError):
    """The server's key registry cannot be relied on (RFC-0001).

    `reason` is 'rolled_back' (it does not extend the one accepted before),
    'disappeared' (there was one, now a 404) or 'lookup_failed' (call() could
    not get a valid one, see `__cause__`). The first two can mean that someone
    is hiding a revocation. If the provider confirms it started over, use a new
    client.
    """

    def __init__(self, subject: str, problem: str, reason: str) -> None:
        super().__init__(subject, problem)
        self.reason = reason


class GlyphNotApprovedError(Exception):
    """The tool has no pin (`status` 'new') or no longer matches it ('changed')."""

    def __init__(self, tool_name: str, status: str) -> None:
        super().__init__(
            f'Tool "{tool_name}" is not approved: review its card and call approve_card()'
            if status == "new"
            else f'Tool "{tool_name}" changed since approval: review its card and approve it again'
        )
        self.tool_name = tool_name
        self.status = status


class GlyphRevokedError(Exception):
    """The consumer revoked the tool's pin."""

    def __init__(self, tool_name: str, reason: Optional[str] = None) -> None:
        super().__init__(
            f'Tool "{tool_name}" was revoked{f" ({reason})" if reason else ""}: reinstate it '
            "with approve_card(card, reinstate=True) after review"
        )
        self.tool_name = tool_name
        self.reason = reason


class GlyphKeyRevokedError(Exception):
    """The key that signed the tool's card was revoked (RFC-0001).

    `reason` is the registry's own text. It is untrusted, so not in the message.
    """

    def __init__(self, tool_name: str, public_key: str, reason: Optional[str] = None) -> None:
        super().__init__(
            f'The key that signed "{tool_name}" was revoked: the call was not sent. Approve the '
            "tool again once the provider serves it under a new key"
        )
        self.tool_name = tool_name
        self.public_key = public_key
        self.reason = reason
