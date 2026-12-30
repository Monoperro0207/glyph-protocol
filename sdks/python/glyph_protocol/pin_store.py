"""PinStore — persistent record of approved tool cards."""
from __future__ import annotations

import json
import os
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Iterator, Optional, Protocol


@dataclass
class Pin:
    tool_name: str
    approved_at: str
    card: dict
    revoked_at: Optional[str] = None
    revoke_reason: Optional[str] = None

    def to_dict(self) -> dict:
        d = {
            "toolName": self.tool_name,
            "approvedAt": self.approved_at,
            "card": self.card,
        }
        if self.revoked_at is not None:
            d["revokedAt"] = self.revoked_at
        if self.revoke_reason is not None:
            d["revokeReason"] = self.revoke_reason
        return d

    @classmethod
    def from_dict(cls, d: dict) -> "Pin":
        return cls(
            tool_name=d["toolName"],
            approved_at=d["approvedAt"],
            card=d["card"],
            revoked_at=d.get("revokedAt"),
            revoke_reason=d.get("revokeReason"),
        )


class PinStore(Protocol):
    """What `Client` needs from a pin store.

    One that several processes or threads write should also have an `update`
    like `FilePinStore.update()`: `approve_card()` uses it when it is there.
    """

    def get(self, tool_name: str) -> Optional[Pin]: ...

    def put(self, pin: Pin) -> None: ...


class MemoryPinStore:
    """In-memory pin store. Convenient for tests; lost on process restart."""

    def __init__(self) -> None:
        self._pins: dict[str, Pin] = {}

    def get(self, tool_name: str) -> Optional[Pin]:
        return self._pins.get(tool_name)

    def put(self, pin: Pin) -> None:
        self._pins[pin.tool_name] = pin

    def all(self) -> list[Pin]:
        return list(self._pins.values())


@contextmanager
def _exclusive(path: str) -> Iterator[None]:
    """Holds an exclusive lock on `path`, across threads and processes.

    The operating system releases it if the process dies, so the file stays.
    """
    with open(path, "a+b") as f:
        if os.name == "nt":
            import msvcrt

            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_LOCK, 1)  # type: ignore[attr-defined]
            try:
                yield
            finally:
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)  # type: ignore[attr-defined]
        else:
            import fcntl

            fcntl.flock(f, fcntl.LOCK_EX)
            try:
                yield
            finally:
                # Closing is not enough: a child forked meanwhile holds the file open.
                fcntl.flock(f, fcntl.LOCK_UN)


class FilePinStore:
    """JSON-on-disk pin store with atomic writes (write-to-temp + rename).

    Writers take turns on `<path>.flock`, so none undoes what another recorded.
    """

    def __init__(self, path: str) -> None:
        self.path = path

    def _load(self) -> dict[str, Pin]:
        if not os.path.exists(self.path):
            return {}
        with open(self.path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return {p["toolName"]: Pin.from_dict(p) for p in data.get("pins", [])}

    def get(self, tool_name: str) -> Optional[Pin]:
        return self._load().get(tool_name)

    def all(self) -> list[Pin]:
        return list(self._load().values())

    def put(self, pin: Pin) -> None:
        self.update(pin.tool_name, lambda _: pin)

    def update(self, tool_name: str, change: Callable[[Optional[Pin]], Pin]) -> Pin:
        """Replaces the pin with `change(current pin)`, with no other write in between.

        Nothing is written if `change` raises. It must not use the store.
        """
        with _exclusive(f"{self.path}.flock"):
            pins = self._load()
            pin = pins[tool_name] = change(pins.get(tool_name))
            self._save(pins)
            return pin

    def _save(self, pins: dict[str, Pin]) -> None:
        payload = {"version": 1, "pins": [p.to_dict() for p in pins.values()]}
        dirname = os.path.dirname(self.path) or "."
        fd, tmp = tempfile.mkstemp(dir=dirname, prefix=".pins-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
                f.write("\n")
            os.replace(tmp, self.path)
        except Exception:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise

    @staticmethod
    def now() -> str:
        return datetime.now(timezone.utc).isoformat()
