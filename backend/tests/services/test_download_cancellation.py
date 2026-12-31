"""Tests for cancelling a book's download with the real cancel actions and ABSService.

Cancelling cancels the download task while the pipeline is still on the downloading
step, so nothing but the CancelledError tells it apart from a failed download.
"""

import asyncio
from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from app.app import get_app_state
from app.models.abs import AudioFile, AudioFileMetadata
from app.models.enums import RestartStep, Step
from app.services import abs_service as abs_module
from app.services.abs_service import ABSService
from app.services.audio_cache import ENV_VAR
from app.services.session_actions import cancel_current_step, fetch_and_announce

SIZE = 1024
TIMEOUT = 5


def book(item_id: str) -> SimpleNamespace:
    audio_file = AudioFile(
        ino=f"ino-{item_id}",
        mimeType="audio/mp4",
        duration=60.0,
        metadata=AudioFileMetadata(filename="book.m4b", ext=".m4b", relPath="book/book.m4b", size=SIZE),
    )
    media = SimpleNamespace(audioFiles=[audio_file], chapters=[], metadata=SimpleNamespace(asin=None))
    return SimpleNamespace(duration=60.0, libraryFiles=[], media=media)


@pytest.fixture
async def requests(monkeypatch):
    """Serve downloads that stall halfway, yielding the ino of each one requested."""
    inos = []

    async def stalled_download(request: web.Request) -> web.StreamResponse:
        inos.append(request.match_info["ino"])
        resp = web.StreamResponse(headers={"Content-Length": str(SIZE)})
        await resp.prepare(request)
        await resp.write(b"x" * (SIZE // 2))
        await asyncio.sleep(TIMEOUT * 2)
        return resp

    app = web.Application()
    app.router.add_get("/api/items/{book_id}/file/{ino}/download", stalled_download)
    server = TestServer(app)
    await server.start_server(shutdown_timeout=0.1)
    url = str(server.make_url("")).rstrip("/")
    monkeypatch.setattr(
        abs_module, "get_app_config", lambda: SimpleNamespace(abs=SimpleNamespace(url=url, api_key="k"))
    )

    async def healthy(self):
        return True

    async def details(self, item_id):
        return book(item_id)

    monkeypatch.setattr(ABSService, "health_check", healthy)
    monkeypatch.setattr(ABSService, "get_book_details", details)
    yield inos
    await server.close()


@pytest.fixture
def app_state(monkeypatch):
    state = get_app_state()
    monkeypatch.setattr(state, "pipeline", None)
    yield state
    if state.pipeline is not None:
        state.pipeline.cleanup()


@pytest.fixture
def steps(app_state, monkeypatch):
    """Every step change announced to clients, with its error message."""
    announced = []

    async def record(new_step, extras=None, error_message=None):
        announced.append((new_step, error_message))

    monkeypatch.setattr(app_state, "broadcast_step_change", record)
    return announced


@pytest.fixture(params=["cache-disabled", "cache-enabled"])
def cache_dir(request, monkeypatch, tmp_path):
    path = tmp_path / "cache"
    path.mkdir()
    if request.param == "cache-enabled":
        monkeypatch.setenv(ENV_VAR, str(path))
    else:
        monkeypatch.delenv(ENV_VAR, raising=False)
    return path


async def start_download(app_state, requests) -> asyncio.Task:
    """Open a book and return its task once the download is under way."""
    pipeline = app_state.create_pipeline("first")
    opening = asyncio.create_task(fetch_and_announce(app_state, pipeline, "first"))
    async with asyncio.timeout(TIMEOUT):
        while not requests:
            await asyncio.sleep(0.01)
    assert pipeline.step == Step.DOWNLOADING
    return opening


async def test_cancelling_stops_the_download_and_returns_to_book_search(app_state, requests, steps, cache_dir):
    opening = await start_download(app_state, requests)

    await cancel_current_step(app_state)
    await asyncio.wait_for(opening, TIMEOUT)

    assert requests == ["ino-first"]
    assert steps == [(Step.IDLE, None)]
    assert app_state.pipeline is None
    assert list(cache_dir.iterdir()) == []


async def test_closing_the_session_does_not_wait_for_another_download(app_state, requests, steps, cache_dir):
    opening = await start_download(app_state, requests)

    await asyncio.wait_for(app_state.pipeline.restart_at_step(RestartStep.IDLE), TIMEOUT)
    await asyncio.wait_for(opening, TIMEOUT)
    await asyncio.sleep(0)

    assert requests == ["ino-first"]
    assert set(steps) == {(Step.IDLE, None)}
    assert app_state.pipeline is None
    assert list(cache_dir.iterdir()) == []


async def test_cancelled_download_leaves_a_newly_opened_book_alone(app_state, requests, steps, cache_dir):
    opening = await start_download(app_state, requests)

    await cancel_current_step(app_state)
    second = app_state.create_pipeline("second")
    await asyncio.wait_for(opening, TIMEOUT)

    assert app_state.pipeline is second
    assert steps == []
