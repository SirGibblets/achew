"""Tests for the opt-in audio file cache (app/services/audio_cache.py) and the download step that uses it."""

import errno
import os
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import pytest

from app.models.abs import AudioFile, AudioFileMetadata
from app.models.enums import Step
from app.services import audio_cache as audio_cache_module
from app.services.audio_cache import ENV_VAR, AudioCache
from app.services.processing_pipeline import ProcessingPipeline, _download_summary

AUDIO = b"audio bytes"
STALE = b"old"
SECOND = b"second file"


def audio_file(ino: str, rel_path: str = "book/part 1.mp3", size: int = len(AUDIO)) -> AudioFile:
    return AudioFile(
        ino=ino,
        mimeType="audio/mpeg",
        duration=60.0,
        metadata=AudioFileMetadata(filename="part 1.mp3", ext=".mp3", relPath=rel_path, size=size),
    )


class RecordingABSService:
    """Stands in for ABSService: writes a canned payload instead of downloading.

    ``fail_for`` marks download targets that must fail the way a full disk does:
    part of the payload lands and False is returned, leaving the partial file.
    """

    def __init__(
        self,
        payloads: Dict[str, bytes],
        fail_for: Optional[Callable[[str], bool]] = None,
        on_call: Optional[Callable[[], None]] = None,
    ):
        self.payloads = payloads
        self.fail_for = fail_for
        self.on_call = on_call
        self.calls: List[Tuple[str, str, str]] = []

    async def download_audio_file(self, book_id, ino, output_path, progress_callback=None, cancellation_check=None):
        self.calls.append((book_id, ino, output_path))
        if self.on_call is not None:
            self.on_call()
        payload = self.payloads[ino]
        if self.fail_for is not None and self.fail_for(output_path):
            Path(output_path).write_bytes(payload[: len(payload) // 2])
            return False
        Path(output_path).write_bytes(payload)
        if cancellation_check is not None and cancellation_check():
            Path(output_path).unlink(missing_ok=True)
            return False
        if progress_callback:
            progress_callback(len(payload), len(payload))
        return True


async def run_download(
    monkeypatch,
    tmp_path: Path,
    cache_dir: Optional[Path],
    files: List[AudioFile],
    service: Optional[RecordingABSService] = None,
):
    """Run the download step with the cache pointed at ``cache_dir`` (None leaves caching off).

    Returns the step's result, the bytes available at each downloaded path, the
    service's download calls and the progress updates the step emitted; the
    session temp dir is cleaned up afterwards.
    """
    if cache_dir is None:
        monkeypatch.delenv(ENV_VAR, raising=False)
    else:
        monkeypatch.setenv(ENV_VAR, str(cache_dir))

    updates: List[Tuple[str, dict]] = []
    pipeline = ProcessingPipeline("item", lambda step, percent, message, details: updates.append((message, details)))
    pipeline.step = Step.DOWNLOADING
    service = service or RecordingABSService({f.ino: AUDIO for f in files})
    try:
        result = await pipeline._download_audio_files(service, "item", files)
        contents = [Path(p).read_bytes() for p in result[0]]
        return result, contents, service.calls, updates
    finally:
        pipeline.cleanup_all_files()


class TestFromEnv:
    async def test_disabled_when_unset(self, monkeypatch):
        monkeypatch.delenv(ENV_VAR, raising=False)
        assert AudioCache.from_env() is None

    async def test_disabled_when_blank(self, monkeypatch):
        monkeypatch.setenv(ENV_VAR, "   ")
        assert AudioCache.from_env() is None

    async def test_enabled_creates_the_directory(self, monkeypatch, tmp_path):
        monkeypatch.setenv(ENV_VAR, str(tmp_path / "nested" / "cache"))
        cache = AudioCache.from_env()
        assert cache is not None
        assert cache.cache_dir == tmp_path / "nested" / "cache"
        assert cache.cache_dir.is_dir()

    async def test_disabled_when_directory_cannot_be_created(self, monkeypatch, tmp_path):
        blocker = tmp_path / "file"
        blocker.write_text("not a directory")
        monkeypatch.setenv(ENV_VAR, str(blocker / "cache"))
        assert AudioCache.from_env() is None

    async def test_disabled_when_directory_is_not_writable(self, monkeypatch, tmp_path):
        monkeypatch.setenv(ENV_VAR, str(tmp_path))
        monkeypatch.setattr(audio_cache_module.os, "access", lambda *_: False)
        assert AudioCache.from_env() is None


class TestStoreAndReuse:
    async def test_fresh_download_lands_in_a_part_file_next_to_its_entry(self, tmp_path):
        cache = AudioCache(tmp_path)
        assert cache.download_target("ino-1", "book/part 1.mp3") == str(tmp_path / "ino-1.mp3.part")

    async def test_store_moves_the_download_into_the_cache_and_exposes_it(self, tmp_path):
        cache = AudioCache(tmp_path / "cache")
        cache.cache_dir.mkdir()
        target = cache.download_target("ino-1", "book/part 1.mp3")
        Path(target).write_bytes(AUDIO)
        link = tmp_path / "session" / "part 1.mp3"
        link.parent.mkdir()

        cache.store(target, str(link))

        entry = cache.cache_dir / "ino-1.mp3"
        assert not Path(target).exists()
        assert entry.read_bytes() == AUDIO
        assert link.read_bytes() == AUDIO
        assert os.path.samefile(link, entry)

    async def test_store_keeps_the_file_extension_of_the_book(self, tmp_path):
        cache = AudioCache(tmp_path)
        target = cache.download_target("ino-1", "book/part 1.m4b")
        Path(target).write_bytes(AUDIO)

        cache.store(target, str(tmp_path / "link"))

        assert (tmp_path / "ino-1.m4b").is_file()

    async def test_discard_removes_a_partial_download_and_tolerates_a_missing_one(self, tmp_path):
        cache = AudioCache(tmp_path)
        target = cache.download_target("ino-1", "book/part 1.mp3")

        cache.discard(target)
        Path(target).write_bytes(STALE)
        cache.discard(target)

        assert not Path(target).exists()

    async def test_reuse_misses_when_no_copy_exists(self, tmp_path):
        link = str(tmp_path / "link")
        assert AudioCache(tmp_path).reuse("ino-1", "book/part 1.mp3", len(AUDIO), link) is False
        assert not os.path.lexists(link)

    async def test_reuse_misses_when_the_copy_is_incomplete_or_stale(self, tmp_path):
        cache = AudioCache(tmp_path)
        (tmp_path / "ino-1.mp3").write_bytes(STALE)
        link = str(tmp_path / "link")

        assert cache.reuse("ino-1", "book/part 1.mp3", len(AUDIO), link) is False
        assert not os.path.lexists(link)

    async def test_reuse_misses_when_the_size_is_unknown(self, tmp_path):
        cache = AudioCache(tmp_path)
        (tmp_path / "ino-1.mp3").write_bytes(AUDIO)
        assert cache.reuse("ino-1", "book/part 1.mp3", 0, str(tmp_path / "link")) is False

    async def test_reuse_exposes_a_complete_copy_through_a_symlink(self, tmp_path):
        cache = AudioCache(tmp_path)
        (tmp_path / "ino-1.mp3").write_bytes(AUDIO)
        link = tmp_path / "session" / "part 1.mp3"
        link.parent.mkdir()

        assert cache.reuse("ino-1", "book/part 1.mp3", len(AUDIO), str(link)) is True

        assert link.is_symlink()
        assert link.read_bytes() == AUDIO

    async def test_reuse_copies_when_no_kind_of_link_is_allowed(self, monkeypatch, tmp_path):
        def refuse(*_):
            raise OSError("not allowed")

        monkeypatch.setattr(audio_cache_module.os, "symlink", refuse)
        monkeypatch.setattr(audio_cache_module.os, "link", refuse)
        cache = AudioCache(tmp_path)
        entry = tmp_path / "ino-1.mp3"
        entry.write_bytes(AUDIO)
        link = tmp_path / "session" / "part 1.mp3"
        link.parent.mkdir()

        assert cache.reuse("ino-1", "book/part 1.mp3", len(AUDIO), str(link)) is True

        assert not link.is_symlink()
        assert not os.path.samefile(link, entry)
        assert link.read_bytes() == AUDIO
        link.unlink()
        assert entry.read_bytes() == AUDIO

    async def test_reuse_misses_when_the_copy_cannot_be_exposed(self, monkeypatch, tmp_path):
        def refuse(*_):
            raise OSError("disk full")

        monkeypatch.setattr(audio_cache_module.os, "symlink", refuse)
        monkeypatch.setattr(audio_cache_module.os, "link", refuse)
        monkeypatch.setattr(audio_cache_module.shutil, "copyfile", refuse)
        cache = AudioCache(tmp_path)
        (tmp_path / "ino-1.mp3").write_bytes(AUDIO)
        link = str(tmp_path / "link")

        assert cache.reuse("ino-1", "book/part 1.mp3", len(AUDIO), link) is False


@pytest.mark.parametrize("cache_dir", [None, "cache"], ids=["cache-disabled", "cache-enabled"])
async def test_download_without_a_cached_copy_fetches_every_file(monkeypatch, tmp_path, cache_dir):
    files = [audio_file("ino-1"), audio_file("ino-2", "book/part 2.mp3")]

    (paths, cache_hits), contents, calls, _ = await run_download(
        monkeypatch, tmp_path, cache_dir and tmp_path / cache_dir, files
    )

    assert cache_hits == 0
    assert [Path(p).parts[-2:] for p in paths] == [("book", "part 1.mp3"), ("book", "part 2.mp3")]
    assert contents == [AUDIO, AUDIO]
    assert [(book_id, ino) for book_id, ino, _ in calls] == [("item", "ino-1"), ("item", "ino-2")]


async def test_download_without_cache_writes_straight_into_the_temp_dir(monkeypatch, tmp_path):
    (paths, _), _, calls, _ = await run_download(monkeypatch, tmp_path, None, [audio_file("ino-1")])

    assert [target for _, _, target in calls] == paths


async def test_download_with_cache_stores_each_file_and_exposes_it_from_the_temp_dir(monkeypatch, tmp_path):
    cache_dir = tmp_path / "cache"
    files = [audio_file("ino-1"), audio_file("ino-2", "book/part 2.mp3")]

    (paths, cache_hits), contents, calls, updates = await run_download(monkeypatch, tmp_path, cache_dir, files)

    assert cache_hits == 0
    assert [target for _, _, target in calls] == [str(cache_dir / "ino-1.mp3.part"), str(cache_dir / "ino-2.mp3.part")]
    assert not any(
        Path(target).exists() for target in [str(cache_dir / "ino-1.mp3.part"), str(cache_dir / "ino-2.mp3.part")]
    )
    assert sorted(p.name for p in cache_dir.iterdir()) == ["ino-1.mp3", "ino-2.mp3"]
    assert [Path(p).parts[-2:] for p in paths] == [("book", "part 1.mp3"), ("book", "part 2.mp3")]
    assert contents == [AUDIO, AUDIO]
    assert [details["feed_text"] for _, details in updates] == [
        "Downloading book/part 1.mp3…",
        "Downloading book/part 2.mp3…",
    ]


async def test_cached_files_are_reused_instead_of_downloaded(monkeypatch, tmp_path):
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    (cache_dir / "ino-1.mp3").write_bytes(AUDIO)
    (cache_dir / "ino-2.mp3").write_bytes(SECOND)
    files = [audio_file("ino-1"), audio_file("ino-2", "book/part 2.mp3", size=len(SECOND))]

    (paths, cache_hits), contents, calls, updates = await run_download(monkeypatch, tmp_path, cache_dir, files)

    assert cache_hits == 2
    assert calls == []
    assert [Path(p).parts[-2:] for p in paths] == [("book", "part 1.mp3"), ("book", "part 2.mp3")]
    assert contents == [AUDIO, SECOND]
    assert [details["feed_text"] for _, details in updates] == [
        "Using cached copy of book/part 1.mp3…",
        "Using cached copy of book/part 2.mp3…",
    ]
    assert updates[-1][1]["bytes_downloaded"] == updates[-1][1]["total_bytes"]


async def test_only_complete_cached_files_are_reused(monkeypatch, tmp_path):
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    (cache_dir / "ino-1.mp3").write_bytes(AUDIO)
    (cache_dir / "ino-2.mp3").write_bytes(STALE)
    files = [audio_file("ino-1"), audio_file("ino-2", "book/part 2.mp3")]

    (_, cache_hits), contents, calls, _ = await run_download(monkeypatch, tmp_path, cache_dir, files)

    assert cache_hits == 1
    assert [(ino, target) for _, ino, target in calls] == [("ino-2", str(cache_dir / "ino-2.mp3.part"))]
    assert (cache_dir / "ino-2.mp3").read_bytes() == AUDIO
    assert contents == [AUDIO, AUDIO]


async def test_cleaning_up_the_session_keeps_the_cache(monkeypatch, tmp_path):
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    (cache_dir / "ino-1.mp3").write_bytes(AUDIO)
    monkeypatch.setenv(ENV_VAR, str(cache_dir))
    pipeline = ProcessingPipeline("item", lambda *_: None)
    pipeline.step = Step.DOWNLOADING
    service = RecordingABSService({})
    temp_dir = pipeline.temp_dir

    await pipeline._download_audio_files(service, "item", [audio_file("ino-1")])
    pipeline.cleanup_all_files()

    assert service.calls == []
    assert not Path(temp_dir).exists()
    assert (cache_dir / "ino-1.mp3").read_bytes() == AUDIO


async def test_unusable_cache_directory_leaves_downloads_untouched(monkeypatch, tmp_path):
    blocker = tmp_path / "file"
    blocker.write_text("not a directory")

    (paths, cache_hits), _, calls, _ = await run_download(
        monkeypatch, tmp_path, blocker / "cache", [audio_file("ino-1")]
    )

    assert cache_hits == 0
    assert [target for _, _, target in calls] == paths


async def test_failed_cache_download_falls_back_to_the_temp_dir(monkeypatch, tmp_path):
    cache_dir = tmp_path / "cache"
    # The cache disk fills up part-way through, like a full volume does
    service = RecordingABSService({"ino-1": AUDIO}, fail_for=lambda target: target.endswith(".part"))

    (paths, cache_hits), contents, calls, _ = await run_download(
        monkeypatch, tmp_path, cache_dir, [audio_file("ino-1")], service
    )

    assert cache_hits == 0
    assert [Path(target).name for _, _, target in calls] == ["ino-1.mp3.part", "part 1.mp3"]
    assert calls[1][2] == paths[0]
    assert contents == [AUDIO]
    assert list(cache_dir.iterdir()) == []


@pytest.mark.parametrize("failure", ["move", "expose"])
async def test_cache_store_failure_falls_back_to_the_temp_dir(monkeypatch, tmp_path, failure):
    def refuse(*_):
        raise OSError(errno.ENOSPC, "No space left on device")

    if failure == "move":
        monkeypatch.setattr(audio_cache_module.os, "replace", refuse)
    else:
        monkeypatch.setattr(audio_cache_module, "_expose", refuse)
    cache_dir = tmp_path / "cache"

    (paths, cache_hits), contents, calls, _ = await run_download(
        monkeypatch, tmp_path, cache_dir, [audio_file("ino-1")]
    )

    assert cache_hits == 0
    assert [Path(target).name for _, _, target in calls] == ["ino-1.mp3.part", "part 1.mp3"]
    assert calls[1][2] == paths[0]
    assert contents == [AUDIO]
    assert not (cache_dir / "ino-1.mp3.part").exists()
    # A copy that made it into the cache but could not be exposed is still worth keeping
    assert (cache_dir / "ino-1.mp3").exists() == (failure == "expose")


async def test_cancelled_cache_download_does_not_retry_into_the_temp_dir(monkeypatch, tmp_path):
    cache_dir = tmp_path / "cache"
    monkeypatch.setenv(ENV_VAR, str(cache_dir))
    pipeline = ProcessingPipeline("item", lambda *_: None)
    pipeline.step = Step.DOWNLOADING
    service = RecordingABSService({"ino-1": AUDIO}, on_call=lambda: setattr(pipeline, "step", Step.IDLE))

    try:
        result = await pipeline._download_audio_files(service, "item", [audio_file("ino-1")])
    finally:
        pipeline.cleanup_all_files()

    assert result is None
    assert [Path(target).name for _, _, target in service.calls] == ["ino-1.mp3.part"]
    assert list(cache_dir.iterdir()) == []


def test_download_summary():
    assert _download_summary(3, 0) == "Downloaded 3 audio file(s)"
    assert _download_summary(3, 3) == "Loaded 3 audio file(s) from cache"
    assert _download_summary(3, 1) == "Downloaded 2 audio file(s), loaded 1 from cache"
