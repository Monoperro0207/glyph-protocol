"""Glyph Protocol — Python SDK.

Verify cards, receipts and key registries; consume Glyph servers from
Python agents and tools. Implements Glyph Protocol 1.0.
"""
from .core import (
    canonicalize,
    canonical_hash,
    canonical_bytes,
    sanitize,
    fingerprint_key,
)
from .verify import (
    compute_keyless_subject_digest,
    verify_glyph,
    verify_receipt,
    verify_manifest,
    verify_key_registry,
    verify_key_registry_update,
    resolve_key,
)
from .errors import (
    GlyphKeyRegistryError,
    GlyphKeyRevokedError,
    GlyphNotApprovedError,
    GlyphRevokedError,
    GlyphVerificationError,
)
from .client import Client
from .pin_store import Pin, MemoryPinStore, FilePinStore

PROTOCOL_VERSION = "1.0"

__all__ = [
    "PROTOCOL_VERSION",
    "canonicalize",
    "canonical_hash",
    "canonical_bytes",
    "sanitize",
    "fingerprint_key",
    "compute_keyless_subject_digest",
    "verify_glyph",
    "verify_receipt",
    "verify_manifest",
    "verify_key_registry",
    "verify_key_registry_update",
    "resolve_key",
    "GlyphKeyRegistryError",
    "GlyphKeyRevokedError",
    "GlyphNotApprovedError",
    "GlyphRevokedError",
    "GlyphVerificationError",
    "Client",
    "Pin",
    "MemoryPinStore",
    "FilePinStore",
]
