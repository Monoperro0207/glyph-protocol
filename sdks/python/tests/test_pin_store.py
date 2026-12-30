"""FilePinStore: what one writer records is not lost to another."""
from __future__ import annotations

import multiprocessing
import os
import signal
import time
from pathlib import Path

import pytest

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


@pytest.mark.skipif(not hasattr(os, "fork"), reason="needs fork")
def test_a_child_forked_during_a_write_does_not_keep_the_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = FilePinStore(str(tmp_path / "pins.json"))
    save, children = FilePinStore._save, []

    def fork_and_save(self: FilePinStore, pins: dict) -> None:
        pid = os.fork()
        if pid == 0:
            time.sleep(8)
            os._exit(0)
        children.append(pid)
        save(self, pins)

    monkeypatch.setattr(FilePinStore, "_save", fork_and_save)
    store.put(Pin(tool_name="a", approved_at="t", card={}))
    monkeypatch.setattr(FilePinStore, "_save", save)
    try:
        started = time.monotonic()
        store.put(Pin(tool_name="b", approved_at="t", card={}))
        assert time.monotonic() - started < 4
    finally:
        os.kill(children[0], signal.SIGKILL)
        os.waitpid(children[0], 0)


def test_an_update_that_raises_changes_nothing_and_frees_the_lock(tmp_path: Path) -> None:
    store = FilePinStore(str(tmp_path / "pins.json"))
    store.put(Pin(tool_name="a", approved_at="t", card={}))

    def refuse(existing: object) -> Pin:
        raise RuntimeError("no")

    with pytest.raises(RuntimeError):
        store.update("a", refuse)
    store.put(Pin(tool_name="b", approved_at="t", card={}))
    assert [p.tool_name for p in store.all()] == ["a", "b"]
