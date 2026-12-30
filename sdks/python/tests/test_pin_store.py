"""FilePinStore: what one writer records is not lost to another."""
from __future__ import annotations

import multiprocessing
from pathlib import Path

from glyph_protocol import FilePinStore, Pin


def _write(path: str, who: str) -> None:
    store = FilePinStore(path)
    for i in range(25):
        store.put(Pin(tool_name=f"{who}-{i}", approved_at="t", card={}))


def test_writers_in_several_processes_do_not_lose_pins(tmp_path: Path) -> None:
    path = str(tmp_path / "pins.json")
    context = multiprocessing.get_context("spawn")
    writers = [context.Process(target=_write, args=(path, who)) for who in "abc"]
    for writer in writers:
        writer.start()
    for writer in writers:
        writer.join(60)
        assert writer.exitcode == 0
    assert len(FilePinStore(path).all()) == 75


def test_an_empty_revocation_survives_a_save(tmp_path: Path) -> None:
    # call() treats any revoked_at other than None as a revocation.
    store = FilePinStore(str(tmp_path / "pins.json"))
    store.put(Pin(tool_name="a", approved_at="t", card={}, revoked_at="", revoke_reason=""))
    store.put(Pin(tool_name="b", approved_at="t", card={}))
    pin = store.get("a")
    assert pin is not None and pin.revoked_at == ""
